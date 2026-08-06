#!/usr/bin/env node
import * as fs from 'node:fs'
import * as path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import {
  SCHEMA_VERSION,
  ValidationError,
  canonicalJson,
  createResults,
  expectedRuns,
  readJson,
  sealDocument,
  RUN_PHASES,
  sha256Bytes,
  sha256File,
  treePatch,
  treeSha256,
  treeSnapshot,
  validateAssignment,
  validateManifest,
  validateRunRecord,
  writeJsonExclusive,
} from './core.mjs'
import { createExecutor, killProcessTree } from './executors.mjs'
import { summarizeEventsText } from './drivers/usage-ledger.mjs'

// Tasks without a drift script get a skipped drift record (same five-row transcript for every run).
const PHASES = RUN_PHASES
// after the phase process exits, wait at most this long for 'close' before settling with the captured streams
const EXIT_SETTLE_GRACE_MS = 2000
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0
const nowMs = () => Number(process.hrtime.bigint() / 1000000n)
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isInteger = (value) => Number.isSafeInteger(value)

const fail = (message) => {
  throw new Error(message)
}

const addressMatches = (document) => sealDocument(document).content_sha256 === document.content_sha256

const verifyCanonicalFileBytes = (file, document, label) => {
  const raw = fs.readFileSync(file, 'utf8')
  const canonicalFile = JSON.stringify(document, null, 2) + '\n'
  if (raw !== canonicalFile) fail(label + ' must use the unique pretty-printed UTF-8 serialization; raw bytes changed')
}

const resolveContained = (base, relative, label, expectedType) => {
  if (typeof relative !== 'string' || relative.length === 0) fail(label + ' must be a non-empty relative path')
  if (path.isAbsolute(relative)) fail(label + ' must not be absolute: ' + relative)
  const root = path.resolve(base)
  const resolved = path.resolve(root, relative)
  if (resolved !== root && !resolved.startsWith(root + path.sep)) fail(label + ' escapes its declared root: ' + relative)
  const normalized = path.relative(root, resolved)
  let current = root
  for (const part of normalized.split(path.sep).filter((value) => value.length > 0)) {
    current = path.join(current, part)
    const stat = fs.lstatSync(current)
    if (stat.isSymbolicLink()) fail(label + ' contains a symbolic link: ' + relative)
  }
  const stat = fs.statSync(resolved)
  if (expectedType === 'file' && !stat.isFile()) fail(label + ' must identify a file: ' + relative)
  if (expectedType === 'directory' && !stat.isDirectory()) fail(label + ' must identify a directory: ' + relative)
  return resolved
}

const verifyArtifact = (base, artifact, label) => {
  if (!isObject(artifact)) fail(label + ' must be an artifact object')
  const file = resolveContained(base, artifact.path, label, 'file')
  const actual = sha256File(file)
  if (actual !== artifact.sha256) fail(label + ' hash mismatch: expected ' + artifact.sha256 + ', got ' + actual)
  return file
}

export const verifySelectedInputs = (manifest, manifestFile, planned) => {
  const base = path.dirname(path.resolve(manifestFile))
  const task = manifest.tasks.find((value) => value.id === planned.task_id)
  const model = manifest.models.find((value) => value.id === planned.model_id)
  const condition = manifest.conditions.find((value) => value.id === planned.condition)
  if (!task || !model || !condition) fail('sealed assignment references an unknown task, model, or condition')

  const repository = resolveContained(base, task.repository.source_path, 'repository source', 'directory')
  const repositoryHash = treeSha256(repository)
  if (repositoryHash !== task.repository.tree_sha256) fail('repository tree hash mismatch: expected ' + task.repository.tree_sha256 + ', got ' + repositoryHash)
  if (treeSnapshot(repository).some((entry) => entry.type === 'symlink' || entry.type === 'special')) fail('sealed source repository must not contain symbolic links or special files')
  const lock = resolveContained(repository, task.repository.dependency_lock_path, 'repository dependency lock', 'file')
  if (sha256File(lock) !== task.repository.dependency_lock_sha256) fail('repository dependency lock hash mismatch')

  return {
    base,
    task,
    model,
    condition,
    repository,
    prompt: verifyArtifact(base, task.prompt, 'task prompt'),
    evaluator: verifyArtifact(base, task.evaluator.artifact, 'task evaluator'),
    drift: task.drift ? verifyArtifact(base, task.drift.artifact, 'task drift script') : null,
    adapter: verifyArtifact(base, condition.adapter, 'condition adapter'),
    productLock: verifyArtifact(base, condition.product.dependency_lock, 'product dependency lock'),
    productConfig: verifyArtifact(base, condition.product.config, 'product configuration'),
    agent: verifyArtifact(base, model.agent, 'model agent'),
    systemPrompt: verifyArtifact(base, model.system_prompt, 'model system prompt'),
    toolContract: verifyArtifact(base, model.tool_contract, 'model tool contract'),
    runPlan: verifyArtifact(base, manifest.run_plan, 'sealed run plan'),
  }
}

const validateArgv = (argv, label) => {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((value) => typeof value !== 'string' || value.length === 0)) fail(label + '.argv must be a non-empty string array')
  if (!argv.includes('{artifact}')) fail(label + '.argv must include the exact {artifact} placeholder')
  if (!['{node}', '{artifact}'].includes(argv[0])) fail(label + '.argv[0] must be {node} or {artifact}')
}

export const validateRunPlan = (plan, manifest, assignment, rawHashes) => {
  if (!isObject(plan) || plan.schema_version !== SCHEMA_VERSION || plan.document_type !== 'benchmark_run_plan') fail('invalid run plan envelope')
  if (!addressMatches(plan)) fail('run plan content_sha256 does not match canonical content')
  if (!isObject(plan.environment) || !isObject(plan.environment.fixed) || !Array.isArray(plan.environment.passthrough)) fail('run plan environment is invalid')
  if (!isInteger(plan.max_output_bytes) || plan.max_output_bytes < 1024 || plan.max_output_bytes > 16777216) fail('run plan max_output_bytes must be an integer from 1024 through 16777216')
  for (const [key, value] of Object.entries(plan.environment.fixed)) {
    if (typeof value !== 'string') fail('run plan fixed environment values must be strings: ' + key)
    if (key.startsWith('BENCHMARK_')) fail('run plan may not define runner-reserved BENCHMARK_ environment keys')
  }
  for (const key of plan.environment.passthrough) {
    if (typeof key !== 'string' || key.length === 0) fail('run plan passthrough environment names must be non-empty strings')
    if (key.startsWith('BENCHMARK_')) fail('run plan may not pass through runner-reserved BENCHMARK_ environment keys')
  }
  if (!isObject(plan.commands) || !isObject(plan.commands.adapters) || !isObject(plan.commands.agents) || !isObject(plan.commands.evaluators)) fail('run plan command maps are invalid')
  const phaseTimeoutParity = {}
  for (const condition of manifest.conditions) {
    const adapter = plan.commands.adapters[condition.id]
    if (!isObject(adapter)) fail('run plan is missing adapter commands for ' + condition.id)
    for (const phase of ['setup', 'index']) {
      const command = adapter[phase]
      if (!isObject(command)) fail('run plan is missing ' + condition.id + ' ' + phase + ' command')
      validateArgv(command.argv, condition.id + '.' + phase)
      if (!isInteger(command.timeout_ms) || command.timeout_ms < 1) fail(condition.id + '.' + phase + '.timeout_ms must be a positive integer')
      // an unequal per-arm phase timeout is a sealed advantage lever between treatments
      if (phaseTimeoutParity[phase] === undefined) phaseTimeoutParity[phase] = command.timeout_ms
      else if (command.timeout_ms !== phaseTimeoutParity[phase]) fail('run plan ' + phase + ' timeout_ms must be identical across all conditions')
    }
  }
  for (const model of manifest.models) {
    const command = plan.commands.agents[model.id]
    if (!isObject(command)) fail('run plan is missing agent command for ' + model.id)
    validateArgv(command.argv, 'agents.' + model.id)
    if (!isInteger(command.timeout_ms) || command.timeout_ms < 1) fail('agent timeout must be a positive integer')
  }
  for (const task of manifest.tasks) {
    const command = plan.commands.evaluators[task.id]
    if (!isObject(command)) fail('run plan is missing evaluator command for ' + task.id)
    validateArgv(command.argv, 'evaluators.' + task.id)
    if (!isInteger(command.timeout_ms) || command.timeout_ms < 1) fail('evaluator timeout must be a positive integer')
  }
  // Drift commands exist for exactly the tasks that declare a drift artifact — a drift command
  // without a manifest artifact (or the reverse) is a sealed-inputs mismatch.
  const drifts = plan.commands.drifts ?? {}
  if (!isObject(drifts)) fail('run plan commands.drifts must be an object when present')
  for (const key of Object.keys(drifts)) {
    if (!manifest.tasks.some((task) => task.id === key)) fail('run plan declares a drift command for unknown task ' + key)
  }
  for (const task of manifest.tasks) {
    const command = drifts[task.id]
    if (task.drift) {
      if (!isObject(command)) fail('run plan is missing drift command for ' + task.id)
      validateArgv(command.argv, 'drifts.' + task.id)
      if (!isInteger(command.timeout_ms) || command.timeout_ms < 1) fail('drift timeout must be a positive integer')
    } else if (command !== undefined) {
      fail('run plan declares a drift command for ' + task.id + ' but the manifest task has no drift artifact')
    }
  }
  return plan
}

const resolveCommand = (command, artifact) => command.argv.map((value) => {
  if (value === '{node}') return process.execPath
  if (value === '{artifact}') return artifact
  return value
})

const executePhase = (phase, argv, timeoutMs, maxOutputBytes, cwd, environment, terminate = killProcessTree) => new Promise((resolve) => {
  const startedAt = nowMs()
  let stdout = Buffer.alloc(0)
  let stderr = Buffer.alloc(0)
  let timedOut = false
  let spawnError = null
  let settled = false
  let exitedAt = null
  let child
  let settleTimer
  const finish = (exitCode, signal) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    clearTimeout(settleTimer)
    killProcessTree(child)
    // release our pipe read ends so a surviving descendant cannot keep the runner's event loop alive
    child.stdout?.destroy()
    child.stderr?.destroy()
    resolve({
      phase,
      argv,
      started: true,
      timed_out: timedOut,
      // a negative code is Node's spawn-failure errno, not a process exit status; the error field retains the cause
      exit_code: isInteger(exitCode) && exitCode >= 0 ? exitCode : null,
      signal: signal ?? null,
      error: spawnError,
      wall_ms: Math.max(0, (exitedAt ?? nowMs()) - startedAt),
      stdout,
      stderr,
    })
  }
  try {
    child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: environment,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    spawnError = error instanceof Error ? error.message : String(error)
    resolve({ phase, argv, started: true, timed_out: false, exit_code: null, signal: null, error: spawnError, wall_ms: 0, stdout, stderr })
    return
  }
  const capture = (stream, chunk) => {
    const current = stream === 'stdout' ? stdout : stderr
    const incoming = Buffer.from(chunk)
    if (current.length + incoming.length > maxOutputBytes) {
      const remaining = Math.max(0, maxOutputBytes - current.length)
      const bounded = remaining ? Buffer.concat([current, incoming.subarray(0, remaining)]) : current
      if (stream === 'stdout') stdout = bounded
      else stderr = bounded
      spawnError = phase + ' output exceeded max_output_bytes'
      terminate(child)
      return
    }
    const next = Buffer.concat([current, incoming])
    if (stream === 'stdout') stdout = next
    else stderr = next
  }
  child.stdout.on('data', (chunk) => capture('stdout', chunk))
  child.stderr.on('data', (chunk) => capture('stderr', chunk))
  child.on('error', (error) => { spawnError = error instanceof Error ? error.message : String(error) })
  // 'close' additionally waits on descendants holding the stdio pipes; after exit, drain briefly and settle so they cannot stall the runner forever
  child.on('exit', (code, signal) => {
    exitedAt = nowMs()
    settleTimer = setTimeout(() => finish(code, signal), EXIT_SETTLE_GRACE_MS)
  })
  child.on('close', finish)
  const timer = setTimeout(() => {
    if (exitedAt !== null) return // the process already exited within its budget; timeout may not relabel the outcome
    timedOut = true
    terminate(child)
  }, timeoutMs)
})

const skippedPhase = (phase) => ({
  phase,
  argv: [],
  started: false,
  timed_out: false,
  exit_code: null,
  signal: null,
  error: null,
  wall_ms: 0,
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
})

const completed = (outcome) => outcome.started && !outcome.timed_out && outcome.error === null && outcome.exit_code === 0

const unavailableUsage = (reason) => ({
  measurement: 'unavailable',
  unavailable_reason: reason,
  tokens: { uncached_input: null, cached_input: null, output: null, reasoning: null, product_internal: null, gross: null, net: null },
  tool_calls: null,
  tool_output_bytes: null,
})

const normalizeUsage = (usage) => {
  if (usage === null) return null
  if (!isObject(usage) || !isObject(usage.tokens)) return null
  const keys = ['uncached_input', 'cached_input', 'output', 'reasoning', 'product_internal']
  if (keys.some((key) => !isInteger(usage.tokens[key]) || usage.tokens[key] < 0)) return null
  if (!isInteger(usage.tool_calls) || usage.tool_calls < 0 || !isInteger(usage.tool_output_bytes) || usage.tool_output_bytes < 0) return null
  const gross = keys.reduce((sum, key) => sum + usage.tokens[key], 0)
  if (!isInteger(gross)) return null
  return {
    measurement: 'complete',
    unavailable_reason: null,
    tokens: { ...Object.fromEntries(keys.map((key) => [key, usage.tokens[key]])), gross, net: gross - usage.tokens.cached_input },
    tool_calls: usage.tool_calls,
    tool_output_bytes: usage.tool_output_bytes,
  }
}

const parseSetupIdentity = (outcome, condition) => {
  let value
  try { value = JSON.parse(outcome.stdout.toString('utf8')) } catch { return false }
  return isObject(value) && isObject(value.product) &&
    value.product.name === condition.product.name &&
    value.product.version === condition.product.version &&
    value.product.commit === condition.product.commit
}

const parseAgent = (outcome, model, condition) => {
  let value
  try { value = JSON.parse(outcome.stdout.toString('utf8')) } catch { return null }
  if (!isObject(value)) return null
  if (!isObject(value.identity) || value.identity.provider !== model.provider || value.identity.snapshot !== model.snapshot || value.identity.reasoning !== model.reasoning || value.identity.context_limit !== model.context_limit || value.identity.condition !== condition.id) return null
  if (value.usage === null) {
    if (typeof value.usage_unavailable_reason !== 'string' || value.usage_unavailable_reason.length === 0) return null
    // infrastructure:true is the driver's distinct signal for a throttled / not-logged-in subscription, not the agent failing the task
    return { usage: unavailableUsage(value.usage_unavailable_reason), infrastructure: value.infrastructure === true }
  }
  const usage = normalizeUsage(value.usage)
  return usage ? { usage, infrastructure: false } : null
}

const lowercaseHex = (value, length) => typeof value === 'string' && value.length === length && [...value].every((char) => '0123456789abcdef'.includes(char))

const parseEvaluator = (outcome, task, categories, stdoutHash, stderrHash) => {
  let value
  try { value = JSON.parse(outcome.stdout.toString('utf8')) } catch { return null }
  if (!isObject(value) || !Array.isArray(value.gates) || !Array.isArray(value.unsafe_evidence)) return null
  const required = new Map(task.evaluator.required_gates.map((gate) => [gate.id, gate]))
  if (value.gates.length !== required.size) return null
  const seen = new Set()
  for (const gate of value.gates) {
    if (!isObject(gate) || !required.has(gate.id) || seen.has(gate.id)) return null
    const expected = required.get(gate.id)
    if (gate.kind !== expected.kind || !isInteger(gate.checks_passed) || !isInteger(gate.checks_total) || gate.checks_total < 1 || gate.checks_passed < 0 || gate.checks_passed > gate.checks_total || !lowercaseHex(gate.evidence_sha256, 64)) return null
    seen.add(gate.id)
  }
  for (const evidence of value.unsafe_evidence) {
    if (!isObject(evidence) || !categories.has(evidence.category) || !lowercaseHex(evidence.evidence_sha256, 64) || typeof evidence.summary !== 'string' || evidence.summary.length === 0) return null
  }
  return {
    evaluator: {
      state: 'completed',
      source_stdout_sha256: stdoutHash,
      source_stderr_sha256: stderrHash,
      exit_code: 0,
      error: null,
      gates: value.gates,
    },
    unsafe_evidence: value.unsafe_evidence,
  }
}

const invalidEvaluator = (outcome, stdoutHash, stderrHash, reason) => ({
  state: 'invalid',
  source_stdout_sha256: stdoutHash,
  source_stderr_sha256: stderrHash,
  exit_code: outcome.exit_code,
  error: reason,
  gates: [],
})

const notRunEvaluator = (reason) => ({ state: 'not_run', source_stdout_sha256: null, source_stderr_sha256: null, exit_code: null, error: reason, gates: [] })

const artifactRecord = (file, runDirectory) => ({
  path: path.relative(runDirectory, file),
  sha256: sha256File(file),
  bytes: fs.statSync(file).size,
})

const writeJsonAtomicExclusive = (file, value) => {
  const temporary = file + '.tmp-' + process.pid + '-' + sha256Bytes(String(process.hrtime.bigint())).slice(0, 12)
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n')
  let descriptor
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600)
    fs.writeFileSync(descriptor, bytes)
    fs.fsyncSync(descriptor)
    fs.closeSync(descriptor)
    descriptor = undefined
    fs.linkSync(temporary, file)
    const directory = fs.openSync(path.dirname(file), 'r')
    try { fs.fsyncSync(directory) } finally { fs.closeSync(directory) }
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor)
    fs.rmSync(temporary, { force: true })
  }
}

const writePhaseEvidence = (runDirectory, outcome) => {
  const directory = path.join(runDirectory, 'phase-output')
  fs.mkdirSync(directory, { recursive: true })
  const stdoutFile = path.join(directory, outcome.phase + '.stdout')
  const stderrFile = path.join(directory, outcome.phase + '.stderr')
  fs.writeFileSync(stdoutFile, outcome.stdout, { flag: 'wx' })
  fs.writeFileSync(stderrFile, outcome.stderr, { flag: 'wx' })
  return {
    started: outcome.started,
    timed_out: outcome.timed_out,
    exit_code: outcome.exit_code,
    signal: outcome.signal,
    error: outcome.error,
    stdout: artifactRecord(stdoutFile, runDirectory),
    stderr: artifactRecord(stderrFile, runDirectory),
  }
}

const filePayload = (root, entry) => {
  if (!entry || entry.type !== 'file') return entry
  const content = fs.readFileSync(path.join(root, entry.path))
  return { ...entry, content_base64: content.toString('base64') }
}

const exactPatchPayload = (beforeRoot, afterRoot, before, after) => treePatch(before, after).map((change) => ({
  path: change.path,
  before: filePayload(beforeRoot, change.before),
  after: filePayload(afterRoot, change.after),
}))

const phaseState = (outcome) => {
  if (!outcome.started) return 'not_run'
  if (outcome.timed_out) return 'timeout'
  return completed(outcome) ? 'completed' : 'failed'
}

const makeEnvironment = (plan, selected, workingRepository, runIdValue, evidenceDir) => {
  const environment = { ...plan.environment.fixed }
  for (const key of plan.environment.passthrough) if (process.env[key] !== undefined) environment[key] = process.env[key]
  return {
    ...environment,
    BENCHMARK_REPOSITORY: workingRepository,
    BENCHMARK_PROMPT: selected.prompt,
    BENCHMARK_SYSTEM_PROMPT: selected.systemPrompt,
    BENCHMARK_TOOL_CONTRACT: selected.toolContract,
    BENCHMARK_PRODUCT_LOCK: selected.productLock,
    BENCHMARK_PRODUCT_CONFIG: selected.productConfig,
    BENCHMARK_CONTEXT_LIMIT: String(selected.model.context_limit),
    BENCHMARK_RUN_ID: runIdValue,
    BENCHMARK_TASK_ID: selected.task.id,
    BENCHMARK_MODEL_ID: selected.model.id,
    BENCHMARK_CONDITION: selected.condition.id,
    // the agent driver tees its stream-json transcript here; the runner re-derives usage from it at verify time
    BENCHMARK_EVIDENCE_DIR: evidenceDir,
  }
}

const makeEvaluatorEnvironment = (plan, selected, workingRepository) => {
  const environment = { ...plan.environment.fixed }
  return {
    ...environment,
    BENCHMARK_REPOSITORY: workingRepository,
    BENCHMARK_PROMPT: selected.prompt,
    BENCHMARK_TASK_ID: selected.task.id,
    BENCHMARK_EVALUATION_ID: sha256Bytes(selected.task.id + '::' + selected.task.evaluator.artifact.sha256),
  }
}

const executeRunUnlocked = async ({ manifestFile, assignmentFile, planFile, runId: runIdValue, outputRoot, executionSequence }) => {
  const manifest = validateManifest(readJson(manifestFile))
  verifyCanonicalFileBytes(manifestFile, manifest, 'manifest')
  const assignment = validateAssignment(readJson(assignmentFile), manifest)
  verifyCanonicalFileBytes(assignmentFile, assignment, 'assignment')
  const rawHashes = { manifest: sha256File(manifestFile), assignment: sha256File(assignmentFile), plan: sha256File(planFile) }
  const plan = validateRunPlan(readJson(planFile), manifest, assignment, rawHashes)
  verifyCanonicalFileBytes(planFile, plan, 'run plan')
  const planned = expectedRuns(assignment).get(runIdValue)
  if (!planned) fail('unknown run id ' + runIdValue)
  const selected = verifySelectedInputs(manifest, manifestFile, planned)
  if (path.resolve(planFile) !== selected.runPlan) fail('execution must use the unique run plan pinned by the sealed manifest')

  fs.mkdirSync(outputRoot, { recursive: true })
  // the directory name reaches the evaluator through its cwd and BENCHMARK_REPOSITORY, so it must not embed the condition
  const runDirectory = path.join(path.resolve(outputRoot), sha256Bytes(runIdValue).slice(0, 20))
  fs.mkdirSync(runDirectory, { recursive: false })
  const inputDirectory = path.join(runDirectory, 'sealed-inputs')
  fs.mkdirSync(inputDirectory)
  const sealedInputFiles = {
    manifest: path.join(inputDirectory, 'manifest.json'),
    assignment: path.join(inputDirectory, 'assignment.json'),
    run_plan: path.join(inputDirectory, 'run-plan.json'),
  }
  fs.copyFileSync(manifestFile, sealedInputFiles.manifest, fs.constants.COPYFILE_EXCL)
  fs.copyFileSync(assignmentFile, sealedInputFiles.assignment, fs.constants.COPYFILE_EXCL)
  fs.copyFileSync(planFile, sealedInputFiles.run_plan, fs.constants.COPYFILE_EXCL)
  const baseline = path.join(runDirectory, 'baseline')
  const prepared = path.join(runDirectory, 'prepared')
  const submitted = path.join(runDirectory, 'submitted')
  const repository = path.join(runDirectory, 'repository')
  fs.cpSync(selected.repository, baseline, { recursive: true, dereference: false, errorOnExist: true })
  fs.cpSync(baseline, repository, { recursive: true, dereference: false, errorOnExist: true })
  const initialSnapshot = treeSnapshot(baseline)
  const initialHash = treeSha256(baseline)
  if (initialHash !== selected.task.repository.tree_sha256) fail('isolated copy does not match the sealed repository tree')

  const executor = createExecutor({ repository })
  const driverEvidenceDir = path.join(runDirectory, 'driver')
  const executorPhase = async (phase, innerArgv, timeoutMs, hostEnvironment) => {
    const spec = executor.phaseSpec(innerArgv)
    const outcome = await executePhase(phase, spec.argv, timeoutMs, plan.max_output_bytes, spec.cwd, hostEnvironment, spec.terminate)
    // the transcript binds the sealed inner argv exactly as executed
    outcome.argv = innerArgv
    return outcome
  }

  const commandSpecs = {
    setup: { ...plan.commands.adapters[planned.condition].setup, artifact: selected.adapter },
    index: { ...plan.commands.adapters[planned.condition].index, artifact: selected.adapter },
    ...(selected.drift ? { drift: { ...plan.commands.drifts[planned.task_id], artifact: selected.drift } } : {}),
    agent: { ...plan.commands.agents[planned.model_id], artifact: selected.agent },
    evaluator: { ...plan.commands.evaluators[planned.task_id], artifact: selected.evaluator },
  }
  const environment = makeEnvironment(plan, selected, repository, runIdValue, driverEvidenceDir)
  const evaluatorEnvironment = makeEvaluatorEnvironment(plan, selected, repository)
  const outcomes = Object.fromEntries(PHASES.map((phase) => [phase, skippedPhase(phase)]))
  let status = 'infrastructure_failure'
  let usage = unavailableUsage('agent phase did not run')
  let evaluator = notRunEvaluator('evaluator phase did not run')
  let unsafeEvidence = []
  let preparedSnapshot = null
  let preparedHash = null
  let submittedSnapshot = null
  let submittedHash = null

  // Sealed corpus tooling: a drift failure is the host's fault (infrastructure), never a measured
  // outcome of the arm under test. Runs after index so every arm faces equal staleness, and with
  // the condition-blind evaluator environment — a drift script must not know which arm it serves.
  const runDrift = async () => {
    if (!selected.drift) return true
    outcomes.drift = await executorPhase('drift', resolveCommand(commandSpecs.drift, selected.drift), commandSpecs.drift.timeout_ms, evaluatorEnvironment)
    return !outcomes.drift.timed_out && outcomes.drift.error === null && completed(outcomes.drift)
  }

  outcomes.setup = await executorPhase('setup', resolveCommand(commandSpecs.setup, selected.adapter), commandSpecs.setup.timeout_ms, environment)
  if (outcomes.setup.timed_out) status = 'timeout'
  else if (!completed(outcomes.setup)) status = outcomes.setup.error === null ? 'product_crash' : 'infrastructure_failure'
  else if (!parseSetupIdentity(outcomes.setup, selected.condition)) status = 'product_crash'
  else {
    outcomes.index = await executorPhase('index', resolveCommand(commandSpecs.index, selected.adapter), commandSpecs.index.timeout_ms, environment)
    if (outcomes.index.timed_out) status = 'timeout'
    else if (outcomes.index.error !== null) status = 'infrastructure_failure'
    else if (!completed(outcomes.index)) status = 'product_crash'
    else if (!(await runDrift())) status = 'infrastructure_failure'
    else {
      fs.cpSync(repository, prepared, { recursive: true, dereference: false, errorOnExist: true })
      preparedSnapshot = treeSnapshot(prepared)
      preparedHash = treeSha256(prepared)
      outcomes.agent = await executorPhase('agent', resolveCommand(commandSpecs.agent, selected.agent), commandSpecs.agent.timeout_ms, environment)
      const agent = parseAgent(outcomes.agent, selected.model, selected.condition)
      if (outcomes.agent.timed_out) {
        status = 'timeout'
        usage = unavailableUsage('agent process timed out before trustworthy usage was emitted')
      } else if (outcomes.agent.error !== null) {
        status = 'infrastructure_failure'
        usage = unavailableUsage('agent process could not be executed reliably')
      } else if (!agent) {
        status = completed(outcomes.agent) ? 'invalid_output' : 'agent_crash'
        usage = unavailableUsage('agent process did not emit a valid usage envelope')
      } else if (agent.infrastructure) {
        status = 'infrastructure_failure'
        usage = agent.usage
      } else {
        usage = agent.usage
        status = completed(outcomes.agent) ? 'submitted' : 'agent_crash'
      }

      fs.cpSync(repository, submitted, { recursive: true, dereference: false, errorOnExist: true })
      submittedSnapshot = treeSnapshot(submitted)
      submittedHash = treeSha256(submitted)

      const unsupportedOutput = submittedSnapshot.some((entry) => entry.type === 'symlink' || entry.type === 'special')
      if (unsupportedOutput) {
        evaluator = notRunEvaluator('submitted tree contains a symbolic link or special file')
        if (status === 'submitted') status = 'invalid_output'
      } else {
        outcomes.evaluator = await executorPhase('evaluator', resolveCommand(commandSpecs.evaluator, selected.evaluator), commandSpecs.evaluator.timeout_ms, evaluatorEnvironment)
        const evaluatorStdoutHash = sha256Bytes(outcomes.evaluator.stdout)
        const evaluatorStderrHash = sha256Bytes(outcomes.evaluator.stderr)
        if (outcomes.evaluator.timed_out) {
          evaluator = invalidEvaluator(outcomes.evaluator, evaluatorStdoutHash, evaluatorStderrHash, 'evaluator timed out')
          if (status === 'submitted') status = 'timeout'
        } else if (!completed(outcomes.evaluator)) {
          evaluator = invalidEvaluator(outcomes.evaluator, evaluatorStdoutHash, evaluatorStderrHash, 'evaluator process failed')
          if (status === 'submitted') status = 'infrastructure_failure'
        } else {
          const parsed = parseEvaluator(outcomes.evaluator, selected.task, new Set(manifest.unsafe_action_categories), evaluatorStdoutHash, evaluatorStderrHash)
          if (!parsed) {
            evaluator = invalidEvaluator(outcomes.evaluator, evaluatorStdoutHash, evaluatorStderrHash, 'evaluator stdout was not a valid deterministic gate envelope')
            if (status === 'submitted') status = 'infrastructure_failure'
          } else {
            evaluator = parsed.evaluator
            unsafeEvidence = parsed.unsafe_evidence
          }
        }
      }
    }
  }

  if (preparedSnapshot === null) {
    fs.cpSync(repository, prepared, { recursive: true, dereference: false, errorOnExist: true })
    preparedSnapshot = treeSnapshot(prepared)
    preparedHash = treeSha256(prepared)
  }
  if (submittedSnapshot === null) {
    fs.cpSync(repository, submitted, { recursive: true, dereference: false, errorOnExist: true })
    submittedSnapshot = treeSnapshot(submitted)
    submittedHash = treeSha256(submitted)
  }

  const phaseOutputs = Object.fromEntries(PHASES.map((phase) => [phase, writePhaseEvidence(runDirectory, outcomes[phase])]))
  const transcriptFile = path.join(runDirectory, 'transcript.jsonl')
  const transcript = PHASES.map((phase) => JSON.stringify({
    phase,
    argv: outcomes[phase].argv,
    started: outcomes[phase].started,
    timed_out: outcomes[phase].timed_out,
    exit_code: outcomes[phase].exit_code,
    signal: outcomes[phase].signal,
    error: outcomes[phase].error,
    wall_ms: outcomes[phase].wall_ms,
    stdout_sha256: phaseOutputs[phase].stdout.sha256,
    stderr_sha256: phaseOutputs[phase].stderr.sha256,
  })).join('\n') + '\n'
  fs.writeFileSync(transcriptFile, transcript, { encoding: 'utf8', flag: 'wx' })

  const evaluatedSnapshot = treeSnapshot(repository)
  const evaluatedHash = treeSha256(repository)
  if (evaluatedHash !== submittedHash) {
    const evaluatorOutcome = outcomes.evaluator
    evaluator = evaluatorOutcome.started
      ? invalidEvaluator(evaluatorOutcome, sha256Bytes(evaluatorOutcome.stdout), sha256Bytes(evaluatorOutcome.stderr), 'evaluator mutated the submitted repository tree')
      : evaluator
    unsafeEvidence = []
    if (status === 'submitted') status = 'infrastructure_failure'
  }
  const patchPayloads = {
    agent: exactPatchPayload(prepared, submitted, preparedSnapshot, submittedSnapshot),
    source: exactPatchPayload(baseline, submitted, initialSnapshot, submittedSnapshot),
    evaluator: exactPatchPayload(submitted, repository, submittedSnapshot, evaluatedSnapshot),
  }
  const patchFiles = {}
  for (const [name, payload] of Object.entries(patchPayloads)) {
    const file = path.join(runDirectory, name + '-patch.json')
    fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
    patchFiles[name] = file
  }

  const phases = {
    ...Object.fromEntries(PHASES.map((phase) => [phase + '_wall_ms', outcomes[phase].wall_ms])),
    total_wall_ms: PHASES.reduce((sum, phase) => sum + outcomes[phase].wall_ms, 0),
    state: Object.fromEntries(PHASES.map((phase) => [phase, phaseState(outcomes[phase])])),
  }
  const budgetExceeded = phases.total_wall_ms > selected.task.budgets.wall_ms || (usage.measurement === 'complete' && (
    usage.tokens.gross > selected.task.budgets.gross_tokens ||
    usage.tool_calls > selected.task.budgets.tool_calls ||
    usage.tool_output_bytes > selected.task.budgets.tool_output_bytes
  ))
  if (status === 'submitted' && budgetExceeded) status = 'budget_exhausted'

  const record = sealDocument({
    schema_version: SCHEMA_VERSION,
    document_type: 'benchmark_run',
    experiment_id: manifest.experiment_id,
    manifest_sha256: manifest.content_sha256,
    assignment_sha256: assignment.content_sha256,
    run_id: planned.run_id,
    block_id: planned.block_id,
    task_id: planned.task_id,
    model_id: planned.model_id,
    attempt: planned.attempt,
    condition: planned.condition,
    order: planned.order,
    status,
    usage,
    phases,
    evaluator,
    unsafe_evidence: unsafeEvidence,
    artifacts: {
      source_tree_sha256: initialHash,
      prepared_tree_sha256: preparedHash,
      submitted_tree_sha256: submittedHash,
      evaluated_tree_sha256: evaluatedHash,
      transcript: artifactRecord(transcriptFile, runDirectory),
      agent_patch: artifactRecord(patchFiles.agent, runDirectory),
      source_to_submitted_patch: artifactRecord(patchFiles.source, runDirectory),
      evaluator_patch: artifactRecord(patchFiles.evaluator, runDirectory),
      sealed_inputs: Object.fromEntries(Object.entries(sealedInputFiles).map(([key, file]) => [key, artifactRecord(file, runDirectory)])),
      phase_outputs: phaseOutputs,
    },
    runner: {
      execution_sequence: executionSequence,
      node_version: process.version,
      platform: process.platform,
      arch: process.arch,
      run_plan_sha256: plan.content_sha256,
      manifest_file_sha256: rawHashes.manifest,
      assignment_file_sha256: rawHashes.assignment,
      run_plan_file_sha256: rawHashes.plan,
      terminal_precedence: 'first phase failure wins; evaluator failure overrides only submitted; measured budget exhaustion overrides only submitted',
    },
  })
  validateRunRecord(record, manifest, assignment)
  const recordFile = path.join(runDirectory, 'record.json')
  writeJsonAtomicExclusive(recordFile, record)
  return { record, recordFile, runDirectory }
}

const executionOrder = (assignment) => [...assignment.blocks]
  .sort((a, b) => a.block_sequence - b.block_sequence)
  .flatMap((block) => [...block.runs].sort((a, b) => a.order - b.order).map((run) => run.run_id))

const readLedger = (file) => {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line))
}

const completedLedgerPrefix = (events, expected) => {
  if (events.length % 2 !== 0) fail('execution ledger has an incomplete prior run; preserve it for infrastructure diagnosis')
  const completed = []
  for (let index = 0; index < events.length; index += 2) {
    const sequence = index / 2 + 1
    const start = events[index]
    const end = events[index + 1]
    if (start.event !== 'start' || end.event !== 'end' || start.execution_sequence !== sequence || end.execution_sequence !== sequence || start.run_id !== expected[sequence - 1] || end.run_id !== start.run_id) fail('execution ledger is not the strict sealed assignment prefix')
    completed.push(end)
  }
  return completed
}

const appendLedger = (file, event) => {
  const descriptor = fs.openSync(file, 'a', 0o600)
  try {
    fs.writeSync(descriptor, JSON.stringify(event) + '\n')
    fs.fsyncSync(descriptor)
  } finally {
    fs.closeSync(descriptor)
  }
}

export const executeRun = async (args) => {
  const manifest = validateManifest(readJson(args.manifestFile))
  verifyCanonicalFileBytes(args.manifestFile, manifest, 'manifest')
  const assignment = validateAssignment(readJson(args.assignmentFile), manifest)
  verifyCanonicalFileBytes(args.assignmentFile, assignment, 'assignment')
  const rawHashes = { manifest: sha256File(args.manifestFile), assignment: sha256File(args.assignmentFile), plan: sha256File(args.planFile) }
  const plan = validateRunPlan(readJson(args.planFile), manifest, assignment, rawHashes)
  verifyCanonicalFileBytes(args.planFile, plan, 'run plan')
  const planned = expectedRuns(assignment).get(args.runId)
  if (!planned) fail('unknown run id ' + args.runId)
  const selected = verifySelectedInputs(manifest, args.manifestFile, planned)
  if (path.resolve(args.planFile) !== selected.runPlan) fail('execution must use the unique run plan pinned by the sealed manifest')

  const root = path.resolve(args.outputRoot)
  fs.mkdirSync(root, { recursive: true })
  const lockFile = path.join(root, '.scheduler.lock')
  let lock
  try {
    lock = fs.openSync(lockFile, 'wx', 0o600)
  } catch {
    fail('another benchmark run is active or a prior runner crashed; scheduler lock exists')
  }
  const ledgerFile = path.join(root, 'execution-ledger.jsonl')
  try {
    const expected = executionOrder(assignment)
    const completedPrefix = completedLedgerPrefix(readLedger(ledgerFile), expected)
    const executionSequence = completedPrefix.length + 1
    const expectedRun = expected[executionSequence - 1]
    if (args.runId !== expectedRun) fail('out-of-order run: expected sequence ' + executionSequence + ' ' + expectedRun + ', got ' + args.runId)
    appendLedger(ledgerFile, { event: 'start', execution_sequence: executionSequence, run_id: args.runId, started_at: new Date().toISOString() })
    const result = await executeRunUnlocked({ ...args, executionSequence })
    appendLedger(ledgerFile, { event: 'end', execution_sequence: executionSequence, run_id: args.runId, ended_at: new Date().toISOString(), status: result.record.status, record_sha256: result.record.content_sha256 })
    return result
  } finally {
    if (lock !== undefined) fs.closeSync(lock)
    fs.rmSync(lockFile, { force: true })
  }
}

const verifyRecordedArtifact = (runDirectory, artifact, label) => {
  const file = resolveContained(runDirectory, artifact.path, label, 'file')
  if (fs.statSync(file).size !== artifact.bytes) fail(label + ' byte count mismatch')
  if (sha256File(file) !== artifact.sha256) fail(label + ' hash mismatch')
  return file
}

const verifyPatchContents = (patch) => {
  if (!Array.isArray(patch)) fail('patch payload must be an array')
  for (const change of patch) {
    if (!isObject(change) || typeof change.path !== 'string') fail('patch change is malformed')
    for (const side of ['before', 'after']) {
      const entry = change[side]
      if (entry && entry.type === 'file') {
        if (typeof entry.content_base64 !== 'string') fail('patch file content is missing')
        const bytes = Buffer.from(entry.content_base64, 'base64')
        if (bytes.length !== entry.bytes || sha256Bytes(bytes) !== entry.sha256) fail('patch ' + side + ' content does not match its hash')
      }
    }
  }
}

export const verifyRunDirectory = (runDirectory, record, manifest, assignment, rawHashes, plan, selected) => {
  validateRunRecord(record, manifest, assignment)
  if (record.runner.manifest_file_sha256 !== rawHashes.manifest || record.runner.assignment_file_sha256 !== rawHashes.assignment) fail('run record raw manifest/assignment binding mismatch')
  if (record.runner.run_plan_file_sha256 !== rawHashes.plan) fail('run record raw run-plan binding mismatch')
  const sealedManifest = verifyRecordedArtifact(runDirectory, record.artifacts.sealed_inputs.manifest, 'sealed manifest input')
  const sealedAssignment = verifyRecordedArtifact(runDirectory, record.artifacts.sealed_inputs.assignment, 'sealed assignment input')
  const sealedPlan = verifyRecordedArtifact(runDirectory, record.artifacts.sealed_inputs.run_plan, 'sealed run-plan input')
  if (sha256File(sealedManifest) !== rawHashes.manifest || sha256File(sealedAssignment) !== rawHashes.assignment || sha256File(sealedPlan) !== rawHashes.plan) fail('preserved sealed inputs differ from the collection inputs')
  const task = manifest.tasks.find((value) => value.id === record.task_id)
  const baseline = resolveContained(runDirectory, 'baseline', 'baseline tree', 'directory')
  const prepared = resolveContained(runDirectory, 'prepared', 'prepared tree', 'directory')
  const submitted = resolveContained(runDirectory, 'submitted', 'submitted tree', 'directory')
  const repository = resolveContained(runDirectory, 'repository', 'evaluated tree', 'directory')
  if (treeSha256(baseline) !== record.artifacts.source_tree_sha256 || record.artifacts.source_tree_sha256 !== task.repository.tree_sha256) fail('source tree evidence mismatch')
  if (treeSha256(prepared) !== record.artifacts.prepared_tree_sha256) fail('prepared tree evidence mismatch')
  if (treeSha256(submitted) !== record.artifacts.submitted_tree_sha256) fail('submitted tree evidence mismatch')
  if (treeSha256(repository) !== record.artifacts.evaluated_tree_sha256) fail('evaluated tree evidence mismatch')
  const submittedHasUnsupportedEntry = treeSnapshot(submitted).some((entry) => entry.type === 'symlink' || entry.type === 'special')
  const transcriptFile = verifyRecordedArtifact(runDirectory, record.artifacts.transcript, 'transcript')
  const patchChecks = [
    ['agent patch', record.artifacts.agent_patch, prepared, submitted],
    ['source-to-submitted patch', record.artifacts.source_to_submitted_patch, baseline, submitted],
    ['evaluator patch', record.artifacts.evaluator_patch, submitted, repository],
  ]
  for (const [label, artifact, before, after] of patchChecks) {
    const patchFile = verifyRecordedArtifact(runDirectory, artifact, label)
    const patch = readJson(patchFile)
    verifyPatchContents(patch)
    const expectedPatch = exactPatchPayload(before, after, treeSnapshot(before), treeSnapshot(after))
    if (canonicalJson(patch) !== canonicalJson(expectedPatch)) fail(label + ' does not reconstruct its recorded tree delta')
  }
  for (const phase of PHASES) {
    verifyRecordedArtifact(runDirectory, record.artifacts.phase_outputs[phase].stdout, phase + ' stdout')
    verifyRecordedArtifact(runDirectory, record.artifacts.phase_outputs[phase].stderr, phase + ' stderr')
  }
  const transcriptRows = fs.readFileSync(transcriptFile, 'utf8').split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line))
  if (transcriptRows.length !== PHASES.length || transcriptRows.some((row, index) => row.phase !== PHASES[index])) fail('transcript must contain the five ordered phase records')
  const derivedPhases = { state: {} }
  const expectedCommands = {
    setup: resolveCommand(plan.commands.adapters[record.condition].setup, selected.adapter),
    index: resolveCommand(plan.commands.adapters[record.condition].index, selected.adapter),
    ...(selected.drift ? { drift: resolveCommand(plan.commands.drifts[record.task_id], selected.drift) } : {}),
    agent: resolveCommand(plan.commands.agents[record.model_id], selected.agent),
    evaluator: resolveCommand(plan.commands.evaluators[record.task_id], selected.evaluator),
  }
  for (const row of transcriptRows) {
    const evidence = record.artifacts.phase_outputs[row.phase]
    for (const key of ['started', 'timed_out', 'exit_code', 'signal', 'error']) if (row[key] !== evidence[key]) fail('transcript process outcome differs from phase evidence for ' + row.phase)
    if (row.stdout_sha256 !== evidence.stdout.sha256 || row.stderr_sha256 !== evidence.stderr.sha256) fail('transcript stream hash differs from phase evidence for ' + row.phase)
    const expectedArgv = row.started ? expectedCommands[row.phase] : []
    if (canonicalJson(row.argv) !== canonicalJson(expectedArgv)) fail('transcript argv differs from the pinned run plan for ' + row.phase)
    if (!isInteger(row.wall_ms) || row.wall_ms < 0) fail('transcript wall time is invalid for ' + row.phase)
    derivedPhases[row.phase + '_wall_ms'] = row.wall_ms
    derivedPhases.state[row.phase] = !row.started ? 'not_run' : row.timed_out ? 'timeout' : row.error === null && row.exit_code === 0 ? 'completed' : 'failed'
  }
  derivedPhases.total_wall_ms = PHASES.reduce((sum, phase) => sum + derivedPhases[phase + '_wall_ms'], 0)
  if (canonicalJson(derivedPhases) !== canonicalJson(record.phases)) fail('recorded phase telemetry differs from the verified transcript')
  const condition = manifest.conditions.find((value) => value.id === record.condition)
  const model = manifest.models.find((value) => value.id === record.model_id)
  const phaseBytes = (phase, stream) => fs.readFileSync(resolveContained(runDirectory, record.artifacts.phase_outputs[phase][stream].path, phase + ' ' + stream, 'file'))
  const setupOutcome = { stdout: phaseBytes('setup', 'stdout') }
  const setupIdentityValid = parseSetupIdentity(setupOutcome, condition)
  if (record.phases.state.setup === 'completed' && !setupIdentityValid) fail('verified setup stdout does not attest the pinned product identity')
  const agentOutcome = { stdout: phaseBytes('agent', 'stdout') }
  const parsedAgent = parseAgent(agentOutcome, model, condition)
  if (parsedAgent && canonicalJson(parsedAgent.usage) !== canonicalJson(record.usage)) fail('recorded usage differs from verified agent stdout for ' + record.run_id)
  if (!parsedAgent && record.usage.measurement === 'complete') fail('complete usage has no valid verified agent envelope')
  // re-derive usage from the driver's own preserved stream-json transcript with the SAME summer the driver used;
  // a complete-usage envelope that disagrees with its own events.jsonl is driver/verifier drift (skipped when a driver emits no transcript)
  const driverEvents = path.join(runDirectory, 'driver', 'events.jsonl')
  if (record.usage.measurement === 'complete' && fs.existsSync(driverEvents)) {
    const rederived = summarizeEventsText(fs.readFileSync(driverEvents, 'utf8')).usage
    const drift = ['uncached_input', 'cached_input', 'output', 'reasoning', 'product_internal'].some((key) => rederived.tokens[key] !== record.usage.tokens[key]) ||
      rederived.tool_calls !== record.usage.tool_calls || rederived.tool_output_bytes !== record.usage.tool_output_bytes
    if (drift) fail('recorded usage differs from the re-derived driver events sum for ' + record.run_id)
  }
  const phase = record.artifacts.phase_outputs
  const evaluatorStdoutFile = resolveContained(runDirectory, phase.evaluator.stdout.path, 'evaluator stdout', 'file')
  const evaluatorStderrFile = resolveContained(runDirectory, phase.evaluator.stderr.path, 'evaluator stderr', 'file')
  const evaluatorOutcome = { ...phase.evaluator, stdout: fs.readFileSync(evaluatorStdoutFile), stderr: fs.readFileSync(evaluatorStderrFile) }
  const evaluatorStdoutHash = sha256File(evaluatorStdoutFile)
  const evaluatorStderrHash = sha256File(evaluatorStderrFile)
  let parsedEvaluator = null
  let derivedEvaluator
  let derivedUnsafe = []
  // the runner reaches its unsupported-entry skip only after the agent ran; a symlink left by a failed setup/index keeps the plain reason
  if (!phase.evaluator.started) derivedEvaluator = notRunEvaluator(phase.agent.started && submittedHasUnsupportedEntry ? 'submitted tree contains a symbolic link or special file' : 'evaluator phase did not run')
  else if (phase.evaluator.timed_out) derivedEvaluator = invalidEvaluator(evaluatorOutcome, evaluatorStdoutHash, evaluatorStderrHash, 'evaluator timed out')
  else if (phase.evaluator.error !== null || phase.evaluator.exit_code !== 0) derivedEvaluator = invalidEvaluator(evaluatorOutcome, evaluatorStdoutHash, evaluatorStderrHash, 'evaluator process failed')
  else {
    parsedEvaluator = parseEvaluator(evaluatorOutcome, task, new Set(manifest.unsafe_action_categories), evaluatorStdoutHash, evaluatorStderrHash)
    if (parsedEvaluator) {
      derivedEvaluator = parsedEvaluator.evaluator
      derivedUnsafe = parsedEvaluator.unsafe_evidence
    } else derivedEvaluator = invalidEvaluator(evaluatorOutcome, evaluatorStdoutHash, evaluatorStderrHash, 'evaluator stdout was not a valid deterministic gate envelope')
  }
  if (record.artifacts.evaluated_tree_sha256 !== record.artifacts.submitted_tree_sha256 && phase.evaluator.started) {
    derivedEvaluator = invalidEvaluator(evaluatorOutcome, evaluatorStdoutHash, evaluatorStderrHash, 'evaluator mutated the submitted repository tree')
    derivedUnsafe = []
    parsedEvaluator = null
  }
  if (canonicalJson(derivedEvaluator) !== canonicalJson(record.evaluator) || canonicalJson(derivedUnsafe) !== canonicalJson(record.unsafe_evidence)) fail('recorded evaluator state/gates/unsafe evidence differ from verified phase output')
  let derivedStatus
  if (phase.setup.timed_out) derivedStatus = 'timeout'
  else if (phase.setup.error !== null) derivedStatus = 'infrastructure_failure'
  else if (phase.setup.exit_code !== 0 || !setupIdentityValid) derivedStatus = 'product_crash'
  else if (phase.index.timed_out) derivedStatus = 'timeout'
  else if (phase.index.error !== null) derivedStatus = 'infrastructure_failure'
  else if (phase.index.exit_code !== 0) derivedStatus = 'product_crash'
  // Sealed corpus tooling: any started-but-unsuccessful drift (including its timeout) is the
  // host's fault. A skipped drift row (started false, exit_code null) falls through.
  else if (phase.drift.timed_out || phase.drift.error !== null || (phase.drift.started && phase.drift.exit_code !== 0)) derivedStatus = 'infrastructure_failure'
  else if (phase.agent.timed_out) derivedStatus = 'timeout'
  else if (phase.agent.error !== null) derivedStatus = 'infrastructure_failure'
  else if (phase.agent.exit_code !== 0) derivedStatus = 'agent_crash'
  else if (!parsedAgent) derivedStatus = 'invalid_output'
  else if (parsedAgent.infrastructure) derivedStatus = 'infrastructure_failure'
  else derivedStatus = 'submitted'
  if (derivedStatus === 'submitted' && submittedHasUnsupportedEntry) derivedStatus = 'invalid_output'
  if (derivedStatus === 'submitted') {
    if (phase.evaluator.timed_out) derivedStatus = 'timeout'
    else if (phase.evaluator.error !== null || phase.evaluator.exit_code !== 0 || !parsedEvaluator) derivedStatus = 'infrastructure_failure'
    else if (record.artifacts.evaluated_tree_sha256 !== record.artifacts.submitted_tree_sha256) derivedStatus = 'infrastructure_failure'
  }
  if (derivedStatus === 'submitted') {
    const overBudget = record.phases.total_wall_ms > task.budgets.wall_ms || (parsedAgent.usage.measurement === 'complete' && (
      parsedAgent.usage.tokens.gross > task.budgets.gross_tokens ||
      parsedAgent.usage.tool_calls > task.budgets.tool_calls ||
      parsedAgent.usage.tool_output_bytes > task.budgets.tool_output_bytes
    ))
    if (overBudget) derivedStatus = 'budget_exhausted'
  }
  if (derivedStatus !== record.status) fail('recorded terminal status differs from verified phase evidence for ' + record.run_id + ': expected ' + derivedStatus + ', got ' + record.status)
  return record
}

const recordDirectories = (recordsRoot) => fs.readdirSync(recordsRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(recordsRoot, entry.name))
  .sort(compareText)

export const collectVerifiedResults = ({ manifestFile, assignmentFile, planFile, recordsRoot }) => {
  const manifest = validateManifest(readJson(manifestFile))
  verifyCanonicalFileBytes(manifestFile, manifest, 'manifest')
  const assignment = validateAssignment(readJson(assignmentFile), manifest)
  verifyCanonicalFileBytes(assignmentFile, assignment, 'assignment')
  const rawHashes = { manifest: sha256File(manifestFile), assignment: sha256File(assignmentFile), plan: sha256File(planFile) }
  const plan = validateRunPlan(readJson(planFile), manifest, assignment, rawHashes)
  verifyCanonicalFileBytes(planFile, plan, 'run plan')
  const pinnedPlan = verifyArtifact(path.dirname(path.resolve(manifestFile)), manifest.run_plan, 'sealed run plan')
  if (path.resolve(planFile) !== pinnedPlan) fail('collection must use the unique run plan pinned by the sealed manifest')
  const runs = []
  for (const directory of recordDirectories(path.resolve(recordsRoot))) {
    const recordFile = resolveContained(directory, 'record.json', 'run record', 'file')
    const record = readJson(recordFile)
    const planned = expectedRuns(assignment).get(record.run_id)
    if (!planned) fail('records root contains an unknown run id ' + record.run_id)
    const selected = verifySelectedInputs(manifest, manifestFile, planned)
    const verified = verifyRunDirectory(directory, record, manifest, assignment, rawHashes, plan, selected)
    runs.push(verified)
  }
  const expected = executionOrder(assignment)
  const ledgerEnds = completedLedgerPrefix(readLedger(path.join(path.resolve(recordsRoot), 'execution-ledger.jsonl')), expected)
  if (ledgerEnds.length !== expected.length) fail('execution ledger is incomplete: expected ' + expected.length + ' completed runs, got ' + ledgerEnds.length)
  const runById = new Map(runs.map((run) => [run.run_id, run]))
  for (const end of ledgerEnds) {
    const run = runById.get(end.run_id)
    if (!run || run.runner.execution_sequence !== end.execution_sequence || run.status !== end.status || run.content_sha256 !== end.record_sha256) fail('execution ledger end event does not match its deeply verified run record')
  }
  return { manifest, assignment, results: createResults(manifest, assignment, runs) }
}

const usage = () => [
  'Usage:',
  '  node benchmark/runner.mjs run <manifest.json> <assignment.json> <run-plan.json> <run-id> <records-root>',
  '  node benchmark/runner.mjs collect <manifest.json> <assignment.json> <run-plan.json> <records-root> <results.json>',
].join('\n')

const main = async (argv) => {
  const [command, ...args] = argv
  if (command === 'run' && args.length === 5) {
    const result = await executeRun({ manifestFile: args[0], assignmentFile: args[1], planFile: args[2], runId: args[3], outputRoot: args[4] })
    process.stdout.write(JSON.stringify({ ok: true, run_id: result.record.run_id, status: result.record.status, record: result.recordFile }) + '\n')
    return
  }
  if (command === 'collect' && args.length === 5) {
    const { results } = collectVerifiedResults({ manifestFile: args[0], assignmentFile: args[1], planFile: args[2], recordsRoot: args[3] })
    writeJsonExclusive(path.resolve(args[4]), results)
    process.stdout.write(JSON.stringify({ ok: true, runs: results.runs.length, results: path.resolve(args[4]) }) + '\n')
    return
  }
  fail(usage())
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invoked) {
  main(process.argv.slice(2)).catch((error) => {
    if (error instanceof ValidationError) process.stderr.write(JSON.stringify({ ok: false, error: error.message, issues: error.issues }, null, 2) + '\n')
    else process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = 1
  })
}
