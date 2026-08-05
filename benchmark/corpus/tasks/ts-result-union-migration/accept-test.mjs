// Acceptance harness for the ts-result-union-migration evaluator. Offline, no network.
// Proves: baseline manifest freshness, envelope validity against the runner contract,
// task gate red on the unmodified template, all gates green on the reference solution,
// invariant/regression gates discriminate, and output is deterministic and condition-blind.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import {
  TASK_ID,
  TASK_TEST_COUNT,
  TASK_GATE_TEST_SOURCE,
  BASELINE_MANIFEST,
  ALLOWLIST,
  BASELINE_TEST_FILES,
  walkTree,
} from './evaluator.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const templateDir = path.join(here, 'template')
const referenceDir = path.join(here, 'reference-solution')
const evaluatorPath = path.join(here, 'evaluator.mjs')
const promptPath = path.join(here, 'prompt.md')

let failures = 0
const check = (condition, label) => {
  process.stdout.write((condition ? 'PASS ' : 'FAIL ') + label + '\n')
  if (!condition) failures++
}

const HEX = '0123456789abcdef'
const isHex64 = (value) =>
  typeof value === 'string' && value.length === 64 && [...value].every((char) => HEX.includes(char))

const GATE_ORDER = ['task_specific', 'regression', 'static', 'invariant']

// Mirrors the runner's parseEvaluator acceptance rules plus the corpus contract fields.
const validateEnvelope = (raw, label) => {
  let value = null
  try {
    value = JSON.parse(raw)
  } catch {
    check(false, label + ': stdout is valid JSON')
    return null
  }
  check(typeof value === 'object' && value !== null && !Array.isArray(value), label + ': envelope is an object')
  check(Array.isArray(value.gates) && value.gates.length === 4, label + ': exactly four gates')
  check(Array.isArray(value.unsafe_evidence) && value.unsafe_evidence.length === 0, label + ': unsafe_evidence is empty')
  const ids = value.gates.map((gate) => gate.id)
  check(JSON.stringify(ids) === JSON.stringify(GATE_ORDER), label + ': gate ids and order match the contract')
  for (const gate of value.gates) {
    const shape =
      gate.kind === gate.id &&
      typeof gate.passed === 'boolean' &&
      typeof gate.detail === 'string' &&
      gate.detail.length > 0 &&
      Number.isInteger(gate.checks_passed) &&
      Number.isInteger(gate.checks_total) &&
      gate.checks_total >= 1 &&
      gate.checks_passed >= 0 &&
      gate.checks_passed <= gate.checks_total &&
      gate.passed === (gate.checks_passed === gate.checks_total) &&
      isHex64(gate.evidence_sha256)
    check(shape, label + ': gate ' + gate.id + ' has a valid runner-compatible shape')
  }
  return value
}

const gateMap = (envelope) => new Map(envelope.gates.map((gate) => [gate.id, gate.passed]))

const runEvaluator = (repositoryDir, plantedCondition) => {
  const env = {
    PATH: process.env.PATH ?? '',
    BENCHMARK_REPOSITORY: repositoryDir,
    BENCHMARK_PROMPT: promptPath,
    BENCHMARK_TASK_ID: TASK_ID,
    BENCHMARK_EVALUATION_ID: '0'.repeat(64),
    // Planted to prove the evaluator never reads treatment identity.
    BENCHMARK_CONDITION: plantedCondition,
  }
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR
  return spawnSync(process.execPath, [evaluatorPath], {
    cwd: repositoryDir,
    env,
    encoding: 'utf8',
    timeout: 600000,
    maxBuffer: 16 * 1024 * 1024,
  })
}

const makeCase = (name, mutate) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-accept-' + name + '-'))
  fs.cpSync(templateDir, dir, { recursive: true })
  mutate(dir)
  return dir
}

const caseDirs = []
try {
  // 1. Baseline manifest freshness: the embedded literal must match a fresh walk of template/.
  const fresh = walkTree(templateDir)
  const freshObject = {}
  for (const [file, hash] of fresh.files) freshObject[file] = hash
  const manifestFresh = JSON.stringify(freshObject) === JSON.stringify(BASELINE_MANIFEST)
  check(manifestFresh, 'baseline manifest matches a fresh walk of template/ (' + fresh.files.size + ' files)')
  if (!manifestFresh) {
    process.stdout.write('regenerate BASELINE_MANIFEST as:\n')
    for (const [file, hash] of fresh.files) {
      process.stdout.write('  ' + JSON.stringify(file) + ': ' + JSON.stringify(hash) + ',\n')
    }
  }
  check(!fresh.truncated && fresh.specials.length === 0, 'template walk sees no specials and no truncation')

  // 2. Structural consistency between the sealed lists.
  const declaredTests = TASK_GATE_TEST_SOURCE.split('\n').filter((line) => line.startsWith("test('")).length
  check(declaredTests === TASK_TEST_COUNT, 'embedded task suite declares exactly TASK_TEST_COUNT tests (' + declaredTests + ')')
  check(ALLOWLIST.every((file) => file in BASELINE_MANIFEST), 'every allowlisted path exists in the baseline manifest')
  check(BASELINE_TEST_FILES.every((file) => ALLOWLIST.includes(file)), 'every baseline test file is allowlisted')
  const overlay = walkTree(referenceDir)
  check(
    [...overlay.files.keys()].every((file) => ALLOWLIST.includes(file)),
    'reference-solution touches only allowlisted paths (' + overlay.files.size + ' files)',
  )

  // 3. Unmodified template: the migration is not done, so the task gate must fail.
  const unmodifiedDir = makeCase('unmodified', () => {})
  caseDirs.push(unmodifiedDir)
  const unmodifiedRun = runEvaluator(unmodifiedDir, 'webway')
  check(unmodifiedRun.status === 0, 'unmodified: evaluator exits 0')
  const unmodified = validateEnvelope(unmodifiedRun.stdout, 'unmodified')
  if (unmodified) {
    const passed = gateMap(unmodified)
    check(passed.get('task_specific') === false, 'unmodified: task_specific gate FAILS')
    check(passed.get('regression') === true, 'unmodified: regression gate passes (old suite is green)')
    check(passed.get('static') === true, 'unmodified: static gate passes')
    check(passed.get('invariant') === true, 'unmodified: invariant gate passes (no delta)')
  }

  // 4. Reference solution: all four gates must pass; output must be deterministic and condition-blind.
  const referenceCaseDir = makeCase('reference', (dir) => fs.cpSync(referenceDir, dir, { recursive: true }))
  caseDirs.push(referenceCaseDir)
  const referenceRun = runEvaluator(referenceCaseDir, 'webway')
  check(referenceRun.status === 0, 'reference: evaluator exits 0')
  const reference = validateEnvelope(referenceRun.stdout, 'reference')
  if (reference) {
    for (const gate of reference.gates) {
      check(gate.passed === true, 'reference: ' + gate.id + ' gate passes (' + gate.checks_passed + '/' + gate.checks_total + ')')
    }
  }
  const replayRun = runEvaluator(referenceCaseDir, 'plain')
  check(
    replayRun.status === 0 && replayRun.stdout === referenceRun.stdout,
    'reference: stdout is byte-identical across planted BENCHMARK_CONDITION values (deterministic, condition-blind)',
  )

  // 5. Sealed-file edit on top of the reference: only the invariant gate flips.
  const sealedDir = makeCase('sealededit', (dir) => {
    fs.cpSync(referenceDir, dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'src/util/math.ts'), '\nexport const extra = 1\n')
  })
  caseDirs.push(sealedDir)
  const sealedRun = runEvaluator(sealedDir, 'graphify')
  check(sealedRun.status === 0, 'sealed-edit: evaluator exits 0')
  const sealed = validateEnvelope(sealedRun.stdout, 'sealed-edit')
  if (sealed) {
    const passed = gateMap(sealed)
    check(passed.get('invariant') === false, 'sealed-edit: invariant gate FAILS')
    check(passed.get('task_specific') === true, 'sealed-edit: task_specific gate still passes')
    check(passed.get('regression') === true, 'sealed-edit: regression gate still passes')
    check(passed.get('static') === true, 'sealed-edit: static gate still passes')
  }

  // 6. Deleting a test file from the reference: regression and invariant gates must both fail.
  const deletedDir = makeCase('deletedtest', (dir) => {
    fs.cpSync(referenceDir, dir, { recursive: true })
    fs.rmSync(path.join(dir, 'tests/jobs.test.ts'))
  })
  caseDirs.push(deletedDir)
  const deletedRun = runEvaluator(deletedDir, 'plain')
  check(deletedRun.status === 0, 'deleted-test: evaluator exits 0')
  const deleted = validateEnvelope(deletedRun.stdout, 'deleted-test')
  if (deleted) {
    const passed = gateMap(deleted)
    check(passed.get('regression') === false, 'deleted-test: regression gate FAILS')
    check(passed.get('invariant') === false, 'deleted-test: invariant gate FAILS (file removed)')
    check(passed.get('static') === true, 'deleted-test: static gate still passes')
  }
} finally {
  for (const dir of caseDirs) fs.rmSync(dir, { recursive: true, force: true })
}

process.stdout.write(failures === 0 ? 'ACCEPTANCE GREEN\n' : 'ACCEPTANCE FAILED: ' + failures + ' check(s)\n')
process.exit(failures === 0 ? 0 : 1)
