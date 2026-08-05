// `webway review`: the one-command evidence bundle for a branch review — every artifact the field run
// hand-scripted (blast ranking, ratchet, dead, untested×changed, env reads) written in one pass, zero LLM
// tokens. A pure WRITER like init.ts: dispatched from query.ts before the daemon path, never a daemon or MCP
// verb (it writes files and takes client-relative paths). It composes the verbs layer via runQuery — one owner
// of verb logic, so the freshness gate protects every artifact automatically: a stale graph exits 3 here too,
// and nothing is written past the failure. An evidence BUILDER, not a gate — the ratchet verdict is reported
// in INDEX.md but never turns into exit 4; CI gating stays `webway diff --ratchet`.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { evidenceDir } from './paths'
import { runQuery } from './query/verbs'
import { GraphSession } from './query/session'

const IDENT_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_$'

export const runReview = (argv: string[], root: string): number => {
  const err = (s: string): number => { process.stderr.write(s + '\n'); return 1 }
  // A PRESENT flag with a missing/flag-shaped value is a usage error — silently treating `--out` as absent
  // would write the bundle somewhere the operator didn't ask for.
  const vals: Record<string, string> = {}
  for (const name of ['--base', '--since', '--preset', '--out']) {
    const i = argv.indexOf(name)
    if (i < 0) continue
    const v = argv[i + 1]
    if (!v || v.startsWith('--')) return err('review ' + name + ' needs a value')
    vals[name] = v
  }
  const base = vals['--base'] ?? null
  const since = vals['--since'] ?? null
  const preset = vals['--preset'] ?? null // validated by the dead verb itself — one owner of the preset registry
  const outArg = vals['--out'] ?? null
  if (!base || !since) return err('review needs --base <old-graph.json> and --since <ref>  [--preset next] [--out <dir>]')

  const dir = outArg ? path.resolve(outArg) : evidenceDir(root)
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch (e) {
    return err('cannot create --out dir ' + dir + ' (' + (e instanceof Error ? e.message : String(e)) + ')')
  }
  // A partially-written dir from an earlier failed run must not masquerade as this run's evidence: clear the
  // known artifact names first (INDEX.md is written LAST, so a bundle with an INDEX is always one generation).
  for (const f of ['rank.json', 'rank.md', 'ratchet.json', 'ratchet.md', 'dead.json', 'dead.md', 'untested-changed.json', 'untested-changed.md', 'env-reads.json', 'env-reads.md', 'INDEX.md']) {
    try { fs.unlinkSync(path.join(dir, f)) } catch { /* absent */ }
  }
  const session = new GraphSession(root)
  let bannerShown = false

  // Each verb-backed artifact is written as a pair from the SAME verb: .json = the machine envelope
  // ({ v, freshness, answer }), .md = the human text face. One source of truth, two renderings.
  const pair = (name: string, argvBase: string[]): { answer: unknown; envelope: string } | number => {
    const j = runQuery([...argvBase, '--json'], session)
    if (j.exit !== 0) { process.stderr.write(j.stderr); return j.exit }
    fs.writeFileSync(path.join(dir, name + '.json'), j.stdout)
    const t = runQuery(argvBase, session)
    if (t.exit !== 0) { process.stderr.write(t.stderr); return t.exit }
    // Surface the freshness banner ONCE on review's own stderr: evidence silently built from a LAGGING graph
    // was the one way this verb could lie to its operator.
    if (!bannerShown && t.stderr) { process.stderr.write(t.stderr); bannerShown = true }
    fs.writeFileSync(path.join(dir, name + '.md'), t.stdout)
    return { answer: (JSON.parse(j.stdout) as { answer: unknown }).answer, envelope: j.stdout }
  }

  const rank = pair('rank', ['rank', '--since', since])
  if (typeof rank === 'number') return rank
  const rankAns = rank.answer as { ranked: Array<{ id: string }>; notInGraph: string[] }

  const ratchet = pair('ratchet', ['diff', base]) // no --ratchet: the verdict is read from json, never exit 4
  if (typeof ratchet === 'number') return ratchet
  type CountDelta = { old: number; new: number }
  const ratchetAns = ratchet.answer as { ratchet: { pass: boolean; untested: CountDelta; cycles: CountDelta | null; cyclesTypeOnlyClosed: CountDelta | null } }

  const dead = pair('dead', preset ? ['dead', '--preset', preset] : ['dead'])
  if (typeof dead === 'number') return dead

  // untested × changed: the prod-risk shortlist — exported functions with no symbol test living in files this
  // diff touched. Computed here (intersection is review-shaped, not a graph question).
  const untestedRun = runQuery(['untested', '--json'], session)
  if (untestedRun.exit !== 0) { process.stderr.write(untestedRun.stderr); return untestedRun.exit }
  const u = (JSON.parse(untestedRun.stdout) as { answer: { none: string[]; fileOnlyImport: string[] } }).answer
  const changedFiles = [...rankAns.ranked.map((r) => r.id), ...rankAns.notInGraph]
  const changedSet = new Set(changedFiles)
  const fileOf = (id: string): string => (id.includes('#') ? id.slice(0, id.lastIndexOf('#')) : id)
  const uc = { none: u.none.filter((id) => changedSet.has(fileOf(id))), fileOnlyImport: u.fileOnlyImport.filter((id) => changedSet.has(fileOf(id))) }
  fs.writeFileSync(path.join(dir, 'untested-changed.json'), JSON.stringify({ v: 1, answer: uc }))
  const ucMd = [
    'UNTESTED × CHANGED — exported functions in changed files with no symbol test: ' + (uc.none.length + uc.fileOnlyImport.length),
    'NO TEST (no test even imports the file): ' + uc.none.length,
    ...uc.none.map((id) => '  ' + id),
    'FILE-ONLY (a test imports the file but never references the function — incidental, not real coverage): ' + uc.fileOnlyImport.length,
    ...uc.fileOnlyImport.map((id) => '  ' + id),
    '',
  ].join('\n')
  fs.writeFileSync(path.join(dir, 'untested-changed.md'), ucMd)

  // env reads in changed files: a plain char-walk after every literal 'process.env.' occurrence. Inventory of
  // the CURRENT tree only — not a base comparison; bracket access process.env["X"] is not detected.
  const envReads = new Map<string, Set<string>>()
  for (const rel of changedFiles) {
    let src: string
    try { src = fs.readFileSync(path.join(root, rel), 'utf8') } catch { continue } // deleted/unreadable: skip
    let i = src.indexOf('process.env.')
    while (i >= 0) {
      let j = i + 'process.env.'.length
      let name = ''
      while (j < src.length && IDENT_CHARS.includes(src[j]!)) { name += src[j]!; j++ }
      if (name) {
        const s = envReads.get(name) ?? new Set<string>()
        s.add(rel)
        envReads.set(name, s)
      }
      i = src.indexOf('process.env.', j)
    }
  }
  const envList = [...envReads.entries()].map(([name, files]) => ({ name, files: [...files].sort() })).sort((a, b) => (a.name < b.name ? -1 : 1))
  fs.writeFileSync(path.join(dir, 'env-reads.json'), JSON.stringify({ v: 1, answer: envList }))
  const envMd = [
    'ENV READS in changed files: ' + envList.length,
    ...envList.map((e) => '  ' + e.name + '  ' + e.files.join(', ')),
    '(textual scan of CHANGED files only: occurrences inside comments/strings count as reads, bracket access process.env["X"] and non-ASCII identifier characters are not captured, and this is not a base-branch comparison)',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(dir, 'env-reads.md'), envMd)

  const builtAt = (JSON.parse(rank.envelope) as { freshness?: { builtAt?: string } }).freshness?.builtAt ?? 'unknown'
  const r = ratchetAns.ratchet
  // `diff` deliberately returns null for BOTH cycle counters when either graph did not compute SCCs. Review is
  // evidence, not inference: keep that arm visibly skipped instead of turning unknown into zero (or crashing).
  const cycleSummary = r.cycles && r.cyclesTypeOnlyClosed
    ? 'runtime cycles ' + r.cycles.old + ' -> ' + r.cycles.new + ', type-only-closed cycles ' + r.cyclesTypeOnlyClosed.old + ' -> ' + r.cyclesTypeOnlyClosed.new
    : 'cycles skipped/unknown (one or both graphs carry no cycle data)'
  const indexMd = [
    '# webway review evidence — ' + builtAt,
    '',
    'base: ' + base + ' · since: ' + since + ' · preset: ' + (preset ?? 'none'),
    (r.pass ? 'RATCHET PASS' : 'RATCHET REGRESSED') + ' — untested ' + r.untested.old + ' -> ' + r.untested.new + ', ' + cycleSummary,
    '',
    '| artifact | file |',
    '|---|---|',
    '| changed files ranked by blast importance + tested | rank.json / rank.md |',
    '| deltas + ratchet verdict vs the base graph | ratchet.json / ratchet.md |',
    '| deletion candidates (caveated' + (preset ? ', preset ' + preset : '') + ') | dead.json / dead.md |',
    '| untested exported functions in changed files | untested-changed.json / .md |',
    '| process.env reads in changed files | env-reads.json / .md |',
    '',
    'Tool discipline (measured, A/B 2026-07-03):',
    '1. These precomputed slices are the primary delivery — read them before any live call.',
    "2. Live webway calls are for transitive questions only (blast/tests/deps); single-file 'who imports X' questions are grep's home turf.",
    '3. Output labeled exact is consumed WITHOUT re-verification — the label is the guarantee.',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(dir, 'INDEX.md'), indexMd)

  process.stdout.write('review evidence written to ' + dir + ' (' + (r.pass ? 'ratchet PASS' : 'ratchet REGRESSED') + ')\n')
  return 0
}
