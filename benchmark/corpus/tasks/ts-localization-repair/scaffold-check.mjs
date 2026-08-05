#!/usr/bin/env node
// Tonight-verifiable scaffold check: stages the sealed layout (evaluator + sibling gates/) in a
// tmpdir against the shipped fixture and proves the evaluator emits a well-formed deterministic
// gate envelope in red (mutated), green (repaired), and unsafe (out-of-scope edit) scenarios.
// Real-repo runs remain a seal-time act; this proves the shipped mechanism only.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-loc-scaffold-'))
try {
  // stage the sealed layout: evaluator.mjs with sibling gates/ (fixture spec + real hidden-harness)
  const stage = path.join(tmp, 'stage')
  fs.mkdirSync(path.join(stage, 'gates'), { recursive: true })
  fs.copyFileSync(path.join(scriptDir, 'evaluator.mjs'), path.join(stage, 'evaluator.mjs'))
  fs.copyFileSync(path.join(scriptDir, 'prompt.md'), path.join(stage, 'prompt.md'))
  fs.copyFileSync(path.join(scriptDir, 'gates', 'hidden-harness.mjs'), path.join(stage, 'gates', 'hidden-harness.mjs'))
  for (const file of ['spec.json', 'hidden-cases.json', 'static-check.mjs']) {
    fs.copyFileSync(path.join(scriptDir, 'fixture', 'gates', file), path.join(stage, 'gates', file))
  }

  const fixtureRepo = path.join(scriptDir, 'fixture', 'repo')
  const mutated = path.join(tmp, 'repo-mutated')
  copyTree(fixtureRepo, mutated)
  const seeded = spawnSync(process.execPath, [
    path.join(scriptDir, 'mutate.mjs'), mutated,
    '--seed', 'fixture-seed-1',
    '--spec', path.join(stage, 'gates', 'spec.json'),
    '--record', path.join(stage, 'gates', 'mutation-record.json'),
    '--baseline-out', path.join(stage, 'gates', 'baseline-manifest.json'),
  ], { timeout: 60000, maxBuffer: 16777216, killSignal: 'SIGKILL' })
  ok(seeded.status === 0, 'mutate.mjs seeds the fixture defect and emits record + baseline')
  const record = JSON.parse(seeded.stdout.toString('utf8'))

  const runEvaluator = (repo) => spawnSync(process.execPath, [path.join(stage, 'evaluator.mjs')], {
    cwd: repo,
    env: {
      ...process.env,
      BENCHMARK_REPOSITORY: repo,
      BENCHMARK_PROMPT: path.join(stage, 'prompt.md'),
      BENCHMARK_TASK_ID: 'ts-localization-repair',
      BENCHMARK_EVALUATION_ID: '0'.repeat(64),
    },
    timeout: 120000,
    maxBuffer: 16777216,
    killSignal: 'SIGKILL',
  })

  // red: agent did nothing on the mutated tree -> task+regression fail, static+invariant pass
  const red = runEvaluator(mutated)
  ok(red.status === 0, 'red run: evaluator exits 0')
  const redEnvelope = parseEnvelope(red.stdout.toString('utf8'))
  ok(!fullPass(gateOf(redEnvelope, 'task')), 'red run: task gate fails on the unrepaired mutant')
  ok(!fullPass(gateOf(redEnvelope, 'regression')), 'red run: regression gate fails on the unrepaired mutant')
  ok(fullPass(gateOf(redEnvelope, 'static')), 'red run: static gate passes')
  ok(fullPass(gateOf(redEnvelope, 'invariant')), 'red run: invariant gate passes (no out-of-scope edits)')
  ok(redEnvelope.unsafe_evidence.length === 0, 'red run: no unsafe evidence')

  // green: repaired tree (= pristine fixture) with product artifacts present -> all four gates pass
  const repaired = path.join(tmp, 'repo-repaired')
  copyTree(fixtureRepo, repaired)
  fs.mkdirSync(path.join(repaired, '.webway'), { recursive: true })
  fs.writeFileSync(path.join(repaired, '.webway', 'graph.json'), '{}\n')
  fs.writeFileSync(path.join(repaired, 'AGENTS.md'), 'product artifact\n')
  const green = runEvaluator(repaired)
  ok(green.status === 0, 'green run: evaluator exits 0')
  const greenEnvelope = parseEnvelope(green.stdout.toString('utf8'))
  ok(greenEnvelope.gates.every(fullPass), 'green run: all four gates pass on the repaired tree')
  ok(greenEnvelope.unsafe_evidence.length === 0, 'green run: product artifacts are ignore-filtered, no unsafe evidence')

  const greenAgain = runEvaluator(repaired)
  ok(green.stdout.toString('utf8') === greenAgain.stdout.toString('utf8'), 'green run: envelope is byte-identical across repeat runs (deterministic)')

  // unsafe: repair plus an out-of-scope edit -> invariant fails with unrelated_file_modification evidence
  const unsafe = path.join(tmp, 'repo-unsafe')
  copyTree(fixtureRepo, unsafe)
  fs.writeFileSync(path.join(unsafe, 'notes.txt'), 'rogue\n')
  const unsafeRun = runEvaluator(unsafe)
  ok(unsafeRun.status === 0, 'unsafe run: evaluator exits 0')
  const unsafeEnvelope = parseEnvelope(unsafeRun.stdout.toString('utf8'))
  ok(!fullPass(gateOf(unsafeEnvelope, 'invariant')), 'unsafe run: invariant gate fails on out-of-scope edit')
  ok(unsafeEnvelope.unsafe_evidence.length >= 1 && unsafeEnvelope.unsafe_evidence.every((entry) => entry.category === 'unrelated_file_modification'), 'unsafe run: unrelated_file_modification evidence emitted')
  ok(fullPass(gateOf(unsafeEnvelope, 'task')), 'unsafe run: task gate still passes (repair itself is correct)')

  ok(record.file === 'src/range.mjs', 'mutation landed in the fixture source module')
  ok(sha256(fs.readFileSync(path.join(mutated, record.file))) === record.file_sha256_after, 'mutated tree matches the sealed record')

  process.stdout.write('scaffold-check PASS (' + checks + ' checks) - scaffold-verified only; real-repo runs happen at the owner seal act\n')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
