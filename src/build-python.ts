// The Tier-0 Python reference extractor (SPEC.md §producer tiers): file-granularity, no dependencies, no
// regex. Imports it can PATH-RESOLVE inside the tree are `exact` (the honesty rule: a resolved path is a
// provable reference); anything it cannot resolve (stdlib, site-packages) emits nothing. No symbol nodes, no
// calls — a file-only graph is fully honest at file granularity; symbol depth is the SCIP tier's job. Test
// convention: pytest-style names (test_*.py / *_test.py) or a tests/ path segment; a test's resolved imports
// become file-level `tests` edges. This file doubles as the living proof that "webway supports <language>"
// means what SPEC.md says: emit the contract, inherit the toolchain (blast/impact/rank/review/viewer/gate).
//
// Deliberately NOT in the continuity fold and NOT sharing build.ts machinery beyond paths/manifest/scc: it is
// a PRODUCER like any foreign one — it stamps meta.extractor, never meta.continuityKey.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { buildManifest } from './manifest'
import { computeCycles } from './scc'
import { SCHEMA_VERSION, type Graph, type GNode, type GEdge } from './schema'
import { buildOutDir, FLOW_JSON, GRAPH_JSON } from './paths'
import { TOOL_DIR } from './runner'
import { writeViewerHtml } from './inline-viewer'
import { writeFlowAtlas, type FlowAtlas } from './flow'

const VERSION: string = ((): string => {
  try { return String((JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'package.json'), 'utf8')) as { version?: unknown }).version ?? '0') } catch { return '0' }
})()

const PY_CONFIG_FILES = ['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt']
const SKIP_DIRS = new Set(['__pycache__', 'node_modules', 'venv', 'build', 'dist', '.eggs'])

const resolvePyRoot = (explicit?: string): string => {
  if (explicit) return path.resolve(explicit)
  if (process.env.WEBWAY_ROOT) return path.resolve(process.env.WEBWAY_ROOT)
  let dir = process.cwd()
  for (;;) {
    if (PY_CONFIG_FILES.slice(0, 3).some((f) => fs.existsSync(path.join(dir, f)))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error('webway build-python: no pyproject.toml / setup.py / setup.cfg found walking up from ' + process.cwd() + ' — pass the project root as the first argument, or set WEBWAY_ROOT.')
}

const listPy = (root: string): string[] => {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = entry.name
      if (entry.isDirectory()) {
        if (name.startsWith('.') || SKIP_DIRS.has(name) || name.endsWith('.egg-info')) continue
        walk(path.join(dir, name))
      } else if (name.endsWith('.py')) {
        out.push(path.relative(root, path.join(dir, name)).split(path.sep).join('/'))
      }
    }
  }
  walk(root)
  return out.sort()
}

const isTestFile = (rel: string): boolean => {
  const base = rel.slice(rel.lastIndexOf('/') + 1)
  if (base.startsWith('test_') || base.endsWith('_test.py')) return true
  const segs = rel.split('/')
  return segs.slice(0, -1).some((s) => s === 'tests' || s === 'test')
}

// Import statements per file — a plain line walk with a triple-quote state machine so docstring text never
// mints a false EXACT edge (the one way a Tier-0 extractor could lie). Returns raw module specs + the
// relative level ('from ..a import b' -> level 2, module 'a'); name lists ride along for the
// from-M-import-submodule case, where each name may itself resolve to a module file.
const parseImports = (src: string): Array<{ level: number; module: string; names: string[] }> => {
  const found: Array<{ level: number; module: string; names: string[] }> = []
  let inDoc: string | null = null // the open delimiter, '"""' or "'''"
  for (const raw of src.split('\n')) {
    const line = raw.trim()
    if (!inDoc) {
      if (line.startsWith('import ')) {
        for (const part of line.slice('import '.length).split(',')) {
          const mod = part.trim().split(' ')[0] ?? '' // strips 'as alias'
          if (mod) found.push({ level: 0, module: mod, names: [] })
        }
      } else if (line.startsWith('from ') && line.includes(' import ')) {
        const between = line.slice('from '.length, line.indexOf(' import ')).trim()
        let level = 0
        while (level < between.length && between[level] === '.') level++
        const module = between.slice(level)
        const namesRaw = line.slice(line.indexOf(' import ') + ' import '.length)
        const names = namesRaw.split(',').map((n) => n.trim().split(' ')[0] ?? '').filter((n) => n && n !== '(' && n !== '*')
        found.push({ level, module, names: names.map((n) => (n.startsWith('(') ? n.slice(1) : n)).filter(Boolean) })
      }
    }
    // Toggle docstring state AFTER reading the line: occurrences flip it; a line like x = """text""" flips twice.
    let i = 0
    while (i < line.length) {
      const delim = line.startsWith('"""', i) ? '"""' : line.startsWith("'''", i) ? "'''" : null
      if (delim) {
        if (!inDoc) inDoc = delim
        else if (inDoc === delim) inDoc = null
        i += 3
      } else i++
    }
  }
  return found
}

// module spec -> a file id inside the analysed set, or null. Resolution is against the FILE SET (not fs) so
// the skip rules hold; a package resolves to its __init__.py. Only a hit yields an edge — that is the exact tier.
const resolveModule = (fileSet: Set<string>, fromRel: string, level: number, module: string): string | null => {
  let baseSegs: string[]
  if (level === 0) baseSegs = []
  else {
    const dirSegs = fromRel.split('/').slice(0, -1)
    const up = level - 1
    if (up > dirSegs.length) return null
    baseSegs = up === 0 ? dirSegs : dirSegs.slice(0, dirSegs.length - up)
  }
  const modSegs = module ? module.split('.') : []
  const full = [...baseSegs, ...modSegs]
  if (!full.length) return null
  const asFile = full.join('/') + '.py'
  if (fileSet.has(asFile)) return asFile
  const asPkg = full.join('/') + '/__init__.py'
  if (fileSet.has(asPkg)) return asPkg
  return null
}

const ROOT = resolvePyRoot(process.argv[2])
const OUT_DIR = buildOutDir(ROOT)
const files = listPy(ROOT)
if (!files.length) {
  process.stderr.write('webway build-python: no .py files under ' + ROOT + '\n')
  process.exit(1)
}
const fileSet = new Set(files)

type PendingEdge = { from: string; to: string; kind: 'imports' | 'tests' }
const pending: PendingEdge[] = []
for (const rel of files) {
  const test = isTestFile(rel)
  const targets = new Set<string>()
  for (const imp of parseImports(fs.readFileSync(path.join(ROOT, rel), 'utf8'))) {
    const mod = resolveModule(fileSet, rel, imp.level, imp.module)
    if (mod && mod !== rel) targets.add(mod)
    // from M import x: each name may be a module file inside M — resolve M.x too (path-verified = exact).
    for (const name of imp.names) {
      const sub = resolveModule(fileSet, rel, imp.level, imp.module ? imp.module + '.' + name : name)
      if (sub && sub !== rel) targets.add(sub)
    }
  }
  // A test's dependence IS test-exercise: tests edges only (mirrors the native shape — test files never boost
  // importance, and "tested" means a test imports you).
  for (const to of [...targets].sort()) pending.push({ from: rel, to, kind: test ? 'tests' : 'imports' })
}

const fileTested = new Set(pending.filter((e) => e.kind === 'tests').map((e) => e.to))
const nodes: GNode[] = files.map((rel) => {
  const test = isTestFile(rel)
  const segs = rel.split('/')
  return {
    id: rel,
    kind: test ? 'test' : 'file',
    name: segs[segs.length - 1]!,
    file: rel,
    dir: segs.length > 1 ? segs.slice(0, -1).join('/') : '.',
    module: segs.length > 1 ? segs[0]! : '(root)',
    line: 1,
    exported: false,
    isTest: test,
    tested: !test && fileTested.has(rel),
    testedHow: (!test && fileTested.has(rel) ? 'file' : 'none') as GNode['testedHow'],
  }
})

const edges: GEdge[] = pending
  .map((e): GEdge => ({ from: e.from, to: e.to, kind: e.kind, confidence: 'exact' }))
  .sort((a, b) => (a.from !== b.from ? (a.from < b.from ? -1 : 1) : a.to !== b.to ? (a.to < b.to ? -1 : 1) : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))

const adjacency: Graph['adjacency'] = {}
const ensure = (id: string) => (adjacency[id] ??= { dependsOn: [], dependedOnBy: [] })
for (const e of edges) {
  ensure(e.from).dependsOn.push(e.to)
  ensure(e.to).dependedOnBy.push(e.from)
}
for (const v of Object.values(adjacency)) {
  v.dependsOn = [...new Set(v.dependsOn)]
  v.dependedOnBy = [...new Set(v.dependedOnBy)]
}

const cycles = computeCycles(nodes.map((n) => n.id), adjacency)
const configFiles = PY_CONFIG_FILES.filter((f) => fs.existsSync(path.join(ROOT, f)))

const graph: Graph = {
  meta: {
    root: ROOT,
    fileCount: files.length,
    symbolCount: 0,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    edgeKinds: { imports: edges.filter((e) => e.kind === 'imports').length, uses: 0, calls: 0, tests: edges.filter((e) => e.kind === 'tests').length, wires: 0 },
    untestedExportedFunctions: 0,
    weaklyTestedExportedFunctions: 0,
    cycles,
    runtimeCycles: cycles, // python has no type-only imports: every cycle is a runtime cycle
    builtAt: new Date().toISOString(),
    schemaVersion: SCHEMA_VERSION,
    extractor: { name: 'webway-python', version: VERSION, sourceExts: ['.py'], rulesFiles: configFiles },
    manifest: buildManifest(ROOT, [...files, ...configFiles]),
    note: 'Tier-0 Python graph (webway-python, SPEC.md): FILE granularity only — no symbols, no calls. imports + test-file imports are exact (path-resolved inside this tree; unresolvable stdlib/site-packages imports emit nothing). "tested" = a test file imports the file (pytest naming conventions), NOT coverage. Docstring text is excluded by a triple-quote walk; dynamic imports (__import__, importlib) are invisible. Symbol-level depth is the SCIP tier.',
  },
  nodes,
  edges,
  adjacency,
}

fs.mkdirSync(OUT_DIR, { recursive: true })
const jsonPath = path.join(OUT_DIR, GRAPH_JSON)
// Retire the previous graph-bound overlay before publishing a new graph (same rule as build.ts): a later
// adapter failure must not leave an older flow.json looking live beside the new graph.
fs.rmSync(path.join(OUT_DIR, FLOW_JSON), { force: true })
// tmp+rename (SPEC checklist): readers cache on the stat pair, so the artifact must land whole or not at all.
const tmp = jsonPath + '.tmp'
fs.writeFileSync(tmp, JSON.stringify(graph))
fs.renameSync(tmp, jsonPath)

let flowAtlas: FlowAtlas | null = null
try {
  flowAtlas = writeFlowAtlas(ROOT, graph, OUT_DIR)
} catch (e) {
  process.stderr.write('Flow Atlas generation failed (webway.json is still valid): ' + (e instanceof Error ? e.message : String(e)) + '\n')
}

try {
  writeViewerHtml(graph, TOOL_DIR, OUT_DIR, flowAtlas)
} catch (e) {
  process.stderr.write('viewer HTML generation failed (json is still written): ' + (e instanceof Error ? e.message : String(e)) + '\n')
}

process.stdout.write([
  '  extractor   : webway-python@' + VERSION + ' (Tier-0, file granularity)',
  '  files       : ' + files.length + ' (' + nodes.filter((n) => n.kind === 'test').length + ' tests)',
  '  edges       : ' + edges.length + ' (' + (graph.meta.edgeKinds as { imports: number }).imports + ' imports, ' + (graph.meta.edgeKinds as { tests: number }).tests + ' tests — all exact)',
  '  cycles      : ' + cycles.length,
  '  -> ' + jsonPath,
  '',
].join('\n'))
