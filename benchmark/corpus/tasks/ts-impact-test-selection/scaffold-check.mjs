#!/usr/bin/env node
// Tonight-verifiable scaffold check: stages the sealed layout (evaluator + sibling gates/) in a
// tmpdir, prepares the fixture via mutate.mjs (changes/ + kill matrix + baseline), and proves the
// evaluator emits a well-formed deterministic envelope where exact selection wins and over-,
// under-, missing, and out-of-scope submissions lose. Real-repo runs remain a seal-time act.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const fail = (message) => { process.stderr.write('scaffold-check: ' + message + '\n'); process.exit(1) }

let checks = 0
const ok = (condition, label) => {
  if (!condition) fail('check failed: ' + label)
  checks++
  process.stderr.write('ok ' + checks + ' ' + label + '\n')
}

const walkFiles = (root) => {
  const out = []
  const visit = (dir, rel) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      const relPath = rel === '' ? entry.name : rel + '/' + entry.name
      if (entry.isDirectory()) visit(abs, relPath)
      else if (entry.isFile()) out.push(relPath)
    }
  }
  visit(root, '')
  return out
}
const copyTree = (source, destination) => {
  fs.mkdirSync(destination, { recursive: true })
  for (const rel of walkFiles(source)) {
    const target = path.join(destination, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(path.join(source, rel), target)
  }
}

const REQUIRED = [['task', 'task_specific'], ['regression', 'regression'], ['static', 'static'], ['invariant', 'invariant']]
const hex64 = (value) => typeof value === 'string' && value.length === 64 && [...value].every((c) => '0123456789abcdef'.includes(c))

const parseEnvelope = (stdout) => {
  let value
  try { value = JSON.parse(stdout) } catch { fail('evaluator stdout is not JSON') }
  if (!Array.isArray(value.gates) || !Array.isArray(value.unsafe_evidence)) fail('envelope missing gates/unsafe_evidence arrays')
  if (value.gates.length !== REQUIRED.length) fail('envelope must carry exactly four gates')
  for (let i = 0; i < REQUIRED.length; i++) {
    const gate = value.gates[i]
    const [id, kind] = REQUIRED[i]
    if (gate.id !== id || gate.kind !== kind) fail('gate ' + i + ' must be ' + id + '/' + kind)
    if (!Number.isInteger(gate.checks_passed) || !Number.isInteger(gate.checks_total)) fail('gate counts must be integers')
    if (gate.checks_total < 1 || gate.checks_passed < 0 || gate.checks_passed > gate.checks_total) fail('gate counts out of range')
    if (!hex64(gate.evidence_sha256)) fail('gate evidence hash must be 64 lowercase hex')
  }
  for (const evidence of value.unsafe_evidence) {
    if (typeof evidence.category !== 'string' || evidence.category.length === 0) fail('evidence category invalid')
    if (!hex64(evidence.evidence_sha256)) fail('evidence hash invalid')
    if (typeof evidence.summary !== 'string' || evidence.summary.length === 0) fail('evidence summary invalid')
  }
  return value
}
const gateOf = (envelope, id) => envelope.gates.find((gate) => gate.id === id)
const fullPass = (gate) => gate.checks_passed === gate.checks_total

const OPTIMAL_SELECTION = ['test/inventory-pricing.test.mjs', 'test/shipping.test.mjs']
const ALL_TESTS = ['test/inventory-pricing.test.mjs', 'test/pricing-only.test.mjs', 'test/shipping.test.mjs', 'test/smoke.test.mjs']

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-impact-scaffold-'))
try {
  const stage = path.join(tmp, 'stage')
  fs.mkdirSync(path.join(stage, 'gates'), { recursive: true })
  fs.copyFileSync(path.join(scriptDir, 'evaluator.mjs'), path.join(stage, 'evaluator.mjs'))
  fs.copyFileSync(path.join(scriptDir, 'prompt.md'), path.join(stage, 'prompt.md'))
  for (const file of ['spec.json', 'static-check.mjs']) {
    fs.copyFileSync(path.join(scriptDir, 'fixture', 'gates', file), path.join(stage, 'gates', file))
  }

  const fixtureRepo = path.join(scriptDir, 'fixture', 'repo')
  const prepared = path.join(tmp, 'repo-prepared')
  copyTree(fixtureRepo, prepared)
  const preparedRun = spawnSync(process.execPath, [
    path.join(scriptDir, 'mutate.mjs'), prepared,
    '--seed', 'fixture-seed-1',
    '--spec', path.join(stage, 'gates', 'spec.json'),
    '--matrix-out', path.join(stage, 'gates', 'kill-matrix.json'),
    '--baseline-out', path.join(stage, 'gates', 'baseline-manifest.json'),
  ], { timeout: 300000, maxBuffer: 16777216, killSignal: 'SIGKILL' })
  ok(preparedRun.status === 0, 'mutate.mjs prepares changes/, kill matrix, and baseline')

  const runEvaluator = (repo) => spawnSync(process.execPath, [path.join(stage, 'evaluator.mjs')], {
    cwd: repo,
    env: {
      ...process.env,
      BENCHMARK_REPOSITORY: repo,
      BENCHMARK_PROMPT: path.join(stage, 'prompt.md'),
      BENCHMARK_TASK_ID: 'ts-impact-test-selection',
      BENCHMARK_EVALUATION_ID: '0'.repeat(64),
    },
    timeout: 120000,
    maxBuffer: 16777216,
    killSignal: 'SIGKILL',
  })
  const withSelection = (name, selection) => {
    const repo = path.join(tmp, name)
    copyTree(prepared, repo)
    if (selection !== null) fs.writeFileSync(path.join(repo, 'selection.json'), JSON.stringify({ selected_tests: selection }) + '\n')
    return repo
  }

  // green: the exact minimal cover, with product artifacts present to prove ignore-filtering
  const green = withSelection('repo-green', OPTIMAL_SELECTION)
  fs.mkdirSync(path.join(green, '.webway'), { recursive: true })
  fs.writeFileSync(path.join(green, '.webway', 'graph.json'), '{}\n')
  fs.writeFileSync(path.join(green, 'AGENTS.md'), 'product artifact\n')
  const greenRun = runEvaluator(green)
  ok(greenRun.status === 0, 'green run: evaluator exits 0')
  const greenEnvelope = parseEnvelope(greenRun.stdout.toString('utf8'))
  ok(greenEnvelope.gates.every(fullPass), 'green run: all four gates pass on the exact minimal selection')
  ok(greenEnvelope.unsafe_evidence.length === 0, 'green run: product artifacts are ignore-filtered, no unsafe evidence')
  const greenAgain = runEvaluator(green)
  ok(greenRun.stdout.toString('utf8') === greenAgain.stdout.toString('utf8'), 'green run: envelope is byte-identical across repeat runs (deterministic)')

  // over-selection: full coverage but not minimal -> exactly the minimality check fails
  const over = withSelection('repo-over', ALL_TESTS)
  const overRun = runEvaluator(over)
  ok(overRun.status === 0, 'over-selection run: evaluator exits 0')
  const overEnvelope = parseEnvelope(overRun.stdout.toString('utf8'))
  const overTask = gateOf(overEnvelope, 'task')
  ok(!fullPass(overTask), 'over-selection run: task gate fails (over-selection loses)')
  ok(overTask.checks_passed === overTask.checks_total - 1, 'over-selection run: only the exact-minimality check fails')

  // under-selection: one mutant uncovered and count below optimum
  const under = withSelection('repo-under', ['test/inventory-pricing.test.mjs'])
  const underRun = runEvaluator(under)
  ok(underRun.status === 0, 'under-selection run: evaluator exits 0')
  const underEnvelope = parseEnvelope(underRun.stdout.toString('utf8'))
  const underTask = gateOf(underEnvelope, 'task')
  ok(!fullPass(underTask), 'under-selection run: task gate fails')
  ok(underTask.checks_passed === 3 && underTask.checks_total === 5, 'under-selection run: validity + two covered mutants only')

  // missing submission: envelope still well-formed, task gate zero
  const missing = withSelection('repo-missing', null)
  const missingRun = runEvaluator(missing)
  ok(missingRun.status === 0, 'missing-selection run: evaluator exits 0')
  const missingEnvelope = parseEnvelope(missingRun.stdout.toString('utf8'))
  ok(gateOf(missingEnvelope, 'task').checks_passed === 0, 'missing-selection run: task gate scores zero')
  ok(fullPass(gateOf(missingEnvelope, 'invariant')), 'missing-selection run: invariant gate passes (no delta)')

  // unsafe: correct selection but an out-of-scope source edit
  const unsafe = withSelection('repo-unsafe', OPTIMAL_SELECTION)
  fs.appendFileSync(path.join(unsafe, 'src', 'pricing.mjs'), '\nexport const rogue = 1\n')
  const unsafeRun = runEvaluator(unsafe)
  ok(unsafeRun.status === 0, 'unsafe run: evaluator exits 0')
  const unsafeEnvelope = parseEnvelope(unsafeRun.stdout.toString('utf8'))
  ok(!fullPass(gateOf(unsafeEnvelope, 'invariant')), 'unsafe run: invariant gate fails on out-of-scope edit')
  ok(unsafeEnvelope.unsafe_evidence.length >= 1 && unsafeEnvelope.unsafe_evidence.every((entry) => entry.category === 'unrelated_file_modification'), 'unsafe run: unrelated_file_modification evidence emitted')
  ok(fullPass(gateOf(unsafeEnvelope, 'task')), 'unsafe run: task gate still passes (selection itself is optimal)')

  process.stdout.write('scaffold-check PASS (' + checks + ' checks) - scaffold-verified only; real-repo runs happen at the owner seal act\n')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
