import * as fs from 'node:fs'
import * as path from 'node:path'
import * as core from './graph-core.mjs'
import { execFileSync, spawnSync } from 'node:child_process'
import { checkFreshness, freshnessBanner, type FreshnessReport } from './freshness'
import { SOURCE_EXTS, isIgnoredSource } from './manifest'
import { resolveRoot } from './root'
import { runInit } from './init'
import { graphHtmlPath, graphJsonPath } from './paths'
import { TOOL_DIR, scriptCommand } from './runner'

// The graph lives with the project it describes (<root>/.webway); QROOT is that root resolved from cwd.
const QROOT = ((): string | null => { try { return resolveRoot() } catch { return null } })()
const graphPath = QROOT ? graphJsonPath(QROOT) : ''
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
    // --cold: reconcile is the drift-free floor and must never depend on the planner being right.
    execFileSync(c[0]!, [...c.slice(1), root, '--cold'], { stdio: 'inherit' })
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
const whyI = rest.indexOf('--why')
const whyTarget = whyI >= 0 ? rest[whyI + 1] : null
if (whyI >= 0 && (!whyTarget || whyTarget.startsWith('--'))) { // a flag is never a target — catch `--why --json`
  process.stderr.write('blast --why needs a node id (a listed dependent)\n')
  process.exit(1)
}
const positionals = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--depth' && rest[i - 1] !== '--cap' && rest[i - 1] !== '--since' && rest[i - 1] !== '--why')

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

const printRing = (label: string, rows: Array<{ id: string; importance: number; kind: string; depth?: number; mutual?: boolean; typeOnly?: boolean }>, full: number): void => {
  out(label + ': ' + full + (rows.length < full ? ' (top ' + rows.length + ')' : ''))
  for (const r of rows) out('  ' + String(r.importance).padStart(4) + '  ' + (r.depth ? 'd' + r.depth + ' ' : '') + r.kind.padEnd(9) + ' ' + r.id + (r.mutual ? '  [cycle]' : '') + (r.typeOnly ? '  [type-only]' : ''))
}

// core.why (plain JS) returns this receipt, { self: true }, or null; typed here so the CLI stays checked.
type WhyReceipt = { self?: boolean; chain: string[]; hops: Array<{ kind: string; confidence: string; typeOnly?: boolean; to: string }>; chainConfidence: string; chainTypeOnly: boolean; mutual: boolean }

// The evidence chain behind one blast/deps row: which hops, at what confidence, justify "target breaks / is needed".
const whyCmd = (seed: string, target: string, forward: boolean): void => {
  const r = core.why(ix, seed, target, { maxDepth: depth, dir: forward ? 'dependsOn' : 'dependedOnBy' }) as WhyReceipt | null
  if (r === null) {
    process.stderr.write(target + ' is not reached from ' + seed + ' within ' + depth + ' hops — try --depth\n')
    process.exit(2)
  }
  if (r.self) {
    process.stderr.write(target + ' is part of the queried seed — blast lists its dependents instead\n')
    process.exit(2)
  }
  if (json) return emit(r)

  const chainTag = '[chain: ' + r.chainConfidence + (r.chainTypeOnly ? ', type-only' : '') + ']' + (r.mutual ? '  [cycle]' : '')
  out(forward
    ? 'WHY  ' + seed + '  needs  ' + target + '   ' + chainTag
    : 'WHY  ' + target + '  breaks when  ' + seed + '  changes   ' + chainTag)
  out('  ' + r.chain[0])
  for (const hop of r.hops) out('    --' + hop.kind + ' (' + hop.confidence + ')' + (hop.typeOnly ? ' [type-only]' : '') + '-->  ' + hop.to)
}

const blastLike = (id: string, forward: boolean): void => {
  if (whyTarget) { const wt = resolveOne(whyTarget); if (!wt) process.exit(2); return whyCmd(id, wt, forward) }
  const r = forward ? core.deps(ix, id, { maxDepth: depth, cap }) : core.blast(ix, id, { maxDepth: depth, cap })
  if (json) return emit(r)

  const verb = forward ? 'DEPENDS ON' : 'BLAST'
  const head = forward ? 'needs' : 'breaks-if-changed'
  const tests = r.testDirectCount ? '; +' + r.testDirectCount + (forward ? ' test files' : ' tests exercise it') : ''
  out(verb + '  ' + id + '  (importance ' + imp(id) + ')') // tests reported once on the next line (testDirectCount, the seed-union); the file-level testFanIn card would differ for barrel re-exports
  out(head + ': ' + r.directCount + ' direct code (' + r.exactDirectCount + ' exact, ' + r.inferredDirectCount + ' inferred' + (r.typeOnlyDirectCount ? ', ' + r.typeOnlyDirectCount + ' type-only' : '') + '), ' + r.transitiveCount + ' within ' + r.maxDepth + ' hops' + tests)
  printRing('DIRECT', r.direct, r.directCount)
  if (r.transitive.length) printRing('TRANSITIVE', r.transitive, r.transitiveCount)
  out('(exact = import / uses / file-test edge; inferred = call / symbol-test / wire edge, treat as possible not certain. [type-only] = compile-time-only. transitive rows are exact only when every hop on their discovery path is exact. counts are CODE only; tests tallied separately)')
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

// Deletion candidates: exported symbols the graph sees zero references to. Entrypoints (package.json main/
// module/browser/bin/exports) and the star-re-export chains reachable from them are read at QUERY time and
// excluded — exclusion is the safe direction for deletion advice, so over-inclusion across fields is deliberate.
type DeadNode = { id: string; kind: string; file: string; line: number; testedHow: string }
const deadCmd = (filter: string): void => {
  let pkgRead = false
  let entryStrings: string[] = []
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>
    pkgRead = true
    const collect: string[] = []
    const pushStr = (v: unknown): void => { if (typeof v === 'string') collect.push(v) }
    pushStr(pkg.main)
    pushStr(pkg.module)
    pushStr(pkg.browser) // browser may be an object map — only its string form is an entrypoint
    if (typeof pkg.bin === 'string') collect.push(pkg.bin)
    else if (pkg.bin && typeof pkg.bin === 'object') for (const v of Object.values(pkg.bin)) pushStr(v)
    // exports is an arbitrarily nested conditions/subpath map down to string targets — typeof recursion, no regex
    const walkExports = (v: unknown): void => {
      if (typeof v === 'string') collect.push(v)
      else if (Array.isArray(v)) for (const item of v) walkExports(item)
      else if (v && typeof v === 'object') for (const val of Object.values(v)) walkExports(val)
    }
    walkExports(pkg.exports)
    entryStrings = collect
  } catch { /* absent or unparseable — no entrypoints excluded; caveat below states nothing was excluded */ }

  const norm = (s: string): string => s.startsWith('./') ? s.slice(2) : s
  const entryFiles = new Set<string>()
  const unresolved = new Set<string>()
  for (const s of entryStrings.map(norm)) {
    const bucket = ix.byId.has(s) ? entryFiles : unresolved
    bucket.add(s)
  }
  const unresolvedEntryPoints = [...unresolved].sort() // typically dist/ build outputs the graph never saw

  const starAdj = new Map<string, string[]>()
  for (const e of ix.graph.edges) {
    if (e.kind === 'imports' && e.reexport) { const l = starAdj.get(e.from) || []; l.push(e.to); starAdj.set(e.from, l) }
  }
  const starReach = new Set<string>()
  const seenStar = new Set<string>(entryFiles) // entry files are surfaced as entrypointExcluded, never as star-reachable
  const q = [...entryFiles]
  for (let i = 0; i < q.length; i++) {
    for (const to of (starAdj.get(q[i]!) || [])) {
      if (!seenStar.has(to)) { seenStar.add(to); starReach.add(to); q.push(to) }
    }
  }

  const entrypointExcluded: DeadNode[] = []
  const reexportExcluded: DeadNode[] = []
  const candidates: DeadNode[] = []
  for (const n of core.dead(ix, filter) as DeadNode[]) {
    const bucket = entryFiles.has(n.file) ? entrypointExcluded : starReach.has(n.file) ? reexportExcluded : candidates
    bucket.push(n)
  }
  const byFileLine = (a: DeadNode, b: DeadNode): number => a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line
  candidates.sort(byFileLine); entrypointExcluded.sort(byFileLine); reexportExcluded.sort(byFileLine)

  // ALWAYS non-empty: a dead result is only ever "no reference the graph can see", never proof of safety.
  const caveats = [
    'static view only: dynamic/string access, reflection, and consumers outside this tsconfig project are invisible (Rice)',
    'same-file references that are not calls, and namespace-object member references that are not calls, produce no edges',
    'a dead export may still leave an unused import line to remove',
    'verify with tsc + tests before deleting',
  ]
  if (unresolvedEntryPoints.length) caveats.push('unresolved package.json entrypoints (map outside the graph, likely build output): ' + unresolvedEntryPoints.join(', '))
  if (!pkgRead || !entryStrings.length) caveats.push('no package.json entrypoints resolved — nothing excluded as externally visible')

  if (json) return emit({
    candidates: candidates.map((n) => ({ id: n.id, kind: n.kind, file: n.file, line: n.line, testedHow: n.testedHow })),
    entrypointExcluded: entrypointExcluded.map((n) => n.id),
    reexportExcluded: reexportExcluded.map((n) => n.id),
    unresolvedEntryPoints,
    caveats,
  })

  out('DEAD exports — deletion candidates (verify before deleting): ' + candidates.length + (filter ? '  in ' + filter : ''))
  for (const n of candidates) out('  L' + String(n.line).padStart(4) + '  ' + n.kind.padEnd(9) + n.id + '   testedHow ' + n.testedHow)
  if (entrypointExcluded.length || reexportExcluded.length) {
    out('EXCLUDED (externally visible): ' + entrypointExcluded.length + ' entrypoint, ' + reexportExcluded.length + ' star-re-exported')
    for (const n of entrypointExcluded) out('  ' + n.id + ' (entrypoint)')
    for (const n of reexportExcluded) out('  ' + n.id + ' (star-re-exported)')
  }
  out('cannot see:')
  for (const c of caveats) out('  ' + c)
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
      '  blast <id|substr>        who breaks if you change this (ranked, hop-bounded, exact vs inferred) (--why <dep> = evidence chain)',
      '  tests <id|substr>        which test files exercise this, transitively (run these before/after changing it)',
      '  impact [--staged|--since <ref>]  union blast of the diff (default: everything changed since the graph was built) + tests to run',
      '  deps <id|substr>         what this needs (ranked, hop-bounded)',
      '  neighbours <id|substr>   direct dependents + dependencies (1 hop, ranked)',
      '  path <fromId> <toId>     concrete dependency chain (the evidence a link is real)',
      '  node <id|substr>         facts: file, line, tested, importance, degree',
      '  find <substr>            list matching node ids',
      '  untested [module]        exported functions with no symbol test (split: none vs file-only-incidental)',
      '  dead [module]            exported symbols nothing imports, calls, or tests — deletion candidates (caveated)',
      '  cycles                   dependency cycles (non-trivial SCCs; blast/deps among members is mutual)',
      '  stats                    graph summary',
      '  init                     build + wire this repo (agent fragment into AGENTS.md/CLAUDE.md, .gitignore)',
      '  open                     open the treemap viewer (from this project\'s .webway/)',
      '  reconcile                full rebuild (refresh call edges + manifest)',
      '',
      'ids: "path/file.ts" (file) or "path/file.ts#symbol" (function). Default depth 3, cap 15. blast/deps take --why <id>.',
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
      const gitOk = (args: string[]): boolean => { try { execFileSync('git', args, { cwd: ROOT, stdio: 'pipe' }); return true } catch { return false } }
      if (!gitOk(['rev-parse', '--is-inside-work-tree'])) process.stderr.write('git unavailable or not a repository — default (no-flag) impact works without git\n')
      else if (sinceRef && !gitOk(['rev-parse', '--verify', '--quiet', sinceRef])) process.stderr.write('unknown git ref: ' + sinceRef + '\n')
      else process.stderr.write('git diff failed\n')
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
  case 'dead': deadCmd(positionals[0] ?? ''); break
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
      const val = k === 'edgeKinds' ? 'imports ' + (ek.imports || 0) + ', uses ' + (ek.uses || 0) + ', calls ' + (ek.calls || 0) + ', tests ' + (ek.tests || 0) + ', wires ' + (ek.wires || 0) : String(v)
      // padEnd(26) aligns the common keys; the trailing space guarantees ≥1 gap for the longest keys
      // (weaklyTestedExportedFunctions, 29 chars) that overflow the pad and would otherwise fuse with the value.
      out('  ' + k.padEnd(26) + ' ' + val)
    }
    break
  }
  case 'open': {
    const html = graphHtmlPath(QROOT)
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
