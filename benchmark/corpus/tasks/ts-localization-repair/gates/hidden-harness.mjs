#!/usr/bin/env node
// Task-gate harness: runs the sealed hidden boundary cases against the SUBMITTED tree; always exits 0 and reports pass counts as its last stdout line so gate failure is expressed in counts, not crashes.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))

const canonicalJson = (value) => {
  if (value === undefined) return 'null'
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
  }
  return JSON.stringify(value)
}

const report = (passed, total) => {
  process.stdout.write('\n' + JSON.stringify({ passed, total }) + '\n')
  process.exit(0)
}

const repo = process.env.BENCHMARK_REPOSITORY
if (!repo || !fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) {
  process.stderr.write('hidden-harness: BENCHMARK_REPOSITORY is not a directory\n')
  process.exit(2)
}

let cases
try {
  cases = JSON.parse(fs.readFileSync(path.join(scriptDir, 'hidden-cases.json'), 'utf8'))
} catch (error) {
  process.stderr.write('hidden-harness: cannot read hidden-cases.json: ' + String(error && error.message) + '\n')
  process.exit(2)
}

const total = Array.isArray(cases.cases) ? cases.cases.length : 0
if (total < 1 || typeof cases.export !== 'string' || cases.export.length === 0) {
  process.stderr.write('hidden-harness: hidden-cases.json must define export and at least one case\n')
  report(0, 1)
}

let moduleFile
if (cases.compile) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-hidden-compile-'))
  const argv = cases.compile.tsc_argv.map((value) => {
    if (value === '{node}') return process.execPath
    return value.split('{repo}').join(repo).split('{out}').join(outDir)
  })
  const compiled = spawnSync(argv[0], argv.slice(1), { cwd: repo, timeout: 240000, maxBuffer: 16777216, killSignal: 'SIGKILL' })
  if (compiled.status !== 0) {
    process.stderr.write('hidden-harness: submitted tree failed to compile for hidden cases\n')
    report(0, total)
  }
  moduleFile = path.join(outDir, cases.compile.compiled_module)
} else {
  moduleFile = path.join(repo, cases.module)
}

let target
try {
  const loaded = await import(pathToFileURL(moduleFile).href)
  target = loaded[cases.export]
} catch (error) {
  process.stderr.write('hidden-harness: cannot import target module: ' + String(error && error.message) + '\n')
  report(0, total)
}
if (typeof target !== 'function') {
  process.stderr.write('hidden-harness: export ' + cases.export + ' is not a function\n')
  report(0, total)
}

let passed = 0
for (const item of cases.cases) {
  try {
    const actual = await target(...item.args)
    if (canonicalJson(actual) === canonicalJson(item.expect)) passed++
  } catch {
    // a throwing boundary case counts as failed
  }
}
report(passed, total)
