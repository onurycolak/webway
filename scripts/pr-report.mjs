// webway GitHub Action: build the PR graph + a base-sha graph in a temp worktree, then post ONE idempotent PR
// comment with the impact, the tests to run, and the untested/cycles ratchet. Pure node builtins + global fetch,
// no regex (split/slice/startsWith/includes/indexOf only). `--render <impact.json> <diff.json> [--ratchet-exit N]`
// short-circuits git+network so the renderer is unit-testable; default mode is driven by GITHUB_EVENT_PATH.
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const MARKER = '<!-- webway-report -->'
const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const actionDir = path.dirname(scriptDir) // scripts/ -> repo root: package.json + bin/ live here

const readJson = (p) => {
  if (!p) return null
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}
const readJsonText = (s) => { try { return JSON.parse(s) } catch { return null } }
const VERSION = (readJson(path.join(actionDir, 'package.json')) || {}).version || '0.0.0'

const short = (sha) => (typeof sha === 'string' ? sha.slice(0, 7) : 'unknown')
const lastLine = (s) => {
  const parts = (s || '').trim().split('\n')
  return parts.length ? parts[parts.length - 1] : ''
}
// impact --since <sha> stamps answer.mode = 'since <sha>'; the render seam recovers the base sha from it.
const baseShaFromImpact = (impact) => {
  const mode = impact && impact.answer && impact.answer.mode
  if (typeof mode === 'string' && mode.startsWith('since ')) return mode.slice('since '.length)
  return 'workdir'
}

// ---- render (the test seam): envelopes in, markdown out; marker is ALWAYS line 1 (idempotent-comment key) ----
const impactLines = (impact) => {
  if (!impact || !impact.answer) return ['Impact: could not be computed' + (impact && impact.note ? ' (' + impact.note + ')' : '')]
  const a = impact.answer
  const seeds = Array.isArray(a.seeds) ? a.seeds : []
  const affected = Array.isArray(a.affected) ? a.affected : []
  const tests = Array.isArray(a.tests) ? a.tests : []
  if (seeds.length === 0) return ['No source files in the graph changed.']
  let depth = 0
  for (const x of affected) if (typeof x.depth === 'number' && x.depth > depth) depth = x.depth // widest hop actually reached
  const lines = [seeds.length + ' changed source files -> ' + affected.length + ' affected within ' + depth + ' hops', '']
  lines.push('Changed source files:', '```')
  for (const s of seeds.slice(0, 10)) lines.push(s)
  if (seeds.length > 10) lines.push('... +' + (seeds.length - 10) + ' more')
  lines.push('```', 'Affected (top by importance):', '```')
  for (const x of affected.slice(0, 15)) lines.push(String(x.importance) + ' d' + x.depth + ' ' + x.id)
  if (affected.length > 15) lines.push('... +' + (affected.length - 15) + ' more')
  lines.push('```', 'Tests to run (' + tests.length + '):', '```')
  for (const t of tests.slice(0, 20)) lines.push('d' + t.depth + ' ' + t.id)
  if (tests.length > 20) lines.push('... +' + (tests.length - 20) + ' more')
  lines.push('```')
  return lines
}

const ratchetLines = (diff, ratchet) => {
  // skipped variant: no base graph (or the ratchet call itself failed) -> a one-line reason, no table
  if (!diff || !diff.answer || (ratchet && typeof ratchet.skipped === 'string')) {
    return ['Ratchet: skipped — ' + ((ratchet && ratchet.skipped) || 'no base graph to diff against')]
  }
  const r = diff.answer.ratchet || {}
  const u = r.untested || { old: 0, new: 0 }
  const c = r.cycles || null // null when the baseline predates the runtime-cycle split: unknown, never zero
  const lines = ['| metric | base | PR |', '|---|---|---|', '| untested exported functions | ' + u.old + ' | ' + u.new + ' |', '| cycles | ' + (c ? c.old : 'unknown') + ' | ' + (c ? c.new : 'unknown') + ' |', ''] // blank line closes the GFM table before the verdict
  // the --ratchet exit code is authoritative when the caller passes it; otherwise fall back to the envelope's verdict
  const regressed = ratchet && typeof ratchet.regressed === 'boolean' ? ratchet.regressed : r.pass === false
  if (!regressed) { lines.push('Ratchet: PASS'); return lines }
  lines.push('Ratchet: REGRESSED — untested exported functions ' + u.old + ' -> ' + u.new + (c ? ', cycles ' + c.old + ' -> ' + c.new : ''))
  const news = Array.isArray(diff.answer.newUntested) ? diff.answer.newUntested : []
  if (news.length) {
    lines.push('New untested exported functions:', '```')
    for (const id of news.slice(0, 10)) lines.push(id)
    if (news.length > 10) lines.push('... +' + (news.length - 10) + ' more')
    lines.push('```')
  }
  return lines
}

const honestyLines = (diff) => {
  if (!diff || !diff.answer || !diff.answer.base || !diff.answer.current) return []
  const be = (diff.answer.base.edges && diff.answer.base.edges.byConfidence) || { exact: 0, inferred: 0 }
  const ce = (diff.answer.current.edges && diff.answer.current.edges.byConfidence) || { exact: 0, inferred: 0 }
  return ['edges: exact ' + be.exact + ' -> ' + ce.exact + ', inferred ' + be.inferred + ' -> ' + ce.inferred + ' (inferred = static call analysis — possible, not certain)']
}

const render = ({ impact, diff, ratchet, meta }) => {
  const lines = [MARKER, '', '## webway — impact of this PR', '', 'base ' + short(meta.baseSha) + ' -> PR head, webway v' + meta.version + ', schema 7', '']
  for (const l of impactLines(impact)) lines.push(l)
  lines.push('')
  for (const l of ratchetLines(diff, ratchet)) lines.push(l)
  const hl = honestyLines(diff)
  if (hl.length) { lines.push(''); for (const l of hl) lines.push(l) }
  lines.push('', '_generated by [webway](https://github.com/onurycolak/webway)_')
  return lines.join('\n')
}

// ---- child processes: capture both streams, mirror stderr into the Action log AND keep it for the report note ----
const run = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' })
  if (r.stderr) process.stderr.write(r.stderr)
  return r
}
const nodeRun = (args, cwd) => run(process.execPath, args, cwd)

// ---- idempotent comment: find our marker across all pages, PATCH it, else POST a new one ----
const post = async (md, prNumber) => {
  const token = process.env.GITHUB_TOKEN
  const repo = process.env.GITHUB_REPOSITORY
  const base = 'https://api.github.com/repos/' + repo + '/issues/' + prNumber + '/comments'
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'User-Agent': 'webway-action' }
  const grace = () => {
    process.stdout.write('comment permission missing (forked PR?) — report printed to the log instead\n')
    process.stdout.write(md + '\n')
  }
  const existing = []
  let page = 1
  while (true) {
    const res = await fetch(base + '?per_page=100&page=' + page, { headers })
    if (res.status === 401 || res.status === 403) { grace(); return }
    if (!res.ok) throw new Error('listing PR comments failed (' + res.status + ')')
    const batch = await res.json()
    if (!Array.isArray(batch) || batch.length === 0) break
    for (const c of batch) existing.push(c)
    if (batch.length < 100) break
    page += 1
  }
  const mine = existing.find((c) => typeof c.body === 'string' && c.body.startsWith(MARKER))
  const res = mine
    ? await fetch(mine.url, { method: 'PATCH', headers, body: JSON.stringify({ body: md }) })
    : await fetch(base, { method: 'POST', headers, body: JSON.stringify({ body: md }) })
  if (res.status === 401 || res.status === 403) { grace(); return }
  if (!res.ok) throw new Error('posting the PR comment failed (' + res.status + ')')
}

const main = async () => {
  const argv = process.argv.slice(2)

  // --- render seam: no git, no network ---
  if (argv[0] === '--render') {
    const impact = readJson(argv[1])
    const diff = readJson(argv[2])
    const rx = argv.indexOf('--ratchet-exit')
    const ratchetExit = rx !== -1 && argv[rx + 1] !== undefined ? Number(argv[rx + 1]) : null
    let ratchet
    if (!diff) ratchet = { skipped: 'base diff unavailable' }
    else if (ratchetExit !== null) ratchet = { regressed: ratchetExit === 4 }
    else ratchet = { regressed: !(diff.answer && diff.answer.ratchet && diff.answer.ratchet.pass) }
    const meta = { baseSha: baseShaFromImpact(impact), version: VERSION }
    process.stdout.write(render({ impact, diff, ratchet, meta }) + '\n')
    return 0
  }

  // --- default mode: driven by the Actions event ---
  const event = readJson(process.env.GITHUB_EVENT_PATH)
  const pr = event && event.pull_request
  const prNumber = pr && pr.number
  const baseSha = pr && pr.base && pr.base.sha
  if (!prNumber || !baseSha) { process.stdout.write('not a pull_request event — nothing to do\n'); return 0 }
  const workspace = process.env.GITHUB_WORKSPACE
  const bin = path.join(actionDir, 'bin', 'webway.mjs')

  // (a) the PR graph — if this fails the whole report is impossible
  if (nodeRun([bin, 'build', workspace]).status !== 0) throw new Error('webway build failed on the PR checkout')

  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'webway-base-'))
  const tmpBase = path.join(tmpParent, 'base') // git worktree add wants a path that does not exist yet
  let ratchetSkipped = null
  let baseGraph = null
  let exitCode = 0
  try {
    // (b) the base checkout — the sha may already be local, so the fetch failure is tolerated
    run('git', ['fetch', '--depth=1', 'origin', baseSha], workspace)
    if (run('git', ['worktree', 'add', tmpBase, baseSha], workspace).status !== 0) ratchetSkipped = 'base checkout failed'

    // (c) mirror-install: install state must match across the two builds or the ratchet lies about untested counts
    if (!ratchetSkipped && fs.existsSync(path.join(workspace, 'node_modules'))) {
      const flags = ['--ignore-scripts', '--no-audit', '--no-fund']
      let ins = run('npm', ['ci', ...flags], tmpBase)
      if (ins.status !== 0) ins = run('npm', ['install', ...flags], tmpBase)
      if (ins.status !== 0) ratchetSkipped = 'base install failed'
    }

    // (d) the base graph
    if (!ratchetSkipped) {
      if (nodeRun([bin, 'build', tmpBase]).status !== 0) ratchetSkipped = 'base build failed'
      else baseGraph = path.join(tmpBase, '.webway', 'webway.json')
    }

    // (e) impact of the PR against the base sha
    const imp = nodeRun([bin, 'impact', '--since', baseSha, '--json'], workspace)
    const impact = imp.status === 0 ? readJsonText(imp.stdout) : { note: lastLine(imp.stderr) || 'impact failed' }

    // (f) diff + the ratchet gate (exit 0 = pass, 4 = regressed, anything else = skipped)
    let diff = null
    let ratchet
    if (ratchetSkipped) {
      ratchet = { skipped: ratchetSkipped }
    } else {
      const dj = nodeRun([bin, 'diff', baseGraph, '--json'], workspace)
      diff = dj.status === 0 ? readJsonText(dj.stdout) : null
      const dr = nodeRun([bin, 'diff', baseGraph, '--ratchet'], workspace)
      if (dr.status === 0) ratchet = { regressed: false }
      else if (dr.status === 4) ratchet = { regressed: true }
      else ratchet = { skipped: lastLine(dr.stderr) || 'ratchet check failed' }
    }

    // (g) render + post the single comment
    const md = render({ impact, diff, ratchet, meta: { baseSha, version: VERSION } })
    await post(md, prNumber)
    if (ratchet.regressed === true && process.env.WEBWAY_FAIL_ON_REGRESSION === 'true') exitCode = 1
  } finally {
    // (h) always retire the base worktree
    try { run('git', ['worktree', 'remove', '--force', tmpBase], workspace) } catch {}
    try { fs.rmSync(tmpParent, { recursive: true, force: true }) } catch {}
  }
  return exitCode
}

main().then((code) => process.exit(code)).catch((e) => { process.stderr.write('webway: ' + (e && e.message ? e.message : String(e)) + '\n'); process.exit(1) })
