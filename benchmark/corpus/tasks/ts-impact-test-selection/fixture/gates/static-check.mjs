#!/usr/bin/env node
// Fixture stand-in for the sealed tsc static gate: syntax-checks every module under the given directories.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const repo = process.env.BENCHMARK_REPOSITORY
if (!repo || !fs.existsSync(repo)) {
  process.stderr.write('static-check: BENCHMARK_REPOSITORY is not set\n')
  process.exit(2)
}

const collect = (dir) => {
  const out = []
  const visit = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name)
      if (entry.isDirectory()) visit(abs)
      else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(abs)
    }
  }
  if (fs.existsSync(dir)) visit(dir)
  return out
}

let failures = 0
for (const root of process.argv.slice(2)) {
  for (const file of collect(path.join(repo, root))) {
    const result = spawnSync(process.execPath, ['--check', file], { timeout: 30000, maxBuffer: 8388608, killSignal: 'SIGKILL' })
    if (result.status !== 0) {
      failures++
      process.stderr.write('static-check: syntax failure in ' + file + '\n')
    }
  }
}
process.exit(failures === 0 ? 0 : 1)
