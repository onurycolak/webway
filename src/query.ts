import * as fs from 'node:fs'
import * as path from 'node:path'
import * as core from './graph-core.mjs'
import { execFileSync, spawnSync } from 'node:child_process'
import { checkFreshness, freshnessBanner, type FreshnessReport } from './freshness'
import { SOURCE_EXTS, isIgnoredSource } from './manifest'
import { resolveRoot } from './root'
import { runInit } from './init'
import { TOOL_DIR, scriptCommand } from './runner'

// The graph lives with the project it describes (<root>/.webway); QROOT is that root resolved from cwd.
const QROOT = ((): string | null => { try { return resolveRoot() } catch { return null } })()
const graphPath = QROOT ? path.join(QROOT, '.webway', 'webway.json') : ''
const buildHint = 'webway build   (or: npx tsx ' + path.join(TOOL_DIR, 'src', 'build.ts') + ' <projectRoot>)'

const [, , cmd, ...rest] = process.argv

if (!QROOT) {
  process.stderr.write('webway: no tsconfig.json found walking up from ' + process.cwd() + ' — run from inside your project, or set WEBWAY_ROOT.\n')
  process.exit(1)
}

// The root the existing graph was built against (so reconcile + the gate target the SAME tree, regardless of
// cwd); falls back to QROOT only when there is no readable graph yet.
const graphRoot = (): string => {
  try {
    const r = JSON.parse(fs.readFileSync(graphPath, 'utf8'))?.meta?.root
    if (typeof r === 'string' && r) return r
  } catch { /* fall through */ }
  return QROOT
}

if (cmd === 'reconcile') {
  const root = graphRoot()
  const c = scriptCommand('build')

  try {
    execFileSync(c[0]!, [...c.slice(1), root], { stdio: 'inherit' })
  } catch {
    process.stderr.write('rebuild failed\n')
    process.exit(1)
  }

  process.exit(0)
}

if (cmd === 'init') process.exit(runInit(QROOT))

if (!fs.existsSync(graphPath)) {
  process.stderr.write('no graph for this project yet (' + graphPath + ') — run: ' + buildHint + '\n')
  process.exit(1)
}

let rawGraph: unknown
try {
  rawGraph = JSON.parse(fs.readFileSync(graphPath, 'utf8'))
} catch {
  process.stderr.write('webway.json is unreadable (corrupt or truncated) - rebuild: ' + buildHint + '\n')
  process.exit(1)
}

const ix = core.indexGraph(rawGraph)
const ROOT = (ix.graph.meta && typeof ix.graph.meta.root === 'string' && ix.graph.meta.root) || resolveRoot()
const json = rest.includes('--json')
const flagVal = (name: string, def: number): number => {
  const i = rest.indexOf(name)
  return i >= 0 && rest[i + 1] ? Number(rest[i + 1]) : def
}
const depth = flagVal('--depth', 3)
const cap = flagVal('--cap', 15)
const staged = rest.includes('--staged')
const sinceI = rest.indexOf('--since')
const sinceRef = sinceI >= 0 ? rest[sinceI + 1] : null
if (sinceI >= 0 && !sinceRef) {
  process.stderr.write('impact --since needs a git ref\n')
  process.exit(1)
}
const positionals = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--depth' && rest[i - 1] !== '--cap' && rest[i - 1] !== '--since')

let FR: FreshnessReport | null = null // hoisted: `impact` reads the gate's diff set + every --json answer carries the freshness envelope

const out = (s: string): void => { process.stdout.write(s + '\n') }
const emit = (obj: unknown): void => out(JSON.stringify({ v: 1, freshness: FR && { fresh: FR.fresh, mustRebuild: FR.mustRebuild, builtAt: (ix.graph.meta && ix.graph.meta.builtAt) || null, changed: FR.changed.length, added: FR.added.length, deleted: FR.deleted.length, changedFiles: FR.changed.slice(0, 10), reason: FR.reason || null }, answer: obj }))
const imp = (id: string): number => core.importance(ix, id)
const tfi = (id: string): number => core.testFanIn(ix, id)
const impLabel = (id: string): string => {
  const t = tfi(id)
  return 'importance ' + imp(id) + (t ? ', +' + t + ' tests' : '')
}

const resolveOne = (q: string): string | null => {
  const hits = core.resolve(ix, q)
  if (hits.length === 1) return hits[0]!

  if (hits.length === 0) {
    process.stderr.write('No node matches "' + q + '". Try: query find ' + q + '\n')
    return null
  }

  process.stderr.write('Ambiguous "' + q + '" (' + hits.length + ' matches):\n')
  for (const h of hits.slice(0, 25)) process.stderr.write('  ' + h + '\n')
  if (hits.length > 25) process.stderr.write('  ... +' + (hits.length - 25) + ' more\n')

  return null
}

const printRing = (label: string, rows: Array<{ id: string; importance: number; kind: string; depth?: number; mutual?: boolean }>, full: number): void => {
  out(label + ': ' + full + (rows.length < full ? ' (top ' + rows.length + ')' : ''))
  for (const r of rows) out('  ' + String(r.importance).padStart(4) + '  ' + (r.depth ? 'd' + r.depth + ' ' : '') + r.kind.padEnd(9) + ' ' + r.id + (r.mutual ? '  [cycle]' : ''))
}

const blastLike = (id: string, forward: boolean): void => {
  const r = forward ? core.deps(ix, id, { maxDepth: depth, cap }) : core.blast(ix, id, { maxDepth: depth, cap })
  if (json) return emit(r)

  const verb = forward ? 'DEPENDS ON' : 'BLAST'
  const head = forward ? 'needs' : 'breaks-if-changed'
  const tests = r.testDirectCount ? '; +' + r.testDirectCount + (forward ? ' test files' : ' tests exercise it') : ''
  out(verb + '  ' + id + '  (importance ' + imp(id) + ')') // tests reported once on the next line (testDirectCount, the seed-union); the file-level testFanIn card would differ for barrel re-exports
  out(head + ': ' + r.directCount + ' direct code (' + r.exactDirectCount + ' exact, ' + r.inferredDirectCount + ' inferred), ' + r.transitiveCount + ' within ' + r.maxDepth + ' hops' + tests)
  printRing('DIRECT', r.direct, r.directCount)
  if (r.transitive.length) printRing('TRANSITIVE', r.transitive, r.transitiveCount)
  out('(exact = import / file-test edge; inferred = call / symbol-test / wire edge, treat as possible not certain. counts are CODE only; tests tallied separately)')
}

const testsCmd = (id: string): void => {
  const r = core.blast(ix, id, { maxDepth: depth, cap: 9999 })
  if (json) return emit({ id, testCount: r.testCount, tests: r.tests })

  out('TESTS  ' + id + ':  ' + r.testCount + ' affected within ' + r.maxDepth + ' hops')
  if (!r.tests.length) return out('no tests reach this node within ' + r.maxDepth + ' hops — untested blast zone')
  for (const t of r.tests as Array<{ id: string; depth: number; via: string }>) {
    // depth-1 tests edge goes FROM the test file TO the reached seed member; deeper tests are transitive
    const conf = t.depth === 1 ? ix.conf.get(t.id + '>' + t.via) || 'exact' : 'transitive'
    out('  d' + t.depth + '  ' + conf.padEnd(11) + t.id + (t.depth > 1 ? '  (via ' + t.via + ')' : ''))
  }
}

const neighbours = (id: string): void => {
  const e = core.ego(ix, id, { cap })
  if (json) return emit(e)

  out('NEIGHBOURS  ' + id + '  (' + impLabel(id) + ')')
  printRing('dependents (who uses it: ' + e.codeDependentsTotal + ' code' + (e.testDependentsTotal ? ' + ' + e.testDependentsTotal + ' tests' : '') + ')', e.dependents, e.dependentsTotal)
  printRing('depends on (what it uses)', e.dependencies, e.dependenciesTotal)
}

const pathCmd = (from: string, to: string): void => {
  const steps = core.evidencePath(ix, from, to)
  if (json) return emit({ from, to, steps })

  if (!steps) return out('No dependency path from ' + from + ' to ' + to)

  out('PATH  ' + from + '  ->  ' + to)
  out('  ' + from)
  for (const s of steps) out('    --' + s.kind + '-->  ' + s.to)
}

const untestedCmd = (filter: string): void => {
  const hits = core.untested(ix, filter) as Array<{ id: string; testedHow: string }>
  const none = hits.filter((n) => n.testedHow === 'none')
  const fileOnly = hits.filter((n) => n.testedHow === 'file')
  if (json) return emit({ none: none.map((n) => n.id), fileOnlyImport: fileOnly.map((n) => n.id) })

  out('UNTESTED exported functions' + (filter ? ' in ' + filter : '') + ': ' + hits.length + ' (no symbol test)')
  out('NO TEST (no test even imports the file): ' + none.length)
  for (const n of none) out('  ' + n.id)
  out('FILE-ONLY (a test imports the file but never references the function — incidental, not real coverage): ' + fileOnly.length)
  for (const n of fileOnly) out('  ' + n.id)
}

const cyclesCmd = (): void => {
  const cycles = ((ix.graph.meta && ix.graph.meta.cycles) || []) as string[][]
  if (json) return emit(cycles)

  out('DEPENDENCY CYCLES (non-trivial SCCs): ' + cycles.length + (cycles.length ? '  (blast/deps among members is mutual)' : ''))
  cycles.forEach((c, i) => {
    out('  cycle ' + (i + 1) + ' (' + c.length + ' nodes):')
    for (const id of c) out('    ' + id)
  })
}

const nodeCmd = (id: string): void => {
  const n = ix.byId.get(id)
  const a = ix.adj[id] || { dependsOn: [], dependedOnBy: [] }
  const info = { ...n, importance: imp(id), testDependents: tfi(id), directDependents: a.dependedOnBy.length, directDependencies: a.dependsOn.length }
  if (json) return emit(info)

  for (const [k, v] of Object.entries(info)) out('  ' + k.padEnd(20) + String(v))
}

const findCmd = (q: string): void => {
  const hits = core.resolve(ix, q)
  if (json) return emit(hits)

  out(hits.length + ' matches for "' + q + '"')
  for (const h of hits.slice(0, 60)) out('  ' + h)
  if (hits.length > 60) out('  ... +' + (hits.length - 60) + ' more')
}

const usage = (): void =>
  out(
    [
      'webway — honest blast-radius for a TypeScript codebase. Usage: webway <cmd> <arg> [--depth N] [--cap N] [--json]',
      '',
      '  blast <id|substr>        who breaks if you change this (ranked, hop-bounded, exact vs inferred)',
      '  tests <id|substr>        which test files exercise this, transitively (run these before/after changing it)',
      '  impact [--staged|--since <ref>]  union blast of the diff (default: everything changed since the graph was built) + tests to run',
      '  deps <id|substr>         what this needs (ranked, hop-bounded)',
      '  neighbours <id|substr>   direct dependents + dependencies (1 hop, ranked)',
      '  path <fromId> <toId>     concrete dependency chain (the evidence a link is real)',
      '  node <id|substr>         facts: file, line, tested, importance, degree',
      '  find <substr>            list matching node ids',
      '  untested [module]        exported functions with no symbol test (split: none vs file-only-incidental)',
      '  cycles                   dependency cycles (non-trivial SCCs; blast/deps among members is mutual)',
      '  stats                    graph summary',
      '  init                     build + wire this repo (agent fragment into AGENTS.md/CLAUDE.md, .gitignore)',
      '  open                     open the treemap viewer (from this project\'s .webway/)',
      '  reconcile                full rebuild (refresh call edges + manifest)',
      '',
      'ids: "path/file.ts" (file) or "path/file.ts#symbol" (function). Default depth 3, cap 15.',
    ].join('\n'),
  )

const needId = (fn: (id: string) => void): void => {
  const q = positionals[0]
  if (!q) {
    process.stderr.write('Missing argument.\n')
    usage()
    process.exit(1)
  }

  const id = resolveOne(q)
  if (!id) process.exit(2)

  fn(id)
}

if (cmd) {
  try {
    FR = checkFreshness(ix.graph, ROOT, TOOL_DIR)
  } catch (e) {
    FR = { continuityOk: false, mustRebuild: true, fresh: false, reason: 'freshness check failed: ' + (e instanceof Error ? e.message : String(e)), changed: [], added: [], deleted: [], total: 0 }
  }

  process.stderr.write(freshnessBanner(FR) + '\n')

  if (FR.mustRebuild && cmd !== 'stats' && cmd !== 'open') {
    process.stderr.write('Refusing to answer from an incompatible graph - rebuild first.\n')
    process.exit(3)
  }
}

switch (cmd) {
  case 'blast': needId((id) => blastLike(id, false)); break
  case 'tests': needId(testsCmd); break
  case 'deps': needId((id) => blastLike(id, true)); break
  case 'neighbours': case 'neighbors': needId(neighbours); break
  case 'path': {
    const a = resolveOne(positionals[0] ?? ''), b = resolveOne(positionals[1] ?? '')
    if (!a || !b) process.exit(2)
    pathCmd(a, b)
    break
  }
  case 'impact': {
    const mode = sinceRef ? 'since ' + sinceRef : staged ? 'staged' : 'working set'
    const gitList = (args: string[]): string[] => {
      // realpath BOTH sides: git reports its toplevel as a canonical realpath, but the graph's ROOT can be a
      // symlinked/aliased path (macOS /tmp -> /private/tmp, or a symlinked checkout), which would make every
      // path.relative() start with '..' and silently drop the WHOLE diff. Canonicalizing keeps the subdir remap
      // (webway built for a package inside a larger repo) honest.
      const gitTop = fs.realpathSync(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, encoding: 'utf8' }).trim())
      const base = fs.realpathSync(ROOT)
      // -z: NUL-separated, UNquoted paths. Git's default core.quotePath octal-escapes + double-quotes any
      // non-ASCII name (café.ts -> "caf\303\251.ts"), whose trailing quote would fail the extension filter and
      // silently drop the file; -z passes every byte verbatim (also handles newline-in-name).
      return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean).map((p) => path.relative(base, path.join(gitTop, p)).split(path.sep).join('/')).filter((r) => !r.startsWith('..'))
    }

    let raw: string[]
    try {
      raw = sinceRef ? gitList(['diff', '--name-only', '-z', sinceRef]) : staged ? gitList(['diff', '--name-only', '-z', '--cached']) : [...FR!.changed, ...FR!.added, ...FR!.deleted]
    } catch {
      process.stderr.write('git unavailable or not a repository — default (no-flag) impact works without git\n')
      process.exit(1)
    }

    const candidates = raw.filter((p) => SOURCE_EXTS.some((e) => p.endsWith(e)) && !isIgnoredSource('/' + p))
    const seeds = candidates.filter((p) => ix.byId.has(p))
    const unknown = candidates.filter((p) => !ix.byId.has(p)) // files the graph has never seen — added since build

    if (!candidates.length) { out('impact (' + mode + '): no source changes detected'); break }

    const affected = new Map<string, { depth: number; importance: number }>()
    const testsOut = new Map<string, { depth: number }>()
    const seedSet = new Set(seeds)

    for (const seed of seeds) {
      const r = core.blast(ix, seed, { maxDepth: depth, cap: 9999 })
      for (const x of [...r.direct, ...r.transitive]) {
        if (seedSet.has(x.id)) continue
        const prev = affected.get(x.id)
        if (!prev || x.depth < prev.depth) affected.set(x.id, { depth: x.depth, importance: x.importance })
      }
      for (const t of r.tests) {
        const prev = testsOut.get(t.id)
        if (!prev || t.depth < prev.depth) testsOut.set(t.id, { depth: t.depth })
      }
    }

    const ranked = [...affected].map(([id, v]) => ({ id, depth: v.depth, importance: v.importance })).sort((a, b) => b.importance - a.importance || a.depth - b.depth)
    const testsArr = [...testsOut].map(([id, v]) => ({ id, depth: v.depth }))

    if (json) { emit({ mode, seeds, unknown, affected: ranked, tests: testsArr }); break }

    out('IMPACT (' + mode + '): ' + seeds.length + ' changed source files in graph')
    for (const s of seeds.slice(0, 10)) out('  ' + s)
    if (seeds.length > 10) out('  ... +' + (seeds.length - 10) + ' more')
    if (unknown.length) out('NOT IN GRAPH (added since build — reconcile for their impact): ' + unknown.slice(0, 5).join(', ') + (unknown.length > 5 ? '+' + (unknown.length - 5) + ' more' : ''))
    out('AFFECTED code: ' + affected.size + ' within ' + depth + ' hops')
    for (const a of ranked.slice(0, cap)) out('  ' + String(a.importance).padStart(4) + ' d' + a.depth + ' ' + a.id)
    out('TESTS to run: ' + testsOut.size)
    for (const t of testsArr) out('  d' + t.depth + '  ' + t.id)
    out("(read from the last build — the changed files' own edges may lag; reconcile to tighten)")
    break
  }
  case 'node': needId(nodeCmd); break
  case 'find': findCmd(positionals.join(' ')); break
  case 'untested': untestedCmd(positionals[0] ?? ''); break
  case 'cycles': cyclesCmd(); break
  case 'stats': {
    const m = ix.graph.meta || {}
    const curated = {
      root: m.root,
      builtAt: m.builtAt,
      schemaVersion: m.schemaVersion,
      tsVersion: m.tsVersion,
      fileCount: m.fileCount,
      symbolCount: m.symbolCount,
      nodeCount: m.nodeCount,
      edgeCount: m.edgeCount,
      edgeKinds: m.edgeKinds,
      untestedExportedFunctions: m.untestedExportedFunctions,
      weaklyTestedExportedFunctions: m.weaklyTestedExportedFunctions,
      cycles: ((m.cycles as unknown[]) || []).length,
      wiresLoaded: m.wiresLoaded,
      orphanAnnotations: ((m.orphanAnnotations as unknown[]) || []).length,
      manifestFiles: Object.keys((m.manifest as Record<string, unknown>) || {}).length,
    }
    if (json) { emit(curated); break }

    const ek = (curated.edgeKinds || {}) as Record<string, number>
    for (const [k, v] of Object.entries(curated)) {
      const val = k === 'edgeKinds' ? 'imports ' + (ek.imports || 0) + ', calls ' + (ek.calls || 0) + ', tests ' + (ek.tests || 0) + ', wires ' + (ek.wires || 0) : String(v)
      // padEnd(26) aligns the common keys; the trailing space guarantees ≥1 gap for the longest keys
      // (weaklyTestedExportedFunctions, 29 chars) that overflow the pad and would otherwise fuse with the value.
      out('  ' + k.padEnd(26) + ' ' + val)
    }
    break
  }
  case 'open': {
    const html = path.join(path.dirname(graphPath), 'webway.html')
    if (!fs.existsSync(html)) {
      process.stderr.write('no webway.html yet — run: webway build\n')
      process.exit(1)
    }
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open'
    const r = spawnSync(opener, [html], { stdio: 'ignore', shell: process.platform === 'win32' })
    if (r.error) out(html) // headless / no opener: just print the path
    break
  }
  default: usage()
}
