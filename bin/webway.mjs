#!/usr/bin/env node
// webway CLI — a thin dispatcher that runs the right .ts entrypoint under tsx. build/watch/install-hooks/test
// map to their own scripts; every other verb (blast/deps/neighbours/path/node/find/untested/cycles/stats/
// reconcile) goes to query.ts. `open` launches the offline viewer.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TOOL = path.resolve(HERE, '..')
const argv = process.argv.slice(2)
const cmd = argv[0]

const HELP = `webway — honest blast-radius for a TypeScript codebase
  if I change X, what else breaks, and is it tested?

  webway build [root] [--cold]  build / refresh the graph incrementally (--cold forces the full rebuild; root defaults to the nearest tsconfig.json)
  webway build-python [root]   build a Tier-0 Python graph (file granularity, imports exact; root defaults to the nearest pyproject.toml/setup.py)
  webway build-go [root]       build a Tier-0 Go graph (file granularity, package-dir imports exact; root defaults to the nearest go.mod)
  webway blast <id|substr>     who breaks if you change this (ranked, hop-bounded, exact vs inferred)
  webway tests <id|substr>     which test files exercise this, transitively (run these before/after changing it)
  webway impact [--staged|--since <ref>]  union blast of the diff (default: everything changed since the graph was built) + tests to run
  webway rank [--staged|--since <ref>]  changed files ranked by blast importance + tested status (the review/partition primitive)
  webway deps <id|substr>      what this transitively needs
  webway neighbours <id>       direct dependents + dependencies
  webway path <from> <to>      a concrete dependency chain (the evidence a link is real)
  webway node <id|substr>      facts: file, line, tested, importance, degree
  webway find <substr>         list matching node ids
  webway untested [module]     exported functions with no symbol test
  webway dead [module] [--preset next]  exported symbols with no known references — deletion candidates (caveated)
  webway cycles                dependency cycles (non-trivial SCCs)
  webway stats                 graph summary
  webway entries [--kind <kind>]  evidence-backed application entrypoints plus explicit extraction coverage
  webway flows                 known trigger-to-effect flows plus gaps/coverage (never infers flow from imports)
  webway context --budget-bytes <n> [--id <exact-id> ...|--staged|--since <ref>]  one byte-capped agent packet: scope, bounded relations, affected tests, flows, explicit omissions
  webway diff <old-graph.json>   deltas vs a saved graph (--ratchet: exit 4 when untested exports or runtime cycles increase)
  webway review --base <old-graph.json> --since <ref> [--preset next] [--out <dir>]  write the full review evidence bundle to .webway/evidence/
  webway validate <graph.json>  check any graph file against the SPEC.md contract (foreign extractors start here)
  webway init                  build + wire this repo (agent fragment into AGENTS.md/CLAUDE.md, .gitignore)
  webway reconcile             full drift-free rebuild (build --cold)
  webway watch                 foreground daemon: keeps the graph warm AND answers socket queries (webway daemon start for background)
  webway daemon start|stop|status|run   resident graph server: answers query verbs with no per-call boot (falls back to direct execution when absent)
  webway mcp                   Model Context Protocol server on stdio (register: claude mcp add webway -- webway mcp)
  webway install-hooks [root]  git hooks that refresh after branch switch / pull / rebase
  webway open                  open the project viewer (from this project's .webway/)
  webway test                  run the fixture regression suite

Flags for the query verbs: [--depth N] [--cap N] [--json]; blast/deps: [--why <id>].`

if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
  process.stdout.write(HELP + '\n')
  process.exit(0)
}

// tsx is webway's own dependency; fall back to `npx tsx` if it isn't resolvable locally.
const localTsx = path.join(TOOL, 'node_modules', '.bin', 'tsx')
const runner = existsSync(localTsx) ? localTsx : 'npx'
const runnerPrefix = existsSync(localTsx) ? [] : ['tsx']

const SCRIPTS = { build: 'src/build.ts', 'build-python': 'src/build-python.ts', 'build-go': 'src/build-go.ts', watch: 'src/daemon.ts', daemon: 'src/daemon.ts', mcp: 'src/mcp.ts', 'install-hooks': 'src/install-hooks.ts', test: 'test/run.ts' }
const ownScript = Object.prototype.hasOwnProperty.call(SCRIPTS, cmd) // own-property guard: `webway toString` etc. must not resolve an inherited prototype member
const script = ownScript ? SCRIPTS[cmd] : 'src/query.ts'
const scriptArgs = ownScript ? argv.slice(1) : argv
// `watch` is now an alias: the daemon's foreground `run` mode (always-on keep-warm + socket service).
const finalArgs = cmd === 'watch' ? ['run', ...scriptArgs] : scriptArgs

// Prefer the prebuilt CJS bundle (published install) so the CLI runs plain node with no per-call transpile.
// dist is flat, so strip both the src/ dir and the .ts ext: 'src/query.ts' -> 'query'. test stays dev-only.
const base = script === 'test/run.ts' ? null : path.basename(script, '.ts')
const distJs = base ? path.join(TOOL, 'dist', base + '.js') : null
if (distJs && existsSync(distJs)) {
  const d = spawnSync(process.execPath, [distJs, ...finalArgs], { stdio: 'inherit' })
  process.exit(d.status ?? 1)
}

const r = spawnSync(runner, [...runnerPrefix, path.join(TOOL, script), ...finalArgs], { stdio: 'inherit' })
process.exit(r.status ?? 1)
