// src/query/ is deliberately OUTSIDE the continuity fold — query-side code cannot change graph content.
// The callable verbs layer every Wave-3 face shares: a verbatim move of query.ts's verb logic, rendering the
// SAME bytes into accumulators so the CLI, socket, and MCP faces stay byte-identical by construction.
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as core from '../graph-core.mjs'
import { execFileSync, spawnSync } from 'node:child_process'
import { checkFreshness, freshnessBanner, type FreshnessReport } from '../freshness'
import { SOURCE_EXTS, isIgnoredSource } from '../manifest'
import { graphHtmlPath } from '../paths'
import { TOOL_DIR } from '../runner'
import { FLOW_TRIGGER_KINDS, loadFlowAtlas } from '../flow'
import { compileContextPacket } from '../context-packet'
import type { Graph } from '../schema'
import type { GraphSession } from './session'

export type QueryResult = { stdout: string; stderr: string; exit: number }

// The socket face serves exactly these — read-only, no client-relative path args.
export const DAEMON_VERBS: Set<string> = new Set(['blast', 'tests', 'deps', 'neighbours', 'neighbors', 'path', 'impact', 'rank', 'node', 'find', 'untested', 'dead', 'cycles', 'stats', 'entries', 'flows', 'context'])

// process.exit removal: bail throws this, caught once at the runQuery boundary — runQuery never kills its host process.
// A function declaration (not a const arrow) so its `never` return drives the same control-flow narrowing process.exit gave.
class ExitSignal { constructor(readonly code: number) {} }
function bail(code: number): never { throw new ExitSignal(code) }

// `dead --preset next`: files whose exports the framework invokes by convention — a static importer graph sees
// them as dead (37/51 of one field run's candidates). Frozen sets; exclusion is the safe direction for deletion
// advice, and the whole FILE is excluded (per-export granularity would under-exclude segment-config exports).
const NEXT_APP_BASENAMES = new Set(['route', 'page', 'layout', 'template', 'loading', 'error', 'global-error', 'not-found', 'default', 'opengraph-image', 'twitter-image', 'icon', 'apple-icon', 'sitemap', 'robots', 'manifest'])
const NEXT_ROOT_BASENAMES = new Set(['middleware', 'instrumentation', 'next.config'])
const isNextConvention = (file: string): boolean => {
  const segs = file.split('/')
  const last = segs[segs.length - 1]!
  const dot = last.lastIndexOf('.')
  const base = dot > 0 ? last.slice(0, dot) : last
  const underApp = segs[0] === 'app' || (segs[0] === 'src' && segs[1] === 'app') // first-segment anchored: lib/app/* is NOT excluded
  const underPages = segs[0] === 'pages' || (segs[0] === 'src' && segs[1] === 'pages')
  const atRoot = segs.length === 1 || (segs.length === 2 && segs[0] === 'src')
  return (underApp && NEXT_APP_BASENAMES.has(base)) || underPages || (atRoot && NEXT_ROOT_BASENAMES.has(base))
}

export const runQuery = (argv: string[], session: GraphSession): QueryResult => {
  const [cmd, ...rest] = argv
  let sOut = ''
  let sErr = ''
  // One boundary try/catch: EVERY bail (incl. the flag-parse usage errors) unwinds here into an exit code.
  try {
    const cur = session.current()
    if (!cur.ok) return { stdout: '', stderr: cur.stderr, exit: cur.exit }
    const ix = cur.ix
    // query.ts:13 computed QROOT via the identical resolveRoot() call, so meta.root || qroot == the old meta.root || resolveRoot().
    const ROOT = (ix.graph.meta && typeof ix.graph.meta.root === 'string' && ix.graph.meta.root) || session.qroot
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
      sErr += '--since needs a git ref\n'
      bail(1)
    }
    const whyI = rest.indexOf('--why')
    const whyTarget = whyI >= 0 ? rest[whyI + 1] : null
    if (whyI >= 0 && (!whyTarget || whyTarget.startsWith('--'))) { // a flag is never a target — catch `--why --json`
      sErr += 'blast --why needs a node id (a listed dependent)\n'
      bail(1)
    }
    const presetI = rest.indexOf('--preset')
    const presetName = presetI >= 0 ? rest[presetI + 1] : null
    if (presetI >= 0 && (!presetName || presetName.startsWith('--'))) {
      sErr += '--preset needs a preset name (available: next)\n'
      bail(1)
    }
    if (presetName && presetName !== 'next') {
      sErr += 'unknown preset: ' + presetName + ' (available: next)\n'
      bail(1)
    }
    const kindI = rest.indexOf('--kind')
    const kindName = kindI >= 0 ? rest[kindI + 1] : null
    if (kindI >= 0 && (!kindName || kindName.startsWith('--'))) {
      sErr += '--kind needs a trigger kind (' + FLOW_TRIGGER_KINDS.join(', ') + ')\n'
      bail(1)
    }
    if (kindName && !(FLOW_TRIGGER_KINDS as readonly string[]).includes(kindName)) {
      sErr += 'unknown trigger kind: ' + kindName + ' (available: ' + FLOW_TRIGGER_KINDS.join(', ') + ')\n'
      bail(1)
    }
    const positionals = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--depth' && rest[i - 1] !== '--cap' && rest[i - 1] !== '--since' && rest[i - 1] !== '--why' && rest[i - 1] !== '--preset' && rest[i - 1] !== '--kind' && rest[i - 1] !== '--id' && rest[i - 1] !== '--budget-bytes')

    let FR: FreshnessReport | null = null // hoisted: `impact` reads the gate's diff set + every --json answer carries the freshness envelope

    const out = (s: string): void => { sOut += s + '\n' }
    const emit = (obj: unknown): void => out(JSON.stringify({ v: 1, freshness: FR && { fresh: FR.fresh, mustRebuild: FR.mustRebuild, builtAt: (ix.graph.meta && ix.graph.meta.builtAt) || null, continuity: FR.continuity ?? null, changed: FR.changed.length, added: FR.added.length, deleted: FR.deleted.length, changedFiles: FR.changed.slice(0, 10), reason: FR.reason || null }, answer: obj }))
    const imp = (id: string): number => core.importance(ix, id)
    const tfi = (id: string): number => core.testFanIn(ix, id)
    const impLabel = (id: string): string => {
      const t = tfi(id)
      return 'importance ' + imp(id) + (t ? ', +' + t + ' tests' : '')
    }
    // A graph with ZERO tests edges (a tier-0 foreign producer) must not read as "everything is untested and
    // nothing needs running" — absence of test knowledge is not knowledge of absence. One line, three verbs.
    const NO_TEST_EDGES_NOTE = 'note: this graph carries no test edges — test knowledge unknown, not proven absent'
    const graphHasTestEdges = (): boolean => (ix.graph.edges as Array<{ kind: string }>).some((e) => e.kind === 'tests')

    const resolveOne = (q: string): string | null => {
      const hits = core.resolve(ix, q)
      if (hits.length === 1) return hits[0]!

      if (hits.length === 0) {
        sErr += 'No node matches "' + q + '". Try: query find ' + q + '\n'
        return null
      }

      sErr += 'Ambiguous "' + q + '" (' + hits.length + ' matches):\n'
      for (const h of hits.slice(0, 25)) sErr += '  ' + h + '\n'
      if (hits.length > 25) sErr += '  ... +' + (hits.length - 25) + ' more\n'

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
        sErr += target + ' is not reached from ' + seed + ' within ' + depth + ' hops — try --depth\n'
        bail(2)
      }
      if (r.self) {
        sErr += target + ' is part of the queried seed — blast lists its dependents instead\n'
        bail(2)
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
      if (whyTarget) { const wt = resolveOne(whyTarget); if (!wt) bail(2); return whyCmd(id, wt, forward) }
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
      if (!graphHasTestEdges()) out(NO_TEST_EDGES_NOTE)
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
      if (!graphHasTestEdges()) out(NO_TEST_EDGES_NOTE)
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
      const presetExcluded: DeadNode[] = []
      const candidates: DeadNode[] = []
      for (const n of core.dead(ix, filter) as DeadNode[]) {
        const bucket = (presetName && isNextConvention(n.file)) ? presetExcluded : entryFiles.has(n.file) ? entrypointExcluded : starReach.has(n.file) ? reexportExcluded : candidates
        bucket.push(n)
      }
      const byFileLine = (a: DeadNode, b: DeadNode): number => a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line
      candidates.sort(byFileLine); entrypointExcluded.sort(byFileLine); reexportExcluded.sort(byFileLine); presetExcluded.sort(byFileLine)

      // ALWAYS non-empty: a dead result is only ever "no reference the graph can see", never proof of safety.
      const caveats = [
        'static view only: dynamic/string access, reflection, and consumers outside this tsconfig project are invisible (Rice)',
        'same-file references that are not calls, and namespace-object member references that are not calls, produce no edges',
        'a dead export may still leave an unused import line to remove',
        'verify with tsc + tests before deleting',
      ]
      if (unresolvedEntryPoints.length) caveats.push('unresolved package.json entrypoints (map outside the graph, likely build output): ' + unresolvedEntryPoints.join(', '))
      if (!pkgRead || !entryStrings.length) caveats.push('no package.json entrypoints resolved — nothing excluded as externally visible')
      if (presetName) caveats.push('preset next excludes App Router/pages/middleware convention files wholesale — a genuinely dead helper inside one is not reported; check those files by hand. Detection anchors at the GRAPH ROOT (app/, src/app/, pages/): in a monorepo, build per package or nested apps keep their convention noise')

      if (json) return emit({
        candidates: candidates.map((n) => ({ id: n.id, kind: n.kind, file: n.file, line: n.line, testedHow: n.testedHow })),
        entrypointExcluded: entrypointExcluded.map((n) => n.id),
        reexportExcluded: reexportExcluded.map((n) => n.id),
        presetExcluded: presetExcluded.map((n) => n.id),
        preset: presetName ?? null,
        unresolvedEntryPoints,
        caveats,
      })

      out('DEAD exports — deletion candidates (verify before deleting): ' + candidates.length + (filter ? '  in ' + filter : ''))
      for (const n of candidates) out('  L' + String(n.line).padStart(4) + '  ' + n.kind.padEnd(9) + n.id + '   testedHow ' + n.testedHow)
      if (entrypointExcluded.length || reexportExcluded.length || presetExcluded.length) {
        out('EXCLUDED (externally visible): ' + entrypointExcluded.length + ' entrypoint, ' + reexportExcluded.length + ' star-re-exported' + (presetName ? ', ' + presetExcluded.length + ' framework convention (next)' : ''))
        for (const n of entrypointExcluded) out('  ' + n.id + ' (entrypoint)')
        for (const n of reexportExcluded) out('  ' + n.id + ' (star-re-exported)')
        for (const n of presetExcluded) out('  ' + n.id + ' (framework convention)')
      }
      out('cannot see:')
      for (const c of caveats) out('  ' + c)
    }

    // Runtime vs type-only-closed cycle split (0.6.0). typeOnlyClosed = full-graph SCCs sharing NO member with any
    // runtime SCC — provably closed only via type-only edges (no runtime init hazard; TypeScript erases them).
    // Partial overlaps stay unlabeled: the runtime list already tells the truth there — safe direction. A graph
    // predating meta.runtimeCycles degrades to runtime = all cycles, typeOnlyClosed = [] — never over-claims benign.
    const cycleSplit = (meta: Record<string, unknown> | undefined): { runtime: string[][]; typeOnlyClosed: string[][]; unsplit: boolean; known: boolean } => {
      // known: meta.cycles ABSENT means the producer never computed SCCs (foreign graphs may not) — that is
      // "unknown", never "none"; [] means verified-none. Presenting absence as absence-of-cycles would be a lie.
      const known = !!meta && meta.cycles !== undefined
      const all = ((meta && meta.cycles) || []) as string[][]
      const rtRaw = meta && meta.runtimeCycles
      // Array.isArray, not truthiness: a malformed runtimeCycles ('hello', {}, 42) in a hand-edited baseline
      // must degrade to the unsplit fallback, never crash the diff with a TypeError.
      if (!Array.isArray(rtRaw)) return { runtime: all, typeOnlyClosed: [], unsplit: true, known }
      const rt = (rtRaw as unknown[]).filter((c): c is string[] => Array.isArray(c))
      const rtMembers = new Set<string>()
      for (const c of rt) for (const id of c) rtMembers.add(id)
      return { runtime: rt, typeOnlyClosed: all.filter((c) => !c.some((id) => rtMembers.has(id))), unsplit: false, known }
    }

    const cyclesCmd = (): void => {
      const { runtime, typeOnlyClosed, known } = cycleSplit(ix.graph.meta)
      if (json) return emit(known ? { runtime, typeOnlyClosed } : { runtime: [], typeOnlyClosed: [], unknown: true })

      if (!known) return out('DEPENDENCY CYCLES: unknown (this producer did not compute SCCs)')
      if (!runtime.length && !typeOnlyClosed.length) return out('DEPENDENCY CYCLES: none')
      const list = (cs: string[][]): void => cs.forEach((c, i) => {
        out('  cycle ' + (i + 1) + ' (' + c.length + ' nodes):')
        for (const id of c) out('    ' + id)
      })
      out('DEPENDENCY CYCLES — runtime (value edges): ' + runtime.length + (runtime.length ? '  (blast/deps among members is mutual)' : ''))
      list(runtime)
      if (typeOnlyClosed.length) {
        out('TYPE-ONLY CLOSED (compile-time only, no runtime hazard): ' + typeOnlyClosed.length)
        list(typeOnlyClosed)
      }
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
          '  rank [--staged|--since <ref>]  changed files ranked by blast importance + tested status (the review/partition primitive)',
          '  deps <id|substr>         what this needs (ranked, hop-bounded)',
          '  neighbours <id|substr>   direct dependents + dependencies (1 hop, ranked)',
          '  path <fromId> <toId>     concrete dependency chain (the evidence a link is real)',
          '  node <id|substr>         facts: file, line, tested, importance, degree',
          '  find <substr>            list matching node ids',
          '  untested [module]        exported functions with no symbol test (split: none vs file-only-incidental)',
          '  dead [module] [--preset next]  exported symbols nothing imports, calls, or tests — deletion candidates (caveated)',
          '  cycles                   dependency cycles (non-trivial SCCs; blast/deps among members is mutual)',
          '  stats                    graph summary',
          '  entries [--kind <kind>]  evidence-backed application entrypoints plus explicit extraction coverage',
          '  flows                    known trigger-to-effect flows plus gaps/coverage (never infers flow from imports)',
          '  context --budget-bytes N [--id <exact-id> ... | --staged | --since <ref>]  one bounded agent packet; default scope is graph drift',
          '  diff <old-graph.json>   deltas vs a saved graph (--ratchet: exit 4 when untested exports or runtime cycles increase)',
          '  review --base <old-graph.json> --since <ref> [--preset next] [--out <dir>]   write the full review evidence bundle (rank, ratchet, dead, untested×changed, env reads) to .webway/evidence/',
          '  validate <graph.json>   check any graph file against the SPEC.md contract (foreign extractors start here)',
          '  init                     build + wire this repo (agent fragment into AGENTS.md/CLAUDE.md, .gitignore)',
          '  open                     open the treemap viewer (from this project\'s .webway/)',
          '  reconcile                full rebuild (refresh call edges + manifest)',
          '',
          'ids: "path/file.ts" (file) or "path/file.ts#symbol" (function). Default depth 3, cap 15. blast/deps take --why <id>.',
        ].join('\n'),
      )

    // ONE owner of change-set enumeration (impact + rank): the mode naming, the git -z listing with its two
    // hard-won fixes (NUL split so core.quotePath'd non-ASCII names survive; realpath on BOTH git-toplevel and
    // ROOT so a symlinked root can't silently drop the whole diff), the error taxonomy, and the source filter.
    const changedSet = (): { mode: string; candidates: string[] } => {
      const mode = sinceRef ? 'since ' + sinceRef : staged ? 'staged' : 'working set'
      // stdio pipes stderr: a failing git child must not leak its raw 'fatal:' noise onto the DIRECT face while
      // the daemon face swallows it into daemon.log — both faces must carry identical bytes (our own messages).
      const gitList = (args: string[]): string[] => {
        const gitTop = fs.realpathSync(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim())
        const base = fs.realpathSync(ROOT)
        return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split('\0').filter(Boolean).map((p) => path.relative(base, path.join(gitTop, p)).split(path.sep).join('/')).filter((r) => !r.startsWith('..'))
      }
      // Resolve user input to a commit before passing it to `git diff`: a ref such as `-R` must never become a
      // git option. `--end-of-options` closes that injection class; the resulting hex id is safe before `--`.
      const resolveSince = (): string => execFileSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', sinceRef + '^{commit}'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

      let raw: string[]
      try {
        raw = sinceRef ? gitList(['diff', '--name-only', '-z', resolveSince(), '--']) : staged ? gitList(['diff', '--name-only', '-z', '--cached']) : [...FR!.changed, ...FR!.added, ...FR!.deleted]
      } catch {
        const gitOk = (args: string[]): boolean => { try { execFileSync('git', args, { cwd: ROOT, stdio: 'pipe' }); return true } catch { return false } }
        if (!gitOk(['rev-parse', '--is-inside-work-tree'])) sErr += 'git unavailable or not a repository — the default (no-flag) mode works without git\n'
        else if (sinceRef && !gitOk(['rev-parse', '--verify', '--quiet', '--end-of-options', sinceRef + '^{commit}'])) sErr += 'unknown git ref: ' + sinceRef + '\n'
        else sErr += 'git diff failed\n'
        bail(1)
      }

      // A foreign extractor's graph (SPEC.md) declares its own source extensions — filtering a .py diff through
      // the TS list would silently drop every file. Native/legacy graphs fall back to SOURCE_EXTS byte-identically.
      // Foreign WITHOUT sourceExts: membership fallback (manifest keys + node ids) — new files stay invisible to
      // impact/rank until rebuild; validate warns the producer toward the one-line fix.
      const meta = (ix.graph.meta || {}) as Record<string, unknown>
      const ext = meta.extractor as { name?: unknown; sourceExts?: unknown } | undefined
      const declared = ext && Array.isArray(ext.sourceExts) && ext.sourceExts.length > 0 && ext.sourceExts.every((e) => typeof e === 'string') ? ext.sourceExts as string[] : null
      const foreignNoExts = !declared && !!ext && typeof ext.name === 'string' && ext.name !== 'webway-ts'
      if (mode === 'working set' && FR && FR.continuity === 'unknown') sErr += 'no manifest — working-set mode cannot see changes on this graph; use --staged or --since\n'
      if (foreignNoExts) {
        const manifestKeys = new Set(Object.keys((meta.manifest as Record<string, unknown>) || {}))
        return { mode, candidates: raw.filter((p) => (manifestKeys.has(p) || ix.byId.has(p)) && !isIgnoredSource('/' + p)) }
      }
      const exts = declared ?? SOURCE_EXTS
      return { mode, candidates: raw.filter((p) => exts.some((e) => p.endsWith(e)) && !isIgnoredSource('/' + p)) }
    }

    const needId = (fn: (id: string) => void): void => {
      const q = positionals[0]
      if (!q) {
        sErr += 'Missing argument.\n'
        usage()
        bail(1)
      }

      const id = resolveOne(q)
      if (!id) bail(2)

      fn(id)
    }

    if (cmd) {
      try {
        FR = checkFreshness(ix.graph, ROOT, TOOL_DIR)
      } catch (e) {
        FR = { continuityOk: false, mustRebuild: true, fresh: false, reason: 'freshness check failed: ' + (e instanceof Error ? e.message : String(e)), changed: [], added: [], deleted: [], total: 0 }
      }

      sErr += freshnessBanner(FR) + '\n'

      if (FR.mustRebuild && cmd !== 'stats' && cmd !== 'open') {
        sErr += 'Refusing to answer from an incompatible graph - rebuild first.\n'
        bail(3)
      }
    }

    switch (cmd) {
      case 'blast': needId((id) => blastLike(id, false)); break
      case 'tests': needId(testsCmd); break
      case 'deps': needId((id) => blastLike(id, true)); break
      case 'neighbours': case 'neighbors': needId(neighbours); break
      case 'path': {
        const a = resolveOne(positionals[0] ?? ''), b = resolveOne(positionals[1] ?? '')
        if (!a || !b) bail(2)
        pathCmd(a, b)
        break
      }
      case 'impact': {
        const { mode, candidates } = changedSet()
        const seeds = candidates.filter((p) => ix.byId.has(p))
        const unknown = candidates.filter((p) => !ix.byId.has(p)) // files the graph has never seen — added since build

        // --json ALWAYS gets the machine envelope, even for the empty case — MCP wraps this stdout expecting the
        // envelope, and review JSON.parses it; a bare text line here was a latent crash for both machine faces.
        if (!candidates.length) {
          if (json) { emit({ mode, seeds: [], unknown: [], affected: [], tests: [] }); break }
          out('impact (' + mode + '): no source changes detected')
          break
        }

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
        if (!graphHasTestEdges()) out(NO_TEST_EDGES_NOTE)
        for (const t of testsArr) out('  d' + t.depth + '  ' + t.id)
        out("(read from the last build — the changed files' own edges may lag; reconcile to tighten)")
        break
      }
      case 'rank': {
        const { mode, candidates } = changedSet()
        // Same machine-face rule as impact above: --json gets the envelope even when empty.
        if (!candidates.length) {
          if (json) { emit({ mode, ranked: [], notInGraph: [] }); break }
          out('rank (' + mode + '): no source changes detected')
          break
        }
        const inGraph = candidates.filter((p) => ix.byId.has(p))
        const notInGraph = candidates.filter((p) => !ix.byId.has(p))
        // The partition primitive: EVERY changed file ranked (no --cap — completeness is the point), importance
        // desc then id asc so two runs over the same diff are byte-identical.
        const ranked = inGraph.map((id) => {
          const n = ix.byId.get(id) as { tested?: boolean; testedHow?: string }
          return { id, importance: imp(id), tested: n.tested === true, testedHow: (n.testedHow ?? 'none') as string }
        }).sort((a, b) => b.importance - a.importance || (a.id < b.id ? -1 : 1))

        if (json) { emit({ mode, ranked, notInGraph }); break }

        out('RANK (' + mode + '): ' + ranked.length + ' changed source files in graph')
        for (const r of ranked) out('  ' + String(r.importance).padStart(4) + '  ' + (r.tested ? 'tested' : 'UNTESTED').padEnd(8) + '  ' + r.id)
        if (notInGraph.length) out('NOT IN GRAPH (added since build or never analysed — reconcile to rank them): ' + notInGraph.slice(0, 5).join(', ') + (notInGraph.length > 5 ? ' +' + (notInGraph.length - 5) + ' more' : ''))
        out('(rank = blast importance: distinct dependent code files; tested = a test imports the file. Deep-read high-importance UNTESTED first.)')
        break
      }
      case 'node': needId(nodeCmd); break
      case 'find': findCmd(positionals.join(' ')); break
      case 'untested': untestedCmd(positionals[0] ?? ''); break
      case 'dead': deadCmd(positionals[0] ?? ''); break
      case 'cycles': cyclesCmd(); break
      case 'entries': {
        const loaded = loadFlowAtlas(session.qroot, ix.graph as Graph)
        if (loaded.status !== 'available') {
          const answer = { status: loaded.status, reason: loaded.reason, entries: [], coverage: null }
          if (json) emit(answer)
          else out('APPLICATION ENTRIES: ' + loaded.status + ' — ' + loaded.reason)
          break
        }
        const atlas = loaded.atlas
        const entries = kindName ? atlas.triggers.filter((trigger) => trigger.kind === kindName) : atlas.triggers
        const gapById = new Map(atlas.gaps.map((gap) => [gap.id, gap]))
        const factById = new Map(atlas.facts.map((fact) => [fact.id, fact]))
        const selectedFactIds = new Set(entries.flatMap((entry) => entry.factIds))
        const answer = {
          status: 'available',
          artifactFingerprint: atlas.artifactFingerprint,
          extractors: atlas.extractors,
          entries,
          facts: atlas.facts.filter((fact) => selectedFactIds.has(fact.id)),
          coverage: kindName ? { [kindName]: atlas.coverage.triggerKinds[kindName as keyof typeof atlas.coverage.triggerKinds] } : atlas.coverage.triggerKinds,
          gaps: entries.flatMap((entry) => entry.gapIds.map((id) => gapById.get(id)).filter(Boolean)),
        }
        if (json) { emit(answer); break }

        out('APPLICATION ENTRIES: ' + entries.length + (kindName ? ' (' + kindName + ')' : '') + ' — Flow Atlas v' + atlas.schemaVersion)
        for (const entry of entries) {
          const gapLabel = entry.gapIds.length ? '  [gap: ' + entry.gapIds.map((id) => gapById.get(id)?.kind || 'unknown').join(', ') + ']' : ''
          const evidence = [...new Set(entry.factIds.map((id) => factById.get(id)?.evidence.class || 'unknown'))].sort().join('+')
          out('  ' + entry.kind.padEnd(15) + ' ' + entry.name + ' -> ' + entry.target + '  [' + evidence + ' evidence]' + gapLabel)
        }
        if (!entries.length) out('  no entries in the selected known data')
        out('COVERAGE (unavailable means not scanned, never none):')
        const coverageRows = kindName ? [kindName] : [...FLOW_TRIGGER_KINDS]
        for (const kind of coverageRows) {
          const row = atlas.coverage.triggerKinds[kind as keyof typeof atlas.coverage.triggerKinds]
          out('  ' + kind.padEnd(15) + ' ' + row.status + (row.count === undefined ? '' : ' (' + row.count + ')') + (row.reason ? ' — ' + row.reason : ''))
        }
        break
      }
      case 'flows': {
        const loaded = loadFlowAtlas(session.qroot, ix.graph as Graph)
        if (loaded.status !== 'available') {
          const answer = { status: loaded.status, reason: loaded.reason, flows: [], coverage: null }
          if (json) emit(answer)
          else out('APPLICATION FLOWS: ' + loaded.status + ' — ' + loaded.reason)
          break
        }
        const atlas = loaded.atlas
        const answer = { status: atlas.coverage.flows.status, extractors: atlas.extractors, triggers: atlas.triggers, effects: atlas.effects, facts: atlas.facts, flows: atlas.flows, coverage: atlas.coverage, knownTriggers: atlas.triggers.length, knownEffects: atlas.effects.length, gaps: atlas.gaps }
        if (json) { emit(answer); break }
        out('APPLICATION FLOWS: ' + atlas.coverage.flows.status + (atlas.coverage.flows.reason ? ' — ' + atlas.coverage.flows.reason : ''))
        out('  known triggers ' + atlas.triggers.length + ' · known effects ' + atlas.effects.length + ' · complete flows ' + atlas.flows.length + ' · explicit gaps ' + atlas.gaps.length)
        for (const flow of atlas.flows) out('  ' + flow.name + '  (' + flow.steps.length + ' steps, ' + flow.coverage.gaps + ' gaps)')
        break
      }
      case 'context': {
        for (const flag of ['--budget-bytes', '--since', '--depth', '--staged', '--json']) {
          const count = rest.filter((value) => value === flag).length
          if (count > 1) {
            sErr += 'context accepts ' + flag + ' at most once\n'
            bail(1)
          }
        }
        const valueFlags = new Set(['--id', '--since', '--depth', '--budget-bytes'])
        const switchFlags = new Set(['--staged', '--json'])
        for (let i = 0; i < rest.length; i++) {
          const value = rest[i]!
          if (valueFlags.has(value)) {
            const next = rest[i + 1]
            if (!next || next.startsWith('--')) {
              sErr += 'context ' + value + ' needs a value\n'
              bail(1)
            }
            i++
          } else if (switchFlags.has(value)) {
            continue
          } else if (value.startsWith('--')) {
            sErr += 'unknown context flag: ' + value + '\n'
            bail(1)
          }
        }
        const budgetPositions = rest.flatMap((value, index) => value === '--budget-bytes' ? [index] : [])
        if (budgetPositions.length !== 1) {
          sErr += 'context needs exactly one --budget-bytes <positive integer>\n'
          bail(1)
        }
        const budgetRaw = rest[budgetPositions[0]! + 1]
        const budgetBytes = Number(budgetRaw)
        if (!budgetRaw || budgetRaw.startsWith('--') || !Number.isSafeInteger(budgetBytes) || budgetBytes <= 0) {
          sErr += 'context --budget-bytes must be a positive safe integer\n'
          bail(1)
        }
        if (!Number.isSafeInteger(depth) || depth <= 0) {
          sErr += 'context --depth must be a positive safe integer\n'
          bail(1)
        }
        if (staged && sinceRef) {
          sErr += 'context accepts one scope: --staged or --since, not both\n'
          bail(1)
        }
        const idPositions = rest.flatMap((value, index) => value === '--id' ? [index] : [])
        const requestedIds: string[] = []
        for (const index of idPositions) {
          const value = rest[index + 1]
          if (!value || value.startsWith('--')) {
            sErr += 'context --id needs an exact graph node id\n'
            bail(1)
          }
          requestedIds.push(value)
        }
        if (requestedIds.length && (staged || sinceRef)) {
          sErr += 'context accepts exact --id values or one diff scope, not both\n'
          bail(1)
        }
        if (positionals.length) {
          sErr += 'context node ids must use --id so exact intent is explicit\n'
          bail(1)
        }
        const scope = requestedIds.length ? { mode: 'nodes', candidates: requestedIds } : changedSet()
        const flow = loadFlowAtlas(session.qroot, ix.graph as Graph)
        const packet = compileContextPacket(ix, FR!, flow, { mode: scope.mode, ids: scope.candidates, maxDepth: depth, budgetBytes })
        // `context` has one face: canonical JSON whether or not --json was repeated. This exact payload is what
        // direct CLI, daemon, and MCP transport, so no renderer can discard an omission or evidence class.
        out(packet.json)
        break
      }
      case 'stats': {
        const m = ix.graph.meta || {}
        const cs = cycleSplit(m as Record<string, unknown>)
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
          cycles: cs.known ? cs.runtime.length : 'unknown',
          typeOnlyClosedCycles: cs.known ? cs.typeOnlyClosed.length : 'unknown',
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
        const html = graphHtmlPath(session.qroot)
        if (!fs.existsSync(html)) {
          sErr += 'no webway.html yet — run: webway build\n'
          bail(1)
        }
        const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open'
        const r = spawnSync(opener, [html], { stdio: 'ignore', shell: process.platform === 'win32' })
        if (r.error) out(html) // headless / no opener: just print the path
        break
      }
      case 'diff': {
        // The gate already ran (this case sits after the gate block): a stale CURRENT graph refused with exit 3 like
        // any read verb. The baseline is a snapshot by definition — no gate, and no meta.root mismatch warning, because
        // the Action builds its base graph in a temp worktree whose absolute root always differs. Not a DAEMON_VERB:
        // the baseline is a client-relative path the no-cwd socket protocol cannot carry.
        const basePath = positionals[0]
        if (!basePath) {
          sErr += 'diff needs a saved graph path (webway diff <old-graph.json>)\n'
          bail(1)
        }
        let baseRaw: unknown
        try {
          baseRaw = JSON.parse(fs.readFileSync(basePath, 'utf8'))
        } catch (e) {
          sErr += 'cannot read baseline graph ' + basePath + ' (' + (e instanceof Error ? e.message : String(e)) + ')\n'
          bail(1)
        }
        const base = baseRaw as { meta?: { schemaVersion?: number } }
        if (base.meta?.schemaVersion !== ix.graph.meta.schemaVersion) {
          sErr += 'schema mismatch: baseline is v' + base.meta?.schemaVersion + ', current is v7 — cross-schema deltas are not comparable\n'
          bail(1)
        }
        const baseIx = core.indexGraph(baseRaw)

        // Graph-derivable facts only, computed identically on both sides (the untested path is the one meta pins).
        const summarize = (g: ReturnType<typeof core.indexGraph>) => {
          const graph = g.graph
          const nodesByKind = new Map<string, number>()
          for (const n of graph.nodes) nodesByKind.set(n.kind, (nodesByKind.get(n.kind) || 0) + 1)
          const edgesByKind = new Map<string, number>()
          let exact = 0
          let inferred = 0
          for (const e of graph.edges) {
            edgesByKind.set(e.kind, (edgesByKind.get(e.kind) || 0) + 1)
            if (e.confidence === 'exact') exact += 1
            else inferred += 1
          }
          const untested = (core.untested(g, '') as Array<{ id: string }>).map((n) => n.id)
          const split = cycleSplit((graph.meta || {}) as Record<string, unknown>)
          const canon = (cs2: string[][]): string[] => cs2.map((members) => [...members].sort().join(' -> ')) // canonical: members sorted then joined
          // cycles = RUNTIME canonicals; cyclesFull = the full-graph list, needed when an unsplit baseline forces
          // a like-for-like gate (type-only bridges can MERGE value cycles, so the full list can UNDER-count
          // runtime cycles — the naive fallback falsely exits 4 on an unchanged tree).
          return { builtAt: (graph.meta && graph.meta.builtAt) || null, nodesByKind, nodesTotal: graph.nodes.length, edgesByKind, byConfidence: { exact, inferred }, edgesTotal: graph.edges.length, untested, cycles: canon(split.runtime), cyclesFull: canon((((graph.meta || {}) as Record<string, unknown>).cycles || []) as string[][]), cyclesTypeOnly: canon(split.typeOnlyClosed), unsplit: split.unsplit, cyclesKnown: split.known }
        }
        const baseSum = summarize(baseIx)
        const curSum = summarize(ix)

        const baseUntested = new Set(baseSum.untested)
        const curUntested = new Set(curSum.untested)
        const newUntested = curSum.untested.filter((id) => !baseUntested.has(id)).sort()
        const fixedUntested = baseSum.untested.filter((id) => !curUntested.has(id)).sort()
        // Ratchet v1: absolute global counts only — an inferred hop-bounded blast must never gate a merge.
        // The cycle arm gates only when BOTH sides actually computed cycles: gating on unknowable data is a lie.
        // Unsplit baseline (predates runtimeCycles): gate LIKE-FOR-LIKE on the full-graph lists — pre-split
        // semantics for that one transition diff. Comparing full-vs-runtime is wrong in BOTH directions:
        // type-only bridges can MERGE value cycles (full under-counts -> false exit 4 on an unchanged tree)
        // or enlarge them (full over-counts). The runtime gate resumes once the baseline is refreshed.
        const cyclesComparable = baseSum.cyclesKnown && curSum.cyclesKnown
        const likeForLike = cyclesComparable && baseSum.unsplit
        const baseGate = likeForLike ? baseSum.cyclesFull : baseSum.cycles
        const curGate = likeForLike ? curSum.cyclesFull : curSum.cycles
        const baseCycles = new Set(baseGate)
        const curCycles = new Set(curGate)
        const cyclesAdded = curGate.filter((c) => !baseCycles.has(c)).sort()
        const cyclesRemoved = baseGate.filter((c) => !curCycles.has(c)).sort()
        const regressed = curSum.untested.length > baseSum.untested.length || (cyclesComparable && curGate.length > baseGate.length)

        if (json) {
          const side = (s: ReturnType<typeof summarize>) => ({
            builtAt: s.builtAt,
            nodes: { byKind: Object.fromEntries(s.nodesByKind), total: s.nodesTotal },
            edges: { byKind: Object.fromEntries(s.edgesByKind), byConfidence: s.byConfidence, total: s.edgesTotal },
            untested: s.untested,
            cycles: s.cycles,
            cyclesTypeOnly: s.cyclesTypeOnly,
          })
          emit({ base: side(baseSum), current: side(curSum), newUntested, fixedUntested, cyclesAdded, cyclesRemoved, ratchet: { pass: !regressed, untested: { old: baseSum.untested.length, new: curSum.untested.length }, cycles: cyclesComparable ? { old: baseGate.length, new: curGate.length } : null, cyclesTypeOnlyClosed: cyclesComparable ? { old: baseSum.cyclesTypeOnly.length, new: curSum.cyclesTypeOnly.length } : null, baselineUnsplit: baseSum.unsplit } })
        } else {
          const kindLines = (b: Map<string, number>, c: Map<string, number>): void => {
            for (const k of [...new Set([...b.keys(), ...c.keys()])].sort()) {
              const o = b.get(k) || 0
              const n = c.get(k) || 0
              if (o !== n) out('  ' + k + ' ' + o + ' -> ' + n) // only kinds whose count changed
            }
          }
          const capped = (ids: string[], cap: number): void => {
            for (const id of ids.slice(0, cap)) out('  ' + id)
            if (ids.length > cap) out('  ... +' + (ids.length - cap) + ' more')
          }
          out('DIFF  base ' + (baseSum.builtAt || 'unknown') + '  ->  current ' + (curSum.builtAt || 'unknown'))
          out('nodes: ' + baseSum.nodesTotal + ' -> ' + curSum.nodesTotal)
          kindLines(baseSum.nodesByKind, curSum.nodesByKind)
          out('edges: ' + baseSum.edgesTotal + ' -> ' + curSum.edgesTotal)
          kindLines(baseSum.edgesByKind, curSum.edgesByKind)
          out('edges by confidence: exact ' + baseSum.byConfidence.exact + ' -> ' + curSum.byConfidence.exact + ', inferred ' + baseSum.byConfidence.inferred + ' -> ' + curSum.byConfidence.inferred)
          out('untested exported functions: ' + baseSum.untested.length + ' -> ' + curSum.untested.length)
          out('NEW (' + newUntested.length + '):')
          capped(newUntested, 20)
          out('FIXED (' + fixedUntested.length + '):')
          capped(fixedUntested, 20)
          if (!cyclesComparable) {
            out('cycles: not comparable (' + (baseSum.cyclesKnown ? 'current' : 'base') + ' graph carries no cycle data) — the cycle ratchet arm is skipped')
          } else if (likeForLike) {
            out('cycles (full-graph, like-for-like): ' + baseGate.length + ' -> ' + curGate.length)
            out('(baseline predates the type-only split — gated full-vs-full; the runtime gate resumes after refreshing the baseline)')
          } else {
            out('cycles (runtime): ' + baseSum.cycles.length + ' -> ' + curSum.cycles.length + '   (type-only-closed: ' + baseSum.cyclesTypeOnly.length + ' -> ' + curSum.cyclesTypeOnly.length + ' — benign, never gates)')
          }
          for (const c of cyclesAdded.slice(0, 10)) out('  + ' + c)
          if (cyclesAdded.length > 10) out('  ... +' + (cyclesAdded.length - 10) + ' more')
          for (const c of cyclesRemoved.slice(0, 10)) out('  - ' + c)
          if (cyclesRemoved.length > 10) out('  ... +' + (cyclesRemoved.length - 10) + ' more')
          out((regressed ? 'RATCHET REGRESSED' : 'RATCHET OK') + ' — untested ' + baseSum.untested.length + ' -> ' + curSum.untested.length + (cyclesComparable ? (likeForLike ? ', cycles (full) ' : ', cycles (runtime) ') + baseGate.length + ' -> ' + curGate.length : ', cycles skipped (no cycle data)'))
          out('(counts are absolute: legitimate repo growth raises them — judge the NEW list, not the total)')
          out('(a rename shows as FIXED + NEW; refresh the baseline after accepting growth)')
        }
        if (rest.includes('--ratchet') && regressed) bail(4) // gate-able: exit 4 only when the ratchet regressed
        break
      }
      default:
        usage()
        if (cmd) {
          sErr += 'unknown command: ' + cmd + '\n'
          bail(1)
        }
    }

    return { stdout: sOut, stderr: sErr, exit: 0 }
  } catch (e) {
    if (e instanceof ExitSignal) return { stdout: sOut, stderr: sErr, exit: e.code }
    throw e
  }
}
