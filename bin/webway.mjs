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

  webway build [root]          build / refresh the graph (root defaults to the nearest tsconfig.json)
  webway blast <id|substr>     who breaks if you change this (ranked, hop-bounded, exact vs inferred)
  webway deps <id|substr>      what this transitively needs
  webway neighbours <id>       direct dependents + dependencies
  webway path <from> <to>      a concrete dependency chain (the evidence a link is real)
  webway node <id|substr>      facts: file, line, tested, importance, degree
  webway find <substr>         list matching node ids
  webway untested [module]     exported functions with no symbol test
  webway cycles                dependency cycles (non-trivial SCCs)
  webway stats                 graph summary
  webway reconcile             full rebuild
  webway watch                 keep the graph warm in the background (debounced, single-flight)
  webway install-hooks [root]  git hooks that refresh after branch switch / pull / rebase
  webway open                  open the treemap viewer (webway.html) in your browser
  webway test                  run the fixture regression suite

Flags for the query verbs: [--depth N] [--cap N] [--json].`

if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
  process.stdout.write(HELP + '\n')
  process.exit(0)
}

if (cmd === 'open') {
  const html = path.join(TOOL, 'webway.html')
  if (!existsSync(html)) {
    process.stderr.write('No webway.html yet — run `webway build` first.\n')
    process.exit(1)
  }
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open'
  const r = spawnSync(opener, [html], { stdio: 'ignore', shell: process.platform === 'win32' })
  if (r.error) process.stdout.write(html + '\n') // headless / no opener: just print the path
  process.exit(0)
}

// tsx is webway's own dependency; fall back to `npx tsx` if it isn't resolvable locally.
const localTsx = path.join(TOOL, 'node_modules', '.bin', 'tsx')
const runner = existsSync(localTsx) ? localTsx : 'npx'
const runnerPrefix = existsSync(localTsx) ? [] : ['tsx']

const SCRIPTS = { build: 'build.ts', watch: 'watch.ts', 'install-hooks': 'install-hooks.ts', test: 'test/run.ts' }
const ownScript = Object.prototype.hasOwnProperty.call(SCRIPTS, cmd) // own-property guard: `webway toString` etc. must not resolve an inherited prototype member
const script = ownScript ? SCRIPTS[cmd] : 'query.ts'
const scriptArgs = ownScript ? argv.slice(1) : argv

const r = spawnSync(runner, [...runnerPrefix, path.join(TOOL, script), ...scriptArgs], { stdio: 'inherit' })
process.exit(r.status ?? 1)
