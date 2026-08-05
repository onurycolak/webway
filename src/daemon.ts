// src/daemon.ts is deliberately OUTSIDE the continuity fold — daemon code cannot change graph content, so it must
// never join EXTRACTOR_FILES / src/build/ (folding it would cold every cache on a daemon tweak; see continuity.ts:12-14).
//
// A per-project resident graph server: `run` serves the callable verbs layer over a unix socket so faces skip the
// per-call node boot + graph parse; `start/stop/status` are the detached lifecycle around it. The plain CLI stays the
// always-correct floor — an absent/stale/crashed daemon is answered directly (that fail-open lives in the client, W3-3).
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as path from 'node:path'
import { spawn } from 'node:child_process'
import { resolveRoot } from './root'
import { scriptCommand, TOOL_DIR } from './runner'
import { webwayDir, graphJsonPath, daemonSockPath, daemonPidPath, daemonLogPath } from './paths'
import { runQuery, DAEMON_VERBS } from './query/verbs'
import { GraphSession } from './query/session'
import { diffManifest, isIgnoredSource, SOURCE_EXTS, type Manifest } from './manifest'

// The handshake token, read once: the client echoes it, the daemon embeds it, a mismatch is refused on every request.
const version: string = JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'package.json'), 'utf8')).version

const out = (s: string): void => { process.stdout.write(s + '\n') }
const log = (s: string): void => { process.stderr.write('# webway daemon ' + s + '\n') } // on `run` this rides daemon.log; on the `watch` alias it rides stderr
const delay = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms) })
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }

const readPid = (root: string): number | null => {
  try {
    const p = JSON.parse(fs.readFileSync(daemonPidPath(root), 'utf8'))
    return typeof p.pid === 'number' ? p.pid : null
  } catch {
    return null
  }
}

// A graph built for another tree is not ours to serve — refuse rather than serve/keep-warm the wrong project.
const readGraphRoot = (root: string): string | null => {
  try {
    const r = JSON.parse(fs.readFileSync(graphJsonPath(root), 'utf8'))?.meta?.root
    return typeof r === 'string' && r ? r : null
  } catch {
    return null
  }
}

// One-shot: connect, send a stats request, resolve the parsed response line — or null on any failure/timeout.
// Readiness, liveness, and the single-instance check all reduce to this one question: does the socket answer?
const probe = (sock: string, timeoutMs: number): Promise<Record<string, unknown> | null> =>
  new Promise((resolve) => {
    const c = net.connect(sock)
    let buf = ''
    let done = false
    const finish = (v: Record<string, unknown> | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { c.destroy() } catch { /* already torn down */ }
      resolve(v)
    }
    const timer = setTimeout(() => finish(null), timeoutMs)
    c.on('connect', () => { try { c.write(JSON.stringify({ v: 1, version, argv: ['stats'] }) + '\n') } catch { finish(null) } })
    c.on('data', (d) => {
      buf += d.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      try { finish(JSON.parse(buf.slice(0, nl))) } catch { finish(null) }
    })
    c.on('error', () => finish(null)) // ENOENT (no file) / ECONNREFUSED / ENOTSOCK (stale plain file) all mean "no live peer"
    c.on('close', () => finish(null))
  })

const tailLog = (root: string, n: number): string => {
  try {
    const lines = fs.readFileSync(daemonLogPath(root), 'utf8').split('\n').filter((l) => l.length > 0)
    return lines.slice(-n).join('\n')
  } catch {
    return '(no daemon.log)'
  }
}

// The one unix-socket rendezvous rule: refuse loudly where it cannot work rather than degrade silently.
const platformGuard = (sock: string): void => {
  if (process.platform === 'win32') {
    process.stderr.write('webway daemon: unix sockets only — unsupported on Windows (the CLI answers directly)\n')
    process.exit(1)
  }
  if (Buffer.byteLength(sock) > 100) { // sun_path is ~104 bytes; truncation would silently miss the rendezvous — refuse
    log('socket path too long (' + Buffer.byteLength(sock) + ' bytes > 100) — daemon unavailable for this root')
    process.exit(1)
  }
}

const respond = (socket: net.Socket, line: string, session: GraphSession): void => {
  const reply = (obj: Record<string, unknown>): void => { try { socket.end(JSON.stringify(obj) + '\n') } catch { /* client vanished */ } }
  let req: { v?: unknown; version?: unknown; argv?: unknown }
  try {
    req = JSON.parse(line)
  } catch {
    return reply({ v: 1, version, error: 'bad request' })
  }
  if (req.v !== 1) return reply({ v: 1, version, error: 'bad request' })
  if (req.version !== version) return reply({ v: 1, version, error: 'version mismatch: daemon v' + version + ', client v' + String(req.version) })
  const argv = Array.isArray(req.argv) ? req.argv.map((a) => String(a)) : []
  if (!DAEMON_VERBS.has(argv[0] ?? '')) return reply({ v: 1, version, error: 'not a daemon verb: ' + (argv[0] ?? '') })
  // A request bug must never kill the daemon: catch it, name it, keep serving.
  try {
    const r = runQuery(argv, session)
    reply({ v: 1, version, stdout: r.stdout, stderr: r.stderr, exit: r.exit })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log('request error: ' + msg)
    reply({ v: 1, version, error: 'internal: ' + msg })
  }
}

// The keep-warm engine, folded in and ALWAYS ON: rebuild the graph a beat after source edits SETTLE so a query never
// has to think about `reconcile`. Non-load-bearing — the per-request freshness gate is the correctness floor; this just
// shrinks the LAG window during active editing. Debounced (QUIET), single-flight + exactly one trailing rebuild,
// manifest-gated (a no-op / generated-file save rebuilds nothing), atomic (build.ts's tmp+rename means a reader never
// sees a partial webway.json). A resident graph that doesn't keep itself warm is a cache with no invalidation story.
const QUIET_MS = 600 // rebuild this long after the LAST edit (>> a multi-event atomic-save burst, << a build)
const MAX_WAIT_MS = 8000 // ...but never wait longer than this from the FIRST pending edit (sustained bursts still flush)

const startWatcher = (root: string): void => {
  const graphPath = graphJsonPath(root)
  const buildCmd = scriptCommand('build') // resolved once — dist/build.js under node, else the .ts under our own tsx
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
    if (building) { pending = true; return } // single-flight: a build is already running — just remember more changes arrived
    const diff = diffManifest(root, lastManifest)
    const total = diff.changed.length + diff.added.length + diff.deleted.length
    if (total === 0) return // no-op save / churn the path-filter let through — the manifest is the arbiter
    building = true
    log('rebuilding (' + diff.changed.length + ' changed, ' + diff.added.length + ' added, ' + diff.deleted.length + ' deleted)...')
    const started = Date.now()
    const child = spawn(buildCmd[0]!, [...buildCmd.slice(1), root], { stdio: 'ignore' }) // a spawned child: a build crash cannot kill the daemon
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
    // fs.watch gives a path RELATIVE to root; isIgnoredSource anchors matches on '/', so prepend one (also matches abs sites).
    const rel = '/' + filename.split(path.sep).join('/')
    return !isIgnoredSource(rel) && SOURCE_EXTS.some((e) => rel.endsWith(e))
  }

  if (!fs.existsSync(graphPath)) {
    log('no graph yet — building initial...')
    firstPendingAt = Date.now() - MAX_WAIT_MS // force an immediate first build
    fire()
  }

  try {
    fs.watch(root, { recursive: true }, (_event, filename) => {
      if (wakesOn(filename)) schedule()
    })
  } catch (e) {
    log('fs.watch failed: ' + (e instanceof Error ? e.message : String(e)))
    process.exit(1)
  }
  log('watching ' + root + ' (quiet ' + QUIET_MS + 'ms, max-wait ' + MAX_WAIT_MS + 'ms). Ctrl-C to stop.')
}

const run = async (root: string): Promise<void> => {
  const sock = daemonSockPath(root)
  const graphPath = graphJsonPath(root)
  if (fs.existsSync(graphPath)) {
    const thatRoot = readGraphRoot(root)
    if (thatRoot && thatRoot !== root) {
      log('graph at ' + graphPath + ' was built for ' + thatRoot + ' — rebuild here first (webway build), or run from that project')
      process.exit(1)
    }
  } else if (!fs.existsSync(path.join(root, 'tsconfig.json'))) {
    // Neither a graph to serve nor a tsconfig to build one from: refuse at startup instead of letting the
    // keep-warm watcher spawn a doomed `webway build` on a tree the builtin extractor cannot read.
    log('nothing to serve at ' + root + ' — no graph and no tsconfig.json; run your extractor (or webway build) first')
    process.exit(1)
  }
  // A foreign-extractor graph (SPEC.md): queries are served normally (the per-request gate stays the correctness
  // floor), but keep-warm is the PRODUCER's job — `webway build` here would be a doomed TS build on a non-TS tree.
  // Never execute a rebuild command read from graph data: rebuilding stays a human/extractor act.
  const foreignExtractor = ((): string | null => {
    try {
      const ext = (JSON.parse(fs.readFileSync(graphPath, 'utf8')) as { meta?: { extractor?: { name?: unknown; version?: unknown } } }).meta?.extractor
      return ext && typeof ext.name === 'string' && ext.name !== 'webway-ts' ? ext.name + (typeof ext.version === 'string' && ext.version ? '@' + ext.version : '') : null
    } catch { return null }
  })()
  platformGuard(sock)
  fs.mkdirSync(webwayDir(root), { recursive: true })

  // Single instance, probe-first: an answered stats probe means a peer already serves this root — idempotent success.
  const peer = await probe(sock, 250)
  if (peer) {
    out('already running (pid ' + (readPid(root) ?? 'unknown') + ')')
    process.exit(0)
  }
  // No live peer: we are the one writer, so clear any stale sock/pid before claiming the socket (readers never clean).
  try { fs.unlinkSync(sock) } catch { /* absent */ }
  try { fs.unlinkSync(daemonPidPath(root)) } catch { /* absent */ }

  // ONE session for the daemon's life; its per-request stat-pair check picks up rebuilds, so reload is not our concern.
  const session = new GraphSession(root)
  const server = net.createServer((socket) => {
    let buf = ''
    let handled = false
    socket.on('data', (d) => {
      if (handled) return
      buf += d.toString('utf8')
      if (Buffer.byteLength(buf) > 1_048_576) { socket.destroy(); return } // 1 MiB request cap: a runaway line never grows unbounded
      const nl = buf.indexOf('\n')
      if (nl < 0) return // one request per connection: serve the first line, ignore the rest
      handled = true
      respond(socket, buf.slice(0, nl), session)
    })
    socket.on('error', () => { /* client disconnected mid-request — nothing to serve, keep the daemon up */ })
  })
  server.on('error', (e) => {
    log('could not listen on ' + sock + ': ' + (e instanceof Error ? e.message : String(e))) // EADDRINUSE = lost the create race
    process.exit(1)
  })
  server.listen(sock, () => {
    try { fs.chmodSync(sock, 0o600) } catch { /* some filesystems reject chmod on sockets — best-effort owner-only */ }
    try { fs.writeFileSync(daemonPidPath(root), JSON.stringify({ pid: process.pid, version, startedAt: new Date().toISOString() })) } catch { /* non-fatal */ }
    // Requests serialize on the event loop (runQuery is synchronous CPU work over the in-memory index) — fine at CLI rates.
    log('serving ' + root + ' on ' + sock + ' (pid ' + process.pid + ')')
    // Always-on keep-warm, no flag. There is NO session invalidation hook: the session's per-request stat-pair reload is
    // the ONE reload mechanism — it covers watcher rebuilds, git-hook rebuilds, and manual `webway build` identically;
    // writeAtomic's tmp+rename means serving continues from the old graph until the rename lands (build.ts:159).
    if (foreignExtractor) log('keep-warm disabled: graph is extractor-owned (' + foreignExtractor + ') — rebuild with your extractor; queries still served and gated')
    else startWatcher(root)
  })

  const shutdown = (): void => {
    // Unlink pid BEFORE sock: `stop` polls for the socket's disappearance, so the socket is the LAST artifact removed.
    try { server.close() } catch { /* not yet listening */ }
    try { fs.unlinkSync(daemonPidPath(root)) } catch { /* already gone */ }
    try { fs.unlinkSync(sock) } catch { /* already gone */ }
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

const start = async (root: string): Promise<void> => {
  const sock = daemonSockPath(root)
  platformGuard(sock)
  fs.mkdirSync(webwayDir(root), { recursive: true })
  const logFd = fs.openSync(daemonLogPath(root), 'a')
  const cmd = scriptCommand('daemon')
  const child = spawn(cmd[0]!, [...cmd.slice(1), 'run', root], { detached: true, stdio: ['ignore', logFd, logFd] })
  child.unref()
  try { fs.closeSync(logFd) } catch { /* child inherited its own dup */ }
  // Bounded readiness poll (100 attempts, ~150ms cadence => cap ~15s); the EXIT CONDITION is an answered probe, never elapsed time.
  for (let i = 0; i < 100; i++) {
    const resp = await probe(sock, 150)
    if (resp) {
      out('webway daemon running (pid ' + (readPid(root) ?? 'unknown') + ', ' + sock + ')')
      process.exit(0)
    }
    await delay(150)
  }
  process.stderr.write(tailLog(root, 10) + '\n')
  process.exit(1)
}

const stop = async (root: string): Promise<void> => {
  const sock = daemonSockPath(root)
  const pid = readPid(root)
  if (pid === null || !alive(pid)) {
    out('not running')
    process.exit(1)
  }
  try { process.kill(pid, 'SIGTERM') } catch { /* raced with its own exit */ }
  // Poll for the socket to disappear (clean shutdown unlinks it), cap ~5s, then SIGKILL at the deadline.
  for (let i = 0; i < 100; i++) {
    if (!fs.existsSync(sock)) {
      out('stopped (pid ' + pid + ')')
      process.exit(0)
    }
    await delay(50)
  }
  try { process.kill(pid, 'SIGKILL') } catch { /* already dead */ }
  out('stopped (pid ' + pid + ')')
  process.exit(0)
}

const status = async (root: string): Promise<void> => {
  const sock = daemonSockPath(root)
  const resp = await probe(sock, 250)
  if (resp) {
    out('running (pid ' + (readPid(root) ?? 'unknown') + ', v' + String(resp.version) + ', ' + sock + ')')
    process.exit(0)
  }
  const pid = readPid(root)
  if (pid !== null && !alive(pid)) {
    out('not running (stale pidfile, pid ' + pid + ' dead)')
    process.exit(1)
  }
  out('not running')
  process.exit(1)
}

// CJS-bundled later, so the async lifecycle runs in a void IIFE — never top-level await.
void (async (): Promise<void> => {
  const args = process.argv.slice(2)
  const subcmd = args[0]
  const positional = args.slice(1).find((a) => !a.startsWith('--'))
  let root: string
  try {
    root = resolveRoot(positional) // resolveRoot accepts a graph-only root — the daemon serves graphs (SPEC.md)
  } catch (e) {
    process.stderr.write((e instanceof Error ? e.message : String(e)) + '\n')
    process.exit(1)
  }
  switch (subcmd) {
    case 'run': await run(root); break
    case 'start': await start(root); break
    case 'stop': await stop(root); break
    case 'status': await status(root); break
    default:
      process.stderr.write('webway daemon: expected run|start|stop|status, got ' + (subcmd ?? '(none)') + '\n')
      process.exit(1)
  }
})()
