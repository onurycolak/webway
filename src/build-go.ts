// The Tier-0 Go extractor (SPEC.md §producer tiers), sibling of build-python.ts: file-granularity, zero
// dependencies, no regex. Go's import unit is the PACKAGE (a directory), so an import edge lands on EVERY
// non-test .go file of the imported package dir — that IS the true compile-breakage surface (any file in a
// package contributes to its surface). Resolution is go.mod-anchored: only paths under this module resolve;
// stdlib and external modules emit nothing (the exact tier stays provable). Test conventions are Go's own:
// *_test.go files emit `tests` edges to the package files they import — and true in-package tests also target
// their OWN package's files without importing it. External foo_test packages get only their explicit imports.
// Import cycles are illegal in Go, so
// meta.cycles doubling as a validation property: non-empty means the extractor (or the repo) is broken.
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

const SKIP_DIRS = new Set(['vendor', 'node_modules', 'testdata'])

const resolveGoRoot = (explicit?: string): string => {
  if (explicit) return path.resolve(explicit)
  if (process.env.WEBWAY_ROOT) return path.resolve(process.env.WEBWAY_ROOT)
  let dir = process.cwd()
  for (;;) {
    if (fs.existsSync(path.join(dir, 'go.mod'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error('webway build-go: no go.mod found walking up from ' + process.cwd() + ' — pass the project root as the first argument, or set WEBWAY_ROOT.')
}

const ROOT = resolveGoRoot(process.argv[2])
const goModRaw = ((): string => {
  try { return fs.readFileSync(path.join(ROOT, 'go.mod'), 'utf8') } catch { return '' }
})()
const MODULE = ((): string => {
  for (const raw of goModRaw.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('module ')) return line.slice('module '.length).trim()
  }
  return ''
})()
if (!MODULE) {
  process.stderr.write('webway build-go: ' + path.join(ROOT, 'go.mod') + ' has no module directive\n')
  process.exit(1)
}

const listGo = (root: string): string[] => {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = entry.name
      if (entry.isDirectory()) {
        if (name.startsWith('.') || name.startsWith('_') || SKIP_DIRS.has(name)) continue
        walk(path.join(dir, name))
      } else if (name.endsWith('.go')) {
        out.push(path.relative(root, path.join(dir, name)).split(path.sep).join('/'))
      }
    }
  }
  walk(root)
  return out.sort()
}

// Read the package clause as Go tokens, not text matching: comments are legal between `package` and its name,
// while comment text mentioning a package must remain inert. On malformed/unsupported input, return null so
// test classification stays conservative and never invents an implicit own-package edge.
const parseGoPackage = (src: string): string | null => {
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0

  const skipTrivia = (): boolean => {
    for (;;) {
      while (i < src.length) {
        const c = src.charCodeAt(i)
        if (c !== 0x09 && c !== 0x0a && c !== 0x0d && c !== 0x20) break
        i++
      }

      if (src[i] !== '/' || i + 1 >= src.length) return true
      if (src[i + 1] === '/') {
        const end = src.indexOf('\n', i + 2)
        i = end < 0 ? src.length : end + 1
        continue
      }
      if (src[i + 1] === '*') {
        const end = src.indexOf('*/', i + 2)
        if (end < 0) return false
        i = end + 2
        continue
      }

      return true
    }
  }

  const isIdentStart = (cp: number): boolean =>
    cp === 0x5f || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp >= 0x80
  const readIdentifier = (): string | null => {
    const first = src.codePointAt(i)
    if (first === undefined || !isIdentStart(first)) return null

    const start = i
    i += first > 0xffff ? 2 : 1
    for (;;) {
      const cp = src.codePointAt(i)
      if (cp === undefined || (!isIdentStart(cp) && (cp < 0x30 || cp > 0x39))) break
      i += cp > 0xffff ? 2 : 1
    }
    return src.slice(start, i)
  }

  if (!skipTrivia() || readIdentifier() !== 'package') return null
  if (!skipTrivia()) return null
  return readIdentifier()
}

// Import specs per file: single `import "x"` / aliased `import alias "x"` and `import ( ... )` blocks, with a
// block-comment state machine so /* */ text never mints a false exact edge. Only double-quoted specs count —
// Go import paths are always double-quoted, so backtick raw strings can't smuggle one in.
const parseGoImports = (src: string): string[] => {
  const specs: string[] = []
  let inBlockComment = false
  let inImportBlock = false
  const quoted = (line: string): string | null => {
    const a = line.indexOf('"')
    if (a < 0) return null
    const b = line.indexOf('"', a + 1)
    return b > a ? line.slice(a + 1, b) : null
  }
  for (const raw of src.split('\n')) {
    let line = raw.trim()
    if (inBlockComment) {
      const end = line.indexOf('*/')
      if (end < 0) continue
      line = line.slice(end + 2).trim()
      inBlockComment = false
    }
    if (line.startsWith('//')) continue
    const bc = line.indexOf('/*')
    if (bc >= 0) {
      const end = line.indexOf('*/', bc + 2)
      if (end < 0) { inBlockComment = true; line = line.slice(0, bc).trim() } else line = (line.slice(0, bc) + line.slice(end + 2)).trim()
    }
    if (!line) continue
    if (inImportBlock) {
      if (line.startsWith(')')) { inImportBlock = false; continue }
      const q = quoted(line)
      if (q) specs.push(q)
      continue
    }
    if (line.startsWith('import (')) { inImportBlock = true; continue }
    if (line.startsWith('import ')) {
      const q = quoted(line)
      if (q) specs.push(q)
      continue
    }
    // Imports live only in the file header: once a top-level declaration starts, stop scanning (func/type/
    // var/const bodies can contain arbitrary strings; the header cannot).
    if (line.startsWith('func ') || line.startsWith('type ') || line.startsWith('var ') || line.startsWith('const ')) break
  }
  return specs
}

const files = listGo(ROOT)
if (!files.length) {
  process.stderr.write('webway build-go: no .go files under ' + ROOT + '\n')
  process.exit(1)
}

const sourceByFile = new Map<string, string>()
const packageByFile = new Map<string, string>()
for (const rel of files) {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
  sourceByFile.set(rel, src)
  const packageName = parseGoPackage(src)
  if (packageName) packageByFile.set(rel, packageName)
}

// Package index: dir -> its non-test .go files (the import-target surface).
const pkgFiles = new Map<string, string[]>()
for (const rel of files) {
  if (rel.endsWith('_test.go')) continue
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
  const list = pkgFiles.get(dir) ?? []
  list.push(rel)
  pkgFiles.set(dir, list)
}

// A directory has an implicit testable package only when every production file parsed to the same package.
// Missing or mixed declarations fail closed; explicit imports remain independently exact.
const pkgName = new Map<string, string>()
for (const [dir, siblings] of pkgFiles) {
  const names = new Set(siblings.map((rel) => packageByFile.get(rel)).filter((name): name is string => !!name))
  if (names.size === 1 && siblings.every((rel) => packageByFile.has(rel))) pkgName.set(dir, names.values().next().value!)
}

const resolvePackage = (spec: string): string[] => {
  if (spec === MODULE) return pkgFiles.get('') ?? []
  if (!spec.startsWith(MODULE + '/')) return [] // stdlib or external module: unprovable here, emit nothing
  return pkgFiles.get(spec.slice(MODULE.length + 1)) ?? []
}

type PendingEdge = { from: string; to: string; kind: 'imports' | 'tests' }
const pending: PendingEdge[] = []
for (const rel of files) {
  const isTest = rel.endsWith('_test.go')
  const targets = new Set<string>()
  for (const spec of parseGoImports(sourceByFile.get(rel)!)) {
    for (const target of resolvePackage(spec)) if (target !== rel) targets.add(target)
  }
  // Only a matching package declaration makes this an in-package test. foo_test is external and receives no
  // implicit sibling edges; importing the module explicitly still contributes exact test edges above.
  if (isTest) {
    const ownDir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
    const testPackage = packageByFile.get(rel)
    const ownPackage = pkgName.get(ownDir)
    if (testPackage && ownPackage && testPackage === ownPackage) {
      for (const sibling of pkgFiles.get(ownDir) ?? []) if (sibling !== rel) targets.add(sibling)
    }
  }
  for (const to of [...targets].sort()) pending.push({ from: rel, to, kind: isTest ? 'tests' : 'imports' })
}

const fileTested = new Set(pending.filter((e) => e.kind === 'tests').map((e) => e.to))
const nodes: GNode[] = files.map((rel) => {
  const isTest = rel.endsWith('_test.go')
  const segs = rel.split('/')
  return {
    id: rel,
    kind: isTest ? 'test' : 'file',
    name: segs[segs.length - 1]!,
    file: rel,
    dir: segs.length > 1 ? segs.slice(0, -1).join('/') : '.',
    module: segs.length > 1 ? segs[0]! : '(root)',
    line: 1,
    exported: false,
    isTest,
    tested: !isTest && fileTested.has(rel),
    testedHow: (!isTest && fileTested.has(rel) ? 'file' : 'none') as GNode['testedHow'],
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
const configFiles = ['go.mod', 'go.work'].filter((f) => fs.existsSync(path.join(ROOT, f)))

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
    runtimeCycles: cycles, // go has no type-only imports; also: import cycles are ILLEGAL in Go — non-empty means something is wrong
    builtAt: new Date().toISOString(),
    schemaVersion: SCHEMA_VERSION,
    extractor: { name: 'webway-go', version: VERSION, sourceExts: ['.go'], rulesFiles: configFiles },
    manifest: buildManifest(ROOT, [...files, ...configFiles]),
    note: 'Tier-0 Go graph (webway-go, SPEC.md): FILE granularity only — no symbols, no calls. An import edge lands on every non-test .go file of the imported PACKAGE directory (Go imports packages; any file in one contributes to its surface) — path-resolved under the go.mod module = exact; stdlib/external modules emit nothing. "tested" = a _test.go file imports the file, or has the same package declaration as its production siblings (external foo_test packages require explicit imports), NOT coverage. Build tags, cgo, and generated-code indirection are invisible. Symbol-level depth is the SCIP tier (scip-go).',
  },
  nodes,
  edges,
  adjacency,
}

const OUT_DIR = buildOutDir(ROOT)
fs.mkdirSync(OUT_DIR, { recursive: true })
const jsonPath = path.join(OUT_DIR, GRAPH_JSON)
// Retire the previous graph-bound overlay before publishing a new graph (same rule as build.ts): a later
// adapter failure must not leave an older flow.json looking live beside the new graph.
fs.rmSync(path.join(OUT_DIR, FLOW_JSON), { force: true })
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
  '  extractor   : webway-go@' + VERSION + ' (Tier-0, file granularity, module ' + MODULE + ')',
  '  files       : ' + files.length + ' (' + nodes.filter((n) => n.kind === 'test').length + ' tests)',
  '  edges       : ' + edges.length + ' (' + (graph.meta.edgeKinds as { imports: number }).imports + ' imports, ' + (graph.meta.edgeKinds as { tests: number }).tests + ' tests — all exact)',
  '  cycles      : ' + cycles.length + (cycles.length ? '  (import cycles are illegal in Go — investigate!)' : ''),
  '  -> ' + jsonPath,
  '',
].join('\n'))
