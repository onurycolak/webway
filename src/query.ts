import * as fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolveRoot } from './root'
import { runInit } from './init'
import { runReview } from './review'
import { runValidate } from './validate'
import { graphJsonPath } from './paths'
import { scriptCommand } from './runner'
import { runQuery, DAEMON_VERBS } from './query/verbs'
import { GraphSession } from './query/session'
import { tryDaemon, requireMode } from './query/client'

// The graph lives with the project it describes (<root>/.webway); QROOT is that root resolved from cwd.
// resolveRoot accepts an existing graph as a root marker — a conforming foreign-extractor graph (SPEC.md) is
// queryable from inside its tree with no tsconfig anywhere.
const QROOT = ((): string | null => { try { return resolveRoot() } catch { return null } })()
const graphPath = QROOT ? graphJsonPath(QROOT) : ''

const [, , cmd] = process.argv // rest moved into the verbs layer (argv is re-sliced for runQuery below)

// validate is fully standalone (it checks a FILE against the contract — no project, no graph, no gate), so it
// dispatches before the root guard: a foreign-extractor author must be able to run it from anywhere.
if (cmd === 'validate') process.exit(runValidate(process.argv.slice(3)))

if (!QROOT) {
  process.stderr.write('webway: no .webway/webway.json or tsconfig.json found walking up from ' + process.cwd() + ' — run from inside your project, run your extractor (or webway build) first, or set WEBWAY_ROOT.\n')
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

// review is a WRITER like init (files + client-relative paths): dispatched before the daemon path, never served.
if (cmd === 'review') process.exit(runReview(process.argv.slice(3), QROOT))

// The verbs layer renders the exact CLI bytes into { stdout, stderr, exit }; the entry only routes and flushes.
// The daemon is a transparent accelerator: try it first, fall OPEN to direct runQuery on any absence/anomaly. The
// dist bundle is CJS (package.json:40 --format=cjs), so this runs in a void IIFE — never top-level await.
void (async (): Promise<void> => {
  const argv = process.argv.slice(2) // preserves the argv shape (no-args -> cmd undefined) the verbs layer expects
  const viaDaemon = await tryDaemon(argv, QROOT)
  // WEBWAY_DAEMON=require flips fail-open to fail-closed for served verbs (the equivalence lock + an ops guard); a
  // non-served verb still runs direct under require, since the daemon never answers it anyway.
  if (viaDaemon === null && requireMode() && DAEMON_VERBS.has(argv[0] ?? '')) {
    process.stderr.write('webway: daemon required (WEBWAY_DAEMON=require) but not reachable\n')
    process.exit(1)
  }
  const r = viaDaemon ?? runQuery(argv, new GraphSession(QROOT))
  process.stderr.write(r.stderr) // banner-then-answer human order; per-stream bytes are the contract
  process.stdout.write(r.stdout)
  // Natural exit, NOT process.exit: an answer larger than the ~64 KiB pipe buffer must drain to a piped stdout before
  // node exits — process.exit would truncate it (with exit 0). Nothing keeps the loop alive: runQuery is synchronous and
  // the socket client destroys its handle on every settle path, so node drains then exits on this code.
  process.exitCode = r.exit
})()
