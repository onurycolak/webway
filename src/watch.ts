import * as fs from 'node:fs'
import * as path from 'node:path'
import { spawn } from 'node:child_process'
import { diffManifest, isIgnoredSource, SOURCE_EXTS, type Manifest } from './manifest'
import { resolveRoot } from './root'
import { scriptCommand } from './runner'
import { graphJsonPath } from './paths'

// Optional keep-warm watcher: rebuild the graph in the background a beat after source edits SETTLE, so the
// AI never has to think about `reconcile`. It is deliberately NON-load-bearing — the query-time freshness
// gate is the real correctness floor; this just removes the LAGS window during active editing.
//
// AI-session-safe by construction:
//   - background  : runs as its own process; queries never wait on it.
//   - atomic      : it fires the same build.ts whose writeAtomic (tmp + rename) means a reader never sees a
//                   partial webway.json.
//   - debounced   : rebuilds only after edits pause (QUIET), never per-keystroke.
//   - single-flight: at most one build at a time + at most one trailing rebuild — never a build storm.
//   - gated       : every wake is checked against diffManifest; a no-op / generated-file save rebuilds nothing.
//
// Run:  pnpm exec tsx ../webway/watch.ts      (Ctrl-C to stop)
// Use the watcher OR the git hooks (install-hooks.ts), not both — both fire full rebuilds, so together they
// double-build on every git operation.

const ROOT = resolveRoot(process.argv[2])
const graphPath = graphJsonPath(ROOT)
const buildCmd = scriptCommand('build') // resolved once — dist/build.js under node, else the .ts under our own tsx

// A graph built for another tree is not ours to keep warm — refuse rather than watch the wrong project.
const readGraphRoot = (): string | null => {
  try {
    const r = JSON.parse(fs.readFileSync(graphPath, 'utf8'))?.meta?.root
    return typeof r === 'string' && r ? r : null
  } catch {
    return null
  }
}

const QUIET_MS = 600 // rebuild this long after the LAST edit (>> a multi-event atomic-save burst, << a build)
const MAX_WAIT_MS = 8000 // ...but never wait longer than this from the FIRST pending edit (sustained bursts still flush)

const log = (s: string): void => { process.stderr.write('# webway watch ' + s + '\n') }

if (fs.existsSync(graphPath)) {
  const thatRoot = readGraphRoot()
  if (thatRoot && thatRoot !== ROOT) {
    log('graph at ' + graphPath + ' was built for ' + thatRoot + ' — rebuild here first (webway build), or run watch from that project')
    process.exit(1)
  }
}

const loadManifest = (): Manifest => {
  try {
    return (JSON.parse(fs.readFileSync(graphPath, 'utf8')).meta?.manifest as Manifest) || {}
  } catch {
    return {}
  }
}

let lastManifest = loadManifest()
let timer: ReturnType<typeof setTimeout> | null = null
let firstPendingAt = 0
let building = false
let pending = false

const fire = (): void => {
  if (timer) { clearTimeout(timer); timer = null }
  firstPendingAt = 0

  // single-flight: if a build is already running, just remember that more changes arrived.
  if (building) { pending = true; return }

  const diff = diffManifest(ROOT, lastManifest)
  const total = diff.changed.length + diff.added.length + diff.deleted.length
  if (total === 0) return // no-op save / churn the path-filter let through — the manifest is the arbiter

  building = true
  log('rebuilding (' + diff.changed.length + ' changed, ' + diff.added.length + ' added, ' + diff.deleted.length + ' deleted)...')
  const started = Date.now()

  const child = spawn(buildCmd[0]!, [...buildCmd.slice(1), ROOT], { stdio: 'ignore' })
  child.on('exit', (code) => {
    building = false
    if (code === 0) {
      lastManifest = loadManifest() // diff the next burst against the FRESH graph
      log('rebuilt in ' + ((Date.now() - started) / 1000).toFixed(1) + 's')
    } else {
      log('rebuild FAILED (exit ' + code + ') — graph unchanged; the gate still guards reads')
    }
    if (pending) { pending = false; schedule() } // exactly one trailing rebuild for edits during the build
  })
  child.on('error', (e) => { building = false; log('could not spawn build: ' + e.message) })
}

const schedule = (): void => {
  const now = Date.now()
  if (!firstPendingAt) firstPendingAt = now
  if (timer) clearTimeout(timer)

  const waited = now - firstPendingAt
  if (waited >= MAX_WAIT_MS) { fire(); return } // ceiling: flush even mid-burst
  timer = setTimeout(fire, Math.min(QUIET_MS, MAX_WAIT_MS - waited))
}

const wakesOn = (filename: string | null): boolean => {
  if (!filename) return true // macOS can omit the name on some events — be conservative, let diffManifest decide
  // fs.watch gives a path RELATIVE to ROOT, so a top-level ignored dir arrives as `.next/...` with no leading
  // slash; isIgnoredSource anchors its matches on '/', so prepend one (it also matches the absolute call sites).
  const rel = '/' + filename.split(path.sep).join('/')
  return !isIgnoredSource(rel) && SOURCE_EXTS.some((e) => rel.endsWith(e))
}

if (!fs.existsSync(graphPath)) {
  log('no graph yet — building initial...')
  firstPendingAt = Date.now() - MAX_WAIT_MS // force an immediate first build
  fire()
}

try {
  fs.watch(ROOT, { recursive: true }, (_event, filename) => {
    if (wakesOn(filename)) schedule()
  })
} catch (e) {
  log('fs.watch failed: ' + (e instanceof Error ? e.message : String(e)))
  process.exit(1)
}

log('watching ' + ROOT + ' (quiet ' + QUIET_MS + 'ms, max-wait ' + MAX_WAIT_MS + 'ms). Ctrl-C to stop.')
process.on('SIGINT', () => { log('stopped'); process.exit(0) })
