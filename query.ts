import * as fs from 'node:fs'
import * as path from 'node:path'
import * as core from './graph-core.mjs'
import { execFileSync } from 'node:child_process'
import { checkFreshness, freshnessBanner, type FreshnessReport } from './freshness'
import { resolveRoot } from './root'

const HERE = __dirname
const graphPath = path.join(HERE, 'webway.json')
const buildHint = 'npx tsx ' + path.join(HERE, 'build.ts')

const [, , cmd, ...rest] = process.argv

// The root the existing graph was built against (so reconcile + the gate target the SAME tree, regardless of
// cwd); falls back to resolving it fresh only when there is no graph yet.
const graphRoot = (): string => {
  try {
    const r = JSON.parse(fs.readFileSync(graphPath, 'utf8'))?.meta?.root
    if (typeof r === 'string' && r) return r
  } catch { /* fall through */ }
  return resolveRoot()
}

if (cmd === 'reconcile') {
  const root = graphRoot()
  const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx')

  if (!fs.existsSync(tsxBin)) {
    process.stderr.write('tsx not found at ' + tsxBin + ' - install deps in your project, or run: ' + buildHint + ' ' + root + '\n')
    process.exit(1)
  }

  try {
    execFileSync(tsxBin, [path.join(HERE, 'build.ts'), root], { stdio: 'inherit' })
  } catch {
    process.stderr.write('rebuild failed\n')
    process.exit(1)
  }

  process.exit(0)
}

if (!fs.existsSync(graphPath)) {
  process.stderr.write('webway.json not found - run `' + buildHint + '` first\n')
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
const positionals = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--depth' && rest[i - 1] !== '--cap')

const out = (s: string): void => { process.stdout.write(s + '\n') }
const emit = (obj: unknown): void => out(JSON.stringify(obj))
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
      '  deps <id|substr>         what this needs (ranked, hop-bounded)',
      '  neighbours <id|substr>   direct dependents + dependencies (1 hop, ranked)',
      '  path <fromId> <toId>     concrete dependency chain (the evidence a link is real)',
      '  node <id|substr>         facts: file, line, tested, importance, degree',
      '  find <substr>            list matching node ids',
      '  untested [module]        exported functions with no symbol test (split: none vs file-only-incidental)',
      '  cycles                   dependency cycles (non-trivial SCCs; blast/deps among members is mutual)',
      '  stats                    graph summary',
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
  let fr: FreshnessReport

  try {
    fr = checkFreshness(ix.graph, ROOT, HERE)
  } catch (e) {
    fr = { continuityOk: false, mustRebuild: true, fresh: false, reason: 'freshness check failed: ' + (e instanceof Error ? e.message : String(e)), changed: [], added: [], deleted: [], total: 0 }
  }

  process.stderr.write(freshnessBanner(fr) + '\n')

  if (fr.mustRebuild && cmd !== 'stats') {
    process.stderr.write('Refusing to answer from an incompatible graph - rebuild first.\n')
    process.exit(3)
  }
}

switch (cmd) {
  case 'blast': needId((id) => blastLike(id, false)); break
  case 'deps': needId((id) => blastLike(id, true)); break
  case 'neighbours': case 'neighbors': needId(neighbours); break
  case 'path': {
    const a = resolveOne(positionals[0] ?? ''), b = resolveOne(positionals[1] ?? '')
    if (!a || !b) process.exit(2)
    pathCmd(a, b)
    break
  }
  case 'node': needId(nodeCmd); break
  case 'find': findCmd(positionals.join(' ')); break
  case 'untested': untestedCmd(positionals[0] ?? ''); break
  case 'cycles': cyclesCmd(); break
  case 'stats': emit(ix.graph.meta); break
  default: usage()
}
