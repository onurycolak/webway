// webway gh-pages demo builder: clone a PUBLIC github repo, build its graph, and stage a self-contained landing page
// (index.html + the offline viewer) for a manual `git push -f origin gh-pages`. Fail-closed leak guard — the target
// must be a verified-public github.com URL, or --force-i-know for a trusted/local source; either way the tree is
// ALWAYS cloned fresh, never built in place, so a private working copy can never leak into the demo. Pure node
// builtins + global fetch, NO regex (new URL + split/slice/startsWith/endsWith only). The script only STAGES and
// PRINTS the publish commands — it never runs git init/commit/push itself.
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const TOOL_DIR = path.dirname(scriptDir) // scripts/ -> repo root: bin/webway.mjs lives here

const HERO_REMINDER = 'before pushing, screenshot the viewer and save it as hero.png in the staging dir (README.md line 10 expects gh-pages/hero.png)'
const HERO_COMMENT = '<!-- hero.png goes here: screenshot the viewer and save it as hero.png beside this file before pushing -->'

// self-contained landing page: inline CSS only, links to the viewer + the repo, an HTML-comment hero slot.
const indexHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>webway — live demo</title>
<style>
  :root { color-scheme: light dark }
  * { box-sizing: border-box }
  body { margin: 0; font: 16px/1.6 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background: #0f1115; color: #e8ebf0 }
  .wrap { max-width: 760px; margin: 0 auto; padding: 72px 24px }
  h1 { font-size: 2.4rem; margin: 0 0 10px; letter-spacing: -0.02em }
  p.pitch { font-size: 1.2rem; color: #aeb6c2; margin: 0 0 28px }
  a.cta { display: inline-block; padding: 12px 22px; background: #3b82f6; color: #fff; text-decoration: none; border-radius: 8px; font-weight: 600 }
  a.cta:hover { background: #2563eb }
  figure { margin: 36px 0 0 }
  figure img { max-width: 100%; border-radius: 10px; border: 1px solid #29303c; display: block }
  p.repo { margin-top: 32px; font-size: 0.95rem; color: #8a93a1 }
  p.repo a { color: #6ea8fe }
</style>
</head>
<body>
${HERO_COMMENT}
<div class="wrap">
  <h1>webway</h1>
  <p class="pitch">honest blast-radius for TypeScript — every answer labeled exact vs inferred</p>
  <p><a class="cta" href="./webway.html">open the viewer</a></p>
  <figure>
    <img src="./hero.png" alt="the webway treemap viewer">
  </figure>
  <p class="repo">source: <a href="https://github.com/onurycolak/webway">github.com/onurycolak/webway</a></p>
</div>
</body>
</html>
`

// fail-closed leak guard: every refusal names the guard and exits 1 (the demo must NEVER be built from private code).
const refuse = (msg) => { process.stderr.write('webway demo: leak guard: ' + msg + '\n'); process.exit(1) }
// abort THROWS (not process.exit) so the clone-cleanup finally runs on every failure path; main().catch prints the same
// 'webway demo: <msg>' line and exits 1, so the user-visible output is unchanged.
const abort = (msg) => { throw new Error(msg) }

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null } }
const basenameLabel = (t) => {
  let b = t
  if (b.endsWith('/')) b = b.slice(0, b.length - 1)
  const segs = b.split('/')
  let last = segs[segs.length - 1] || b
  if (last.endsWith('.git')) last = last.slice(0, last.length - '.git'.length)
  return last || 'repo'
}

const main = async () => {
  const argv = process.argv.slice(2)
  // WHY default hono: hundreds of small modules with genuine layering + an in-repo test suite, so the treemap and the
  // tested/untested lenses show real variation (a single-huge-file repo would render flat and dishonest).
  let target = 'https://github.com/honojs/hono'
  let outArg = null
  let force = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--repo') { target = argv[i + 1]; i++ }
    else if (a === '--out') { outArg = argv[i + 1]; i++ }
    else if (a === '--force-i-know') force = true
  }

  // owner/name parsed once (best-effort) for the visibility check AND the commit label; empty under a local --force path.
  let u = null
  try { u = new URL(target) } catch { u = null }
  let owner = ''
  let name = ''
  if (u) {
    const parts = u.pathname.split('/').filter((s) => s.length > 0)
    owner = parts[0] || ''
    name = parts[1] || ''
    if (name.endsWith('.git')) name = name.slice(0, name.length - '.git'.length)
  }

  // 1) LEAK GUARD (fail-closed): an https github.com URL + a verified-public visibility check; --force-i-know bypasses both.
  if (!force) {
    if (!u) refuse('demo targets must be public github.com URLs (got a non-URL; --force-i-know overrides)')
    if (u.protocol !== 'https:') refuse('demo targets must be https:// github.com URLs (got the ' + u.protocol + ' scheme; --force-i-know overrides)')
    if (u.host !== 'github.com') refuse('demo targets must be on github.com (got host ' + u.host + '; --force-i-know overrides)')
    let verified = false
    try {
      const r = await fetch('https://api.github.com/repos/' + owner + '/' + name, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'webway-demo' } })
      verified = r.ok && (await r.json()).private === false // 404/private/other = unverifiable
    } catch { verified = false } // network failure = unverifiable
    if (!verified) refuse('could not verify the repo is public — refusing (leak guard); --force-i-know overrides')
  }

  // 2) CLONE — ALWAYS fresh, force or not: there is no build-in-place mode (the strongest form of the guard; --force
  // only widens WHAT may be cloned, e.g. a local path, never the clone-fresh flow).
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webway-demo-clone-'))
  try {
    const cl = spawnSync('git', ['clone', '--depth', '1', target, cloneDir], { encoding: 'utf8' })
    if (cl.status !== 0) abort('git clone failed: ' + ((cl.stderr && cl.stderr.trim()) || (cl.error && cl.error.message) || 'unknown error'))

    // 3) INSTALL when the clone declares deps: a demo built without resolution is a silently thinner graph — a dishonest
    // storefront. --ignore-scripts so a cloned repo's postinstall never runs.
    const pkg = readJson(path.join(cloneDir, 'package.json'))
    const declaresDeps = !!pkg && ((pkg.dependencies && Object.keys(pkg.dependencies).length > 0) || (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0))
    if (declaresDeps) {
      const flags = ['--ignore-scripts', '--no-audit', '--no-fund']
      let ins = spawnSync('npm', ['ci', ...flags], { cwd: cloneDir, stdio: 'inherit' })
      if (ins.status !== 0) ins = spawnSync('npm', ['install', ...flags], { cwd: cloneDir, stdio: 'inherit' })
      if (ins.status !== 0) abort('npm ci and npm install both failed in the clone — refusing to ship a thinner demo graph')
    }

    // 4) BUILD via the CLI (prefers dist/, falls back to tsx) so the demo graph is exactly what a user would get.
    const b = spawnSync(process.execPath, [path.join(TOOL_DIR, 'bin', 'webway.mjs'), 'build', cloneDir], { stdio: 'inherit' })
    if (b.status !== 0) abort('webway build failed on the clone')

    // 5) STAGE: the built viewer + a self-contained landing page + the hero placeholder, into --out or a fresh temp dir.
    const staging = outArg || fs.mkdtempSync(path.join(os.tmpdir(), 'webway-demo-stage-'))
    if (outArg) fs.mkdirSync(staging, { recursive: true })
    const builtHtml = path.join(cloneDir, '.webway', 'webway.html')
    if (!fs.existsSync(builtHtml)) abort('expected the built viewer at ' + builtHtml + ' but it is missing')
    fs.copyFileSync(builtHtml, path.join(staging, 'webway.html'))
    fs.writeFileSync(path.join(staging, 'index.html'), indexHtml)
    fs.writeFileSync(path.join(staging, 'HERO-PLACEHOLDER.txt'), 'replace me: screenshot the viewer, save as hero.png in this directory — README.md line 10 expects gh-pages/hero.png\n')

    // 6) PRINT the summary + the exact manual publish block. The script NEVER runs git init/commit/push itself.
    const sha = (spawnSync('git', ['-C', cloneDir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout || '').trim()
    const label = owner && name ? owner + '/' + name : basenameLabel(target)
    const lines = ['']
    lines.push('webway demo staged at: ' + staging)
    lines.push('built from: ' + target + ' @ ' + (sha || 'unknown'))
    lines.push('files:')
    for (const f of fs.readdirSync(staging).sort()) lines.push('  ' + f + '  (' + fs.statSync(path.join(staging, f)).size + ' bytes)')
    lines.push('')
    lines.push('HERO: ' + HERO_REMINDER)
    lines.push('')
    lines.push('to publish (run these yourself — this script never pushes):')
    lines.push('  cd ' + staging)
    lines.push('  git init -b gh-pages')
    lines.push('  git remote add origin git@github.com:onurycolak/webway.git')
    lines.push('  git add -A')
    lines.push("  git commit -m 'demo: " + label + "'")
    lines.push('  git push -f origin gh-pages')
    process.stdout.write(lines.join('\n') + '\n')
  } finally {
    // clones are re-fetchable; the staging dir is the deliverable and is preserved. Best-effort so a cleanup error
    // never masks the real outcome (success or the aborting throw on its way to main().catch).
    try { fs.rmSync(cloneDir, { recursive: true, force: true }) } catch { /* best-effort */ }
  }
}

main().catch((e) => { process.stderr.write('webway demo: ' + (e && e.message ? e.message : String(e)) + '\n'); process.exit(1) })
