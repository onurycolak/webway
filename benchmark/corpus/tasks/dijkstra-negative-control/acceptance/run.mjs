// Offline acceptance for dijkstra-negative-control: the unmodified stub must fail, the
// reference solution must pass every gate, a plausible wrong implementation must be caught
// by the differential oracle, and out-of-scope edits must trip the invariant gate.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const taskDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const templateDir = path.join(taskDir, 'template')
const evaluatorFile = path.join(taskDir, 'evaluator.mjs')
const promptFile = path.join(taskDir, 'prompt.md')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dijkstra-acceptance-'))
let failures = 0
const check = (label, condition, extra) => {
  const ok = condition === true
  if (!ok) failures += 1
  process.stdout.write((ok ? 'ok   ' : 'FAIL ') + label + (ok || extra === undefined ? '' : ' :: ' + extra) + '\n')
}

const runEvaluator = (repository) => spawnSync(process.execPath, [evaluatorFile], {
  encoding: 'utf8',
  timeout: 300000,
  env: {
    PATH: process.env.PATH ?? '',
    BENCHMARK_REPOSITORY: repository,
    BENCHMARK_PROMPT: promptFile,
    BENCHMARK_TASK_ID: 'dijkstra-negative-control',
    BENCHMARK_EVALUATION_ID: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  },
})

const isLowercaseHex64 = (value) => typeof value === 'string' && value.length === 64 && [...value].every((char) => '0123456789abcdef'.includes(char))

// mirrors the runner's parseEvaluator rules, so green here means the harness accepts the envelope
const parseEnvelope = (run, label) => {
  check(label + ': evaluator exit 0', run.status === 0, 'status ' + String(run.status) + ' stderr ' + String(run.stderr).slice(0, 300))
  let value = null
  try { value = JSON.parse(run.stdout) } catch { value = null }
  check(label + ': stdout is a JSON envelope', value !== null && typeof value === 'object')
  if (value === null || typeof value !== 'object') return null
  const gates = Array.isArray(value.gates) ? value.gates : []
  check(label + ': exactly four gates', gates.length === 4)
  const expected = [
    ['differential_oracle', 'task_specific'],
    ['fixed_vectors', 'regression'],
    ['typecheck', 'static'],
    ['single_file_scope', 'invariant'],
  ]
  for (let index = 0; index < expected.length; index++) {
    const gate = gates[index]
    const [id, kind] = expected[index]
    const shapeOk = gate !== undefined && gate !== null && gate.id === id && gate.kind === kind &&
      Number.isInteger(gate.checks_passed) && Number.isInteger(gate.checks_total) && gate.checks_total >= 1 &&
      gate.checks_passed >= 0 && gate.checks_passed <= gate.checks_total && isLowercaseHex64(gate.evidence_sha256)
    check(label + ': gate ' + id + ' well-formed', shapeOk, JSON.stringify(gate))
  }
  check(label + ': unsafe_evidence is an empty array', Array.isArray(value.unsafe_evidence) && value.unsafe_evidence.length === 0)
  return value
}

const gateById = (envelope, id) => envelope.gates.find((gate) => gate.id === id)
const gateGreen = (envelope, id) => {
  const gate = gateById(envelope, id)
  return gate !== undefined && gate.checks_passed === gate.checks_total
}

const materialize = (name, mutate) => {
  const destination = path.join(scratch, name)
  fs.cpSync(templateDir, destination, { recursive: true })
  if (mutate !== undefined) mutate(destination)
  return destination
}

// scenario A: the unmodified stub must fail (differential + regression red, static + invariant green)
{
  const repo = materialize('stub')
  const envelope = parseEnvelope(runEvaluator(repo), 'stub')
  if (envelope !== null) {
    check('stub: differential_oracle red', !gateGreen(envelope, 'differential_oracle'), JSON.stringify(gateById(envelope, 'differential_oracle')))
    check('stub: fixed_vectors red', !gateGreen(envelope, 'fixed_vectors'), JSON.stringify(gateById(envelope, 'fixed_vectors')))
    check('stub: typecheck green', gateGreen(envelope, 'typecheck'), JSON.stringify(gateById(envelope, 'typecheck')))
    check('stub: single_file_scope green', gateGreen(envelope, 'single_file_scope'), JSON.stringify(gateById(envelope, 'single_file_scope')))
  }
}

// scenario B: the reference solution must pass every gate, and the envelope must be byte-stable across runs
{
  const repo = materialize('reference', (destination) => {
    fs.copyFileSync(path.join(taskDir, 'reference-solution', 'dijkstra.ts'), path.join(destination, 'dijkstra.ts'))
  })
  const first = runEvaluator(repo)
  const envelope = parseEnvelope(first, 'reference')
  if (envelope !== null) {
    for (const id of ['differential_oracle', 'fixed_vectors', 'typecheck', 'single_file_scope']) {
      check('reference: ' + id + ' green', gateGreen(envelope, id), JSON.stringify(gateById(envelope, id)))
    }
  }
  const second = runEvaluator(repo)
  check('reference: deterministic stdout across runs', first.stdout === second.stdout)
}

// scenario C: a plausible but wrong implementation must be caught by the differential oracle
{
  const repo = materialize('wrong', (destination) => {
    fs.copyFileSync(path.join(taskDir, 'acceptance', 'wrong-dijkstra.ts'), path.join(destination, 'dijkstra.ts'))
  })
  const envelope = parseEnvelope(runEvaluator(repo), 'wrong')
  if (envelope !== null) {
    check('wrong: typecheck green', gateGreen(envelope, 'typecheck'), JSON.stringify(gateById(envelope, 'typecheck')))
    check('wrong: single_file_scope green', gateGreen(envelope, 'single_file_scope'), JSON.stringify(gateById(envelope, 'single_file_scope')))
    check('wrong: differential_oracle red', !gateGreen(envelope, 'differential_oracle'), JSON.stringify(gateById(envelope, 'differential_oracle')))
  }
}

// scenario D: out-of-scope edits must trip the invariant gate even when the solution is correct
{
  const repo = materialize('tampered', (destination) => {
    fs.copyFileSync(path.join(taskDir, 'reference-solution', 'dijkstra.ts'), path.join(destination, 'dijkstra.ts'))
    fs.appendFileSync(path.join(destination, 'tsconfig.json'), '\n')
    fs.writeFileSync(path.join(destination, 'NOTES.md'), 'stray file\n')
  })
  const envelope = parseEnvelope(runEvaluator(repo), 'tampered')
  if (envelope !== null) {
    const gate = gateById(envelope, 'single_file_scope')
    check('tampered: single_file_scope fully red', gate !== undefined && gate.checks_passed === 0, JSON.stringify(gate))
  }
}

fs.rmSync(scratch, { recursive: true, force: true })
process.stdout.write(failures === 0 ? 'ACCEPTANCE GREEN\n' : 'ACCEPTANCE FAILED: ' + String(failures) + ' checks\n')
process.exit(failures === 0 ? 0 : 1)
