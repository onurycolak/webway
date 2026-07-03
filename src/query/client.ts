// src/query/ is deliberately OUTSIDE the continuity fold — query-side code cannot change graph content.
// The CLI's socket client: try a running daemon, fall OPEN to direct execution on any absence or anomaly. The
// plain CLI is the always-correct floor; the daemon is a transparent accelerator whose answer is byte-identical.
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as path from 'node:path'
import { TOOL_DIR } from '../runner'
import { daemonSockPath } from '../paths'
import { DAEMON_VERBS } from './verbs'

type Result = { stdout: string; stderr: string; exit: number }
// Loose shape: JSON.parse yields unknown fields; the version handshake guarantees the concrete shape when error is absent.
type Resp = { v?: unknown; version?: unknown; error?: unknown; stdout?: unknown; stderr?: unknown; exit?: unknown }

// The handshake token, read once: the daemon refuses a mismatched client, and a mismatch prints the skew hint.
const OWN_VERSION: string = JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'package.json'), 'utf8')).version

// Contact-class default hint: we reached a peer but it did not answer cleanly (timeout / garbage / error response).
const UNREACHABLE = 'webway: daemon unreachable — answered directly (webway daemon start)\n'

export const requireMode = (): boolean => process.env.WEBWAY_DAEMON === 'require'

// Returns the daemon's rendered result, or null to signal "answer directly". Absence-class failures resolve null in
// SILENCE (a stale socket must be byte-identical to no daemon); contact-class failures print EXACTLY one stderr hint.
export const tryDaemon = (argv: string[], qroot: string): Promise<Result | null> => {
  if (process.platform === 'win32') return Promise.resolve(null) // the daemon is unix-socket only; the client just skips
  if (!DAEMON_VERBS.has(argv[0] ?? '')) return Promise.resolve(null) // non-served verbs (diff/open/build/...) run direct
  if (process.env.WEBWAY_DAEMON === 'off') return Promise.resolve(null) // explicit opt-out, before any syscall
  const sock = daemonSockPath(qroot)
  if (!fs.existsSync(sock)) return Promise.resolve(null) // the common no-daemon case costs exactly one existsSync

  return new Promise((resolve) => {
    const c = net.connect(sock)
    let buf = ''
    let connected = false
    let done = false
    let watchdog: ReturnType<typeof setTimeout> | null = null
    // Single settle point: the `done` guard makes the stderr write EXACTLY one hint per call, then answer directly.
    const settle = (result: Result | null, hint: string | null): void => {
      if (done) return
      done = true
      clearTimeout(connectTimer)
      if (watchdog) clearTimeout(watchdog)
      if (hint) process.stderr.write(hint)
      try { c.destroy() } catch { /* already torn down */ }
      resolve(result)
    }
    const connectTimer = setTimeout(() => settle(null, null), 250) // no connection in 250ms = absence, silent
    // Connected-then-failed is a contact anomaly (one hint); never-connected is absence (silent). ECONNREFUSED /
    // ENOENT / ENOTSOCK (a stale plain-file socket) all fire here before `connect`, so they stay silent.
    const onDisconnect = (): void => { settle(null, connected ? UNREACHABLE : null) }
    c.on('error', onDisconnect)
    c.on('close', onDisconnect)
    c.on('connect', () => {
      connected = true
      clearTimeout(connectTimer)
      watchdog = setTimeout(() => settle(null, UNREACHABLE), 10_000) // a live peer that never answers = contact anomaly
      try { c.write(JSON.stringify({ v: 1, version: OWN_VERSION, argv }) + '\n') } catch { settle(null, null) }
    })
    c.on('data', (d) => {
      if (done) return
      buf += d.toString('utf8')
      const nl = buf.indexOf('\n') // the daemon terminates its one response with a single '\n'; escaped newlines ride inside the JSON
      if (nl < 0) return
      let parsed: Resp
      try { parsed = JSON.parse(buf.slice(0, nl)) as Resp } catch { return settle(null, UNREACHABLE) } // unparseable line = contact anomaly
      const obj = parsed !== null && typeof parsed === 'object' // a scalar/null/array line is not a response at all
      if (obj && typeof parsed.error === 'string') {
        const hint = parsed.error.includes('version mismatch')
          ? 'webway: daemon is v' + String(parsed.version) + ', CLI is v' + OWN_VERSION + ' — answered directly (webway daemon stop && webway daemon start)\n'
          : UNREACHABLE
        return settle(null, hint)
      }
      // Accept ONLY the concrete shape. A JSON-parseable but wrong-shaped line (e.g. a bare {v,version} handshake) would
      // otherwise transport an undefined stdout and crash the entry with exit 1 — so it is a contact anomaly, same as an
      // unparseable line: one hint, answer directly. No second mechanism; reuse settle's one-hint state machine.
      if (obj && typeof parsed.stdout === 'string' && typeof parsed.stderr === 'string' && typeof parsed.exit === 'number') {
        return settle({ stdout: parsed.stdout, stderr: parsed.stderr, exit: parsed.exit }, null) // bytes + exit code transported UNTOUCHED
      }
      settle(null, UNREACHABLE)
    })
  })
}
