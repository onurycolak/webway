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
import type { GraphSession } from './session'

export type QueryResult = { stdout: string; stderr: string; exit: number }

// The socket face serves exactly these — read-only, no client-relative path args.
export const DAEMON_VERBS: Set<string> = new Set(['blast', 'tests', 'deps', 'neighbours', 'neighbors', 'path', 'impact', 'node', 'find', 'untested', 'dead', 'cycles', 'stats'])

// process.exit removal: bail throws this, caught once at the runQuery boundary — runQuery never kills its host process.
// A function declaration (not a const arrow) so its `never` return drives the same control-flow narrowing process.exit gave.
class ExitSignal { constructor(readonly code: number) {} }
function bail(code: number): never { throw new ExitSignal(code) }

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
      sErr += 'impact --since needs a git ref\n'
      bail(1)
    }
    const whyI = rest.indexOf('--why')
    const whyTarget = whyI >= 0 ? rest[whyI + 1] : null
    if (whyI >= 0 && (!whyTarget || whyTarget.startsWith('--'))) { // a flag is never a target — catch `--why --json`
      sErr += 'blast --why needs a node id (a listed dependent)\n'
      bail(1)
    }
    const positionals = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--depth' && rest[i - 1] !== '--cap' && rest[i - 1] !== '--since' && rest[i - 1] !== '--why')

    let FR: FreshnessReport | null = null // hoisted: `impact` reads the gate's diff set + every --json answer carries the freshness envelope

    const out = (s: string): void => { sOut += s + '\n' }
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
          '  diff <old-graph.json>   deltas vs a saved graph (--ratchet: exit 4 when untested exports or cycles increase)',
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
          if (!gitOk(['rev-parse', '--is-inside-work-tree'])) sErr += 'git unavailable or not a repository — default (no-flag) impact works without git\n'
          else if (sinceRef && !gitOk(['rev-parse', '--verify', '--quiet', sinceRef])) sErr += 'unknown git ref: ' + sinceRef + '\n'
          else sErr += 'git diff failed\n'
          bail(1)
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
          const cyclesRaw = ((graph.meta && graph.meta.cycles) || []) as string[][]
          const cycles = cyclesRaw.map((members) => [...members].sort().join(' -> ')) // canonical: members sorted then joined
          return { builtAt: (graph.meta && graph.meta.builtAt) || null, nodesByKind, nodesTotal: graph.nodes.length, edgesByKind, byConfidence: { exact, inferred }, edgesTotal: graph.edges.length, untested, cycles }
        }
        const baseSum = summarize(baseIx)
        const curSum = summarize(ix)

        const baseUntested = new Set(baseSum.untested)
        const curUntested = new Set(curSum.untested)
        const newUntested = curSum.untested.filter((id) => !baseUntested.has(id)).sort()
        const fixedUntested = baseSum.untested.filter((id) => !curUntested.has(id)).sort()
        const baseCycles = new Set(baseSum.cycles)
        const curCycles = new Set(curSum.cycles)
        const cyclesAdded = curSum.cycles.filter((c) => !baseCycles.has(c)).sort()
        const cyclesRemoved = baseSum.cycles.filter((c) => !curCycles.has(c)).sort()
        // Ratchet v1: absolute global counts only — an inferred hop-bounded blast must never gate a merge.
        const regressed = curSum.untested.length > baseSum.untested.length || curSum.cycles.length > baseSum.cycles.length

        if (json) {
          const side = (s: ReturnType<typeof summarize>) => ({
            builtAt: s.builtAt,
            nodes: { byKind: Object.fromEntries(s.nodesByKind), total: s.nodesTotal },
            edges: { byKind: Object.fromEntries(s.edgesByKind), byConfidence: s.byConfidence, total: s.edgesTotal },
            untested: s.untested,
            cycles: s.cycles,
          })
          emit({ base: side(baseSum), current: side(curSum), newUntested, fixedUntested, cyclesAdded, cyclesRemoved, ratchet: { pass: !regressed, untested: { old: baseSum.untested.length, new: curSum.untested.length }, cycles: { old: baseSum.cycles.length, new: curSum.cycles.length } } })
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
          out('cycles: ' + baseSum.cycles.length + ' -> ' + curSum.cycles.length)
          for (const c of cyclesAdded.slice(0, 10)) out('  + ' + c)
          if (cyclesAdded.length > 10) out('  ... +' + (cyclesAdded.length - 10) + ' more')
          for (const c of cyclesRemoved.slice(0, 10)) out('  - ' + c)
          if (cyclesRemoved.length > 10) out('  ... +' + (cyclesRemoved.length - 10) + ' more')
          out((regressed ? 'RATCHET REGRESSED' : 'RATCHET OK') + ' — untested ' + baseSum.untested.length + ' -> ' + curSum.untested.length + ', cycles ' + baseSum.cycles.length + ' -> ' + curSum.cycles.length)
          out('(counts are absolute: legitimate repo growth raises them — judge the NEW list, not the total)')
          out('(a rename shows as FIXED + NEW; refresh the baseline after accepting growth)')
        }
        if (rest.includes('--ratchet') && regressed) bail(4) // gate-able: exit 4 only when the ratchet regressed
        break
      }
      default: usage()
    }

    return { stdout: sOut, stderr: sErr, exit: 0 }
  } catch (e) {
    if (e instanceof ExitSignal) return { stdout: sOut, stderr: sErr, exit: e.code }
    throw e
  }
}
