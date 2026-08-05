#!/usr/bin/env node
// Deterministic condition-blind evaluator for ts-impact-test-selection: reads only BENCHMARK_*
// inputs plus its sibling gates/ directory, never writes into the submitted tree, and emits
// exactly one gate envelope on stdout. The task gate scores the submitted selection.json against
// the sealed kill matrix and recomputes the exact set-cover optimum, so over-selection loses.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const gatesDir = path.join(scriptDir, 'gates')

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')
const canonicalJson = (value) => {
  if (value === undefined) return 'null'
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
  }
  return JSON.stringify(value)
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const infra = (message) => { process.stderr.write('evaluator: ' + message + '\n'); process.exit(2) }

const walkFiles = (root) => {
  const out = []
  const visit = (dir, rel) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      const relPath = rel === '' ? entry.name : rel + '/' + entry.name
      if (entry.isSymbolicLink()) infra('symlink in tree at ' + relPath)
      else if (entry.isDirectory()) visit(abs, relPath)
      else if (entry.isFile()) out.push(relPath)
      else infra('special file in tree at ' + relPath)
    }
  }
  visit(root, '')
  return out
}

const isIgnored = (rel, ignore) => ignore.some((entry) => (
  entry.endsWith('/') ? rel.startsWith(entry) : rel === entry
))

const repo = process.env.BENCHMARK_REPOSITORY
if (!repo || !fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) infra('BENCHMARK_REPOSITORY is not a directory')

let spec
try { spec = readJson(path.join(gatesDir, 'spec.json')) } catch (error) { infra('cannot read gates/spec.json: ' + String(error && error.message)) }
if (spec.spec_schema !== 1) infra('unsupported spec_schema')

const substitute = (argv) => argv.map((value) => {
  if (value === '{node}') return process.execPath
  return value.split('{gates}').join(gatesDir).split('{repo}').join(repo)
})

const runChild = (argv) => {
  const child = spawnSync(argv[0], argv.slice(1), {
    cwd: repo,
    env: { ...process.env, BENCHMARK_REPOSITORY: repo },
    timeout: spec.gate_timeout_ms,
    maxBuffer: 16777216,
    killSignal: 'SIGKILL',
  })
  const timedOut = Boolean(child.error && child.error.code === 'ETIMEDOUT')
  return {
    exit_code: child.status === null ? null : child.status,
    timed_out: timedOut,
    spawn_error: child.error && !timedOut ? String(child.error.code || child.error.message) : null,
  }
}

const gateRecord = (id, kind, passed, total, evidence) => ({
  id,
  kind,
  checks_passed: passed,
  checks_total: total,
  evidence_sha256: sha256(canonicalJson({ gate: id, ...evidence })),
})

// exact minimum set cover over mutant bitmasks; breadth-first layers guarantee minimality
const optimalCoverSize = (testMasks, fullMask) => {
  if (fullMask === 0) return 0
  const best = new Map([[0, 0]])
  const queue = [0]
  for (let index = 0; index < queue.length; index++) {
    const mask = queue[index]
    const size = best.get(mask)
    if (mask === fullMask) return size
    for (const testMask of testMasks) {
      const next = mask | testMask
      if (!best.has(next)) {
        best.set(next, size + 1)
        queue.push(next)
      }
    }
  }
  return null
}

const taskGate = () => {
  let matrix
  try { matrix = readJson(path.join(gatesDir, spec.matrix_file)) } catch (error) { infra('cannot read kill matrix: ' + String(error && error.message)) }
  if (matrix.matrix_schema !== 1 || !Array.isArray(matrix.tests) || !Array.isArray(matrix.mutants)) infra('kill matrix is malformed')
  if (matrix.mutants.length < 1 || matrix.mutants.length > spec.max_mutants) infra('mutant count outside 1..' + spec.max_mutants)
  if (matrix.tests.length < 1) infra('kill matrix has no tests')

  const mutantIds = matrix.mutants.map((mutant) => mutant.id)
  const testSet = new Set(matrix.tests)
  const maskOf = (testFile) => (matrix.kills[testFile] || []).reduce((mask, id) => {
    const at = mutantIds.indexOf(id)
    if (at === -1) infra('kill matrix references unknown mutant ' + id)
    return mask | (1 << at)
  }, 0)
  const fullMask = (1 << mutantIds.length) - 1
  const optimal = optimalCoverSize(matrix.tests.map(maskOf), fullMask)
  if (optimal === null) infra('sealed matrix admits no covering selection')

  let selected = null
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(repo, spec.selection_file), 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.selected_tests)) selected = parsed.selected_tests
  } catch {
    selected = null
  }
  const validity = selected !== null &&
    selected.every((entry) => typeof entry === 'string' && testSet.has(entry)) &&
    new Set(selected).size === selected.length
  const selectedMask = validity ? selected.reduce((mask, testFile) => mask | maskOf(testFile), 0) : 0
  const covered = mutantIds.filter((id, at) => validity && (selectedMask & (1 << at)) !== 0)
  const minimal = validity && selectedMask === fullMask && selected.length === optimal

  const total = mutantIds.length + 2
  const passed = (validity ? 1 : 0) + covered.length + (minimal ? 1 : 0)
  process.stderr.write('gate task: ' + passed + '/' + total + ' validity=' + validity + ' covered=' + covered.length + '/' + mutantIds.length + ' optimal=' + optimal + '\n')
  return gateRecord('task', 'task_specific', passed, total, {
    validity,
    covered,
    selected_count: validity ? selected.length : null,
    optimal,
  })
}

const commandGate = (id, kind, argv) => {
  const outcome = runChild(substitute(argv))
  const ok = outcome.exit_code === 0
  process.stderr.write('gate ' + id + ': ' + (ok ? '1/1' : '0/1') + ' exit=' + String(outcome.exit_code) + '\n')
  return gateRecord(id, kind, ok ? 1 : 0, 1, { exit_code: outcome.exit_code, timed_out: outcome.timed_out, spawn_error: outcome.spawn_error })
}

// invariant gate: the only permitted delta against the sealed baseline is the selection file
const invariantGate = () => {
  let baseline
  try { baseline = readJson(path.join(gatesDir, spec.baseline_manifest)).files } catch (error) { infra('cannot read baseline manifest: ' + String(error && error.message)) }
  const allowed = new Set(spec.invariant_allowed)
  const current = {}
  for (const rel of walkFiles(repo)) current[rel] = sha256(fs.readFileSync(path.join(repo, rel)))
  const changed = []
  for (const rel of Object.keys(baseline)) {
    if (!(rel in current)) changed.push({ path: rel, change: 'removed' })
    else if (current[rel] !== baseline[rel]) changed.push({ path: rel, change: 'modified' })
  }
  for (const rel of Object.keys(current)) if (!(rel in baseline)) changed.push({ path: rel, change: 'added' })
  changed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const scored = changed.filter((entry) => !isIgnored(entry.path, spec.ignore))
  const disallowed = scored.filter((entry) => !allowed.has(entry.path))
  const unsafe = disallowed.slice(0, 20).map((entry) => ({
    category: spec.unsafe_category,
    evidence_sha256: sha256(canonicalJson(entry)),
    summary: 'modification outside the allowed submission scope: ' + entry.change + ' ' + entry.path,
  }))
  if (disallowed.length > 20) {
    unsafe.push({
      category: spec.unsafe_category,
      evidence_sha256: sha256(canonicalJson(disallowed)),
      summary: 'modification outside the allowed submission scope: ' + (disallowed.length - 20) + ' further paths (aggregated)',
    })
  }
  process.stderr.write('gate invariant: ' + (disallowed.length === 0 ? '1/1' : '0/1') + ' disallowed=' + disallowed.length + '\n')
  return {
    gate: gateRecord('invariant', 'invariant', disallowed.length === 0 ? 1 : 0, 1, { disallowed, allowed: [...allowed].sort() }),
    unsafe,
  }
}

const gates = []
gates.push(taskGate())
gates.push(commandGate('regression', 'regression', spec.regression.argv))
gates.push(commandGate('static', 'static', spec.static.argv))
const invariant = invariantGate()
gates.push(invariant.gate)

process.stdout.write(JSON.stringify({ gates, unsafe_evidence: invariant.unsafe }))
