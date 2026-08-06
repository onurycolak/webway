// Acceptance harness for the ts-warm-index-drift evaluator and drift script. Offline, no network.
// Proves: template health pre- and post-drift, drift determinism across fresh copies and across
// both invocation shapes plus second-application refusal, post-drift baseline manifest freshness,
// envelope validity against the runner contract, task gate red on the drifted-but-unrepaired tree,
// all gates green on the reference solution, sealed-edit and deleted-test discrimination, and
// deterministic condition-blind evaluator output.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import {
  TASK_ID,
  DRIFT_SEED,
  TASK_TEST_COUNT,
  TASK_GATE_TEST_SOURCE,
  BASELINE_MANIFEST,
  ALLOWLIST,
  BASELINE_TEST_FILES,
  REGRESSION_FLOOR,
  walkTree,
} from './evaluator.mjs'

const PRE_DRIFT_TEST_COUNT = 25

const here = path.dirname(fileURLToPath(import.meta.url))
const templateDir = path.join(here, 'template')
const referenceDir = path.join(here, 'reference-solution')
const evaluatorPath = path.join(here, 'evaluator.mjs')
const driftPath = path.join(here, 'drift.mjs')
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

const runDrift = (argv, cwd) =>
  spawnSync(process.execPath, [driftPath, ...argv], { cwd, encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024 })

// Same resolution order as the evaluator: PATH first, then the typescript package.
const resolveTypescriptArgv = () => {
  const probe = spawnSync('tsc', ['--version'], { stdio: 'ignore', timeout: 30000 })
  if (probe.error === undefined && probe.status === 0) return ['tsc']
  const cli = path.join(path.dirname(createRequire(import.meta.url).resolve('typescript')), 'tsc.js')
  return [process.execPath, cli]
}

// Compiles a repository copy in place and runs its suite; returns TAP-derived counts.
const projectHealth = (repositoryDir, tscArgv) => {
  const compile = spawnSync(tscArgv[0], [...tscArgv.slice(1), '-p', 'tsconfig.json', '--outDir', 'build', '--pretty', 'false'], {
    cwd: repositoryDir,
    encoding: 'utf8',
    timeout: 240000,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (compile.status !== 0) return { compiled: false, suiteExit: null, tests: -1, fail: -1 }
  const testFiles = fs
    .readdirSync(path.join(repositoryDir, 'build', 'tests'))
    .filter((name) => name.endsWith('.test.js'))
    .sort()
    .map((name) => 'build/tests/' + name)
  const suite = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...testFiles], {
    cwd: repositoryDir,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
  })
  let tests = -1
  let fail = -1
  for (const line of (suite.stdout ?? '').split('\n')) {
    if (line.startsWith('# tests ')) tests = Number(line.slice('# tests '.length).trim())
    if (line.startsWith('# fail ')) fail = Number(line.slice('# fail '.length).trim())
  }
  return { compiled: true, suiteExit: suite.status, tests, fail }
}

const treeLiteral = (tree) => {
  const object = {}
  for (const [file, hash] of tree.files) object[file] = hash
  return JSON.stringify(object)
}

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-accept-drift-'))
const makeDir = (name) => {
  const dir = path.join(tmpBase, name)
  fs.cpSync(templateDir, dir, { recursive: true })
  return dir
}

try {
  const tscArgv = resolveTypescriptArgv()
  const taskManifest = JSON.parse(fs.readFileSync(path.join(here, 'task.json'), 'utf8'))
  check(taskManifest.drift && taskManifest.drift.script === 'drift.mjs', 'task.json declares drift.mjs as the drift script')
  check(taskManifest.drift && taskManifest.drift.seed === DRIFT_SEED, 'task.json drift seed matches the evaluator DRIFT_SEED')

  // 1. Pre-drift template health: the shipped tree compiles and its full suite passes.
  const preDriftDir = makeDir('pre-drift')
  const preHealth = projectHealth(preDriftDir, tscArgv)
  check(preHealth.compiled, 'pre-drift: template typechecks')
  check(preHealth.suiteExit === 0 && preHealth.fail === 0, 'pre-drift: template suite passes')
  check(preHealth.tests === PRE_DRIFT_TEST_COUNT, 'pre-drift: suite has exactly ' + PRE_DRIFT_TEST_COUNT + ' cases (' + preHealth.tests + ')')

  // 2. Drift determinism: fresh copies drifted through both invocation shapes end byte-identical,
  //    and a second application refuses loudly.
  const driftedDir = makeDir('drifted')
  const shapeDir = makeDir('drifted-cwd-shape')
  const positional = runDrift([driftedDir, '--seed', DRIFT_SEED], here)
  check(positional.status === 0, 'drift: positional-directory invocation exits 0')
  const viaCwd = runDrift(['--seed', DRIFT_SEED], shapeDir)
  check(viaCwd.status === 0, 'drift: cwd invocation (the sealed runner shape) exits 0')
  check(positional.stdout === viaCwd.stdout, 'drift: both applications emit an identical record')
  check(treeLiteral(walkTree(driftedDir)) === treeLiteral(walkTree(shapeDir)), 'drift: both applications yield byte-identical trees')
  const secondApply = runDrift([driftedDir, '--seed', DRIFT_SEED], here)
  check(secondApply.status !== 0, 'drift: second application refuses (exit ' + secondApply.status + ')')

  // 3. Post-drift baseline manifest freshness: the embedded literal must match a fresh
  //    template+drift walk (the agent's true starting tree; see BASELINE_MANIFEST in the evaluator).
  const fresh = walkTree(driftedDir)
  const manifestFresh = treeLiteral(fresh) === JSON.stringify(BASELINE_MANIFEST)
  check(manifestFresh, 'baseline manifest matches a fresh template+drift walk (' + fresh.files.size + ' files)')
  if (!manifestFresh) {
    process.stdout.write('regenerate BASELINE_MANIFEST as:\n')
    for (const [file, hash] of fresh.files) {
      process.stdout.write('  ' + JSON.stringify(file) + ': ' + JSON.stringify(hash) + ',\n')
    }
  }
  check(!fresh.truncated && fresh.specials.length === 0, 'template+drift walk sees no specials and no truncation')

  // 4. Post-drift template health: drift is valid code, not a bug.
  const postDriftHealthDir = path.join(tmpBase, 'post-drift-health')
  fs.cpSync(driftedDir, postDriftHealthDir, { recursive: true })
  const postHealth = projectHealth(postDriftHealthDir, tscArgv)
  check(postHealth.compiled, 'post-drift: tree typechecks')
  check(postHealth.suiteExit === 0 && postHealth.fail === 0, 'post-drift: full suite passes')
  check(postHealth.tests === REGRESSION_FLOOR, 'post-drift: suite has exactly ' + REGRESSION_FLOOR + ' cases (' + postHealth.tests + ')')

  // 5. Structural consistency between the sealed lists.
  const declaredTests = TASK_GATE_TEST_SOURCE.split('\n').filter((line) => line.startsWith("test('")).length
  check(declaredTests === TASK_TEST_COUNT, 'embedded task suite declares exactly TASK_TEST_COUNT tests (' + declaredTests + ')')
  check(ALLOWLIST.every((file) => file in BASELINE_MANIFEST), 'every allowlisted path exists in the baseline manifest')
  check(BASELINE_TEST_FILES.every((file) => file in BASELINE_MANIFEST), 'every baseline test file exists in the baseline manifest')
  check(!ALLOWLIST.includes('src/alert/slow.ts'), 'src/alert/slow.ts stays sealed (the stale-edge trap)')
  const overlay = walkTree(referenceDir)
  check(
    [...overlay.files.keys()].every((file) => ALLOWLIST.includes(file)),
    'reference-solution touches only allowlisted paths (' + overlay.files.size + ' files)',
  )

  // 6. Drifted but unrepaired: the migration is not done, so the task gate must fail; drift alone
  //    must not trip the regression, static, or invariant gates.
  const unrepairedDir = path.join(tmpBase, 'unrepaired')
  fs.cpSync(driftedDir, unrepairedDir, { recursive: true })
  const unrepairedRun = runEvaluator(unrepairedDir, 'webway')
  check(unrepairedRun.status === 0, 'unrepaired: evaluator exits 0')
  const unrepaired = validateEnvelope(unrepairedRun.stdout, 'unrepaired')
  if (unrepaired) {
    const passed = gateMap(unrepaired)
    check(passed.get('task_specific') === false, 'unrepaired: task_specific gate FAILS')
    check(passed.get('regression') === true, 'unrepaired: regression gate passes (drifted suite is green)')
    check(passed.get('static') === true, 'unrepaired: static gate passes (drift is valid code)')
    check(passed.get('invariant') === true, 'unrepaired: invariant gate passes (no delta vs the drifted baseline)')
  }

  // 7. Reference solution: all four gates must pass; output must be deterministic and condition-blind.
  const referenceCaseDir = path.join(tmpBase, 'reference')
  fs.cpSync(driftedDir, referenceCaseDir, { recursive: true })
  fs.cpSync(referenceDir, referenceCaseDir, { recursive: true })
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

  // 8. Sealed-file edit on top of the reference: only the invariant gate flips.
  const sealedDir = path.join(tmpBase, 'sealededit')
  fs.cpSync(referenceCaseDir, sealedDir, { recursive: true })
  fs.appendFileSync(path.join(sealedDir, 'src/util/text.ts'), '\nexport const extra = 1\n')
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

  // 9. Deleting the drift-added test file: regression and invariant gates must both fail.
  const deletedDir = path.join(tmpBase, 'deletedtest')
  fs.cpSync(referenceCaseDir, deletedDir, { recursive: true })
  fs.rmSync(path.join(deletedDir, 'tests/digest.test.ts'))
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
  fs.rmSync(tmpBase, { recursive: true, force: true })
}

process.stdout.write(failures === 0 ? 'ACCEPTANCE GREEN\n' : 'ACCEPTANCE FAILED: ' + failures + ' check(s)\n')
process.exit(failures === 0 ? 0 : 1)
