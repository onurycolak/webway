import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

export const SCHEMA_VERSION = 1
export const CONDITIONS = ['plain', 'graphify', 'webway']
export const TERMINAL_STATUSES = [
  'submitted',
  'timeout',
  'budget_exhausted',
  'agent_crash',
  'product_crash',
  'invalid_output',
  'infrastructure_failure',
]
export const ASSIGNMENT_ALGORITHM = 'sha256-mulberry32-balanced-permutations-v2'

const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

export class ValidationError extends Error {
  constructor(label, issues) {
    super(label + ' validation failed')
    this.name = 'ValidationError'
    this.label = label
    this.issues = issues
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isInteger = (value) => Number.isSafeInteger(value)
const clone = (value) => JSON.parse(JSON.stringify(value))
const push = (issues, at, message) => issues.push({ path: at, message })

const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0

export const canonicalJson = (value) => {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonical JSON does not support non-finite numbers')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (isObject(value)) {
    return '{' + Object.keys(value).sort(compareText).map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
  }
  throw new Error('canonical JSON does not support ' + typeof value)
}

export const sha256Bytes = (value) => crypto.createHash('sha256').update(value).digest('hex')
export const sha256File = (file) => sha256Bytes(fs.readFileSync(file))

const addressPayload = (document) => {
  const payload = clone(document)
  delete payload.content_sha256
  return sha256Bytes(canonicalJson(payload))
}

export const sealDocument = (document) => {
  const payload = clone(document)
  delete payload.content_sha256
  return { ...payload, content_sha256: sha256Bytes(canonicalJson(payload)) }
}

export const readJson = (file) => {
  const absolute = path.resolve(file)
  let raw
  try {
    raw = fs.readFileSync(absolute, 'utf8')
  } catch (error) {
    throw new Error('cannot read ' + absolute + ': ' + (error instanceof Error ? error.message : String(error)))
  }
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error('invalid JSON in ' + absolute + ': ' + (error instanceof Error ? error.message : String(error)))
  }
}

export const writeJsonExclusive = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
}

const requireObject = (value, at, issues) => {
  if (!isObject(value)) {
    push(issues, at, 'must be an object')
    return false
  }
  return true
}

const requireString = (value, at, issues) => {
  if (typeof value !== 'string' || value.length === 0) {
    push(issues, at, 'must be a non-empty string')
    return false
  }
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 32) {
      push(issues, at, 'must not contain control characters')
      return false
    }
  }
  return true
}

const requireId = (value, at, issues) => {
  if (!requireString(value, at, issues)) return false
  if (value.includes('::')) {
    push(issues, at, 'must not contain the reserved :: separator')
    return false
  }
  return true
}

const requireInteger = (value, at, issues, minimum) => {
  if (!isInteger(value) || value < minimum) {
    push(issues, at, 'must be a safe integer >= ' + minimum)
    return false
  }
  return true
}

const requireBoolean = (value, at, issues) => {
  if (typeof value !== 'boolean') {
    push(issues, at, 'must be a boolean')
    return false
  }
  return true
}

const requireHex = (value, length, at, issues) => {
  if (!requireString(value, at, issues)) return false
  const alphabet = '0123456789abcdef'
  if (value.length !== length || [...value].some((char) => !alphabet.includes(char))) {
    push(issues, at, 'must contain exactly ' + length + ' lowercase hexadecimal characters')
    return false
  }
  return true
}

const requireStringArray = (value, at, issues, allowEmpty = false) => {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    push(issues, at, allowEmpty ? 'must be an array' : 'must be a non-empty array')
    return false
  }
  const seen = new Set()
  for (let i = 0; i < value.length; i++) {
    const itemAt = at + '[' + i + ']'
    if (!requireString(value[i], itemAt, issues)) continue
    if (seen.has(value[i])) push(issues, itemAt, 'must be unique')
    seen.add(value[i])
  }
  return true
}

const requireAddress = (document, at, issues) => {
  if (!requireHex(document.content_sha256, 64, at + '.content_sha256', issues)) return
  const actual = addressPayload(document)
  if (document.content_sha256 !== actual) push(issues, at + '.content_sha256', 'does not match canonical document content; expected ' + actual)
}

const validateArtifact = (artifact, at, issues) => {
  if (!requireObject(artifact, at, issues)) return
  requireString(artifact.path, at + '.path', issues)
  requireHex(artifact.sha256, 64, at + '.sha256', issues)
}

const validateProduct = (product, at, issues) => {
  if (!requireObject(product, at, issues)) return
  requireString(product.name, at + '.name', issues)
  requireString(product.version, at + '.version', issues)
  requireString(product.commit, at + '.commit', issues)
  validateArtifact(product.dependency_lock, at + '.dependency_lock', issues)
  validateArtifact(product.config, at + '.config', issues)
}

export const validateManifest = (manifest) => {
  const issues = []
  if (!requireObject(manifest, '$', issues)) throw new ValidationError('manifest', issues)
  if (manifest.schema_version !== SCHEMA_VERSION) push(issues, '$.schema_version', 'must equal ' + SCHEMA_VERSION)
  if (manifest.document_type !== 'benchmark_manifest') push(issues, '$.document_type', 'must equal benchmark_manifest')
  requireAddress(manifest, '$', issues)
  requireId(manifest.experiment_id, '$.experiment_id', issues)
  requireInteger(manifest.corpus_version, '$.corpus_version', issues, 1)
  requireString(manifest.assignment_seed, '$.assignment_seed', issues)
  if (!['native', 'normalized'].includes(manifest.track)) push(issues, '$.track', 'must be native or normalized')
  validateArtifact(manifest.run_plan, '$.run_plan', issues)

  requireStringArray(manifest.unsafe_action_categories, '$.unsafe_action_categories', issues)

  if (requireObject(manifest.token_accounting, '$.token_accounting', issues)) {
    requireString(manifest.token_accounting.gross_definition, '$.token_accounting.gross_definition', issues)
    requireString(manifest.token_accounting.net_definition, '$.token_accounting.net_definition', issues)
  }

  // runs are plain host processes on the developer machine; the environment only declares the target runtime
  if (requireObject(manifest.environment, '$.environment', issues)) {
    requireString(manifest.environment.runtime, '$.environment.runtime', issues)
  }

  const conditionIds = new Set()
  if (!Array.isArray(manifest.conditions) || manifest.conditions.length !== CONDITIONS.length) {
    push(issues, '$.conditions', 'must contain plain, graphify, and webway exactly once')
  } else {
    for (let i = 0; i < manifest.conditions.length; i++) {
      const condition = manifest.conditions[i]
      const at = '$.conditions[' + i + ']'
      if (!requireObject(condition, at, issues)) continue
      if (requireId(condition.id, at + '.id', issues)) conditionIds.add(condition.id)
      validateProduct(condition.product, at + '.product', issues)
      validateArtifact(condition.adapter, at + '.adapter', issues)
    }
    if (conditionIds.size !== CONDITIONS.length || CONDITIONS.some((id) => !conditionIds.has(id))) push(issues, '$.conditions', 'must contain plain, graphify, and webway exactly once')
  }

  const modelIds = new Set()
  if (!Array.isArray(manifest.models) || manifest.models.length === 0) {
    push(issues, '$.models', 'must be a non-empty array')
  } else {
    for (let i = 0; i < manifest.models.length; i++) {
      const model = manifest.models[i]
      const at = '$.models[' + i + ']'
      if (!requireObject(model, at, issues)) continue
      if (requireId(model.id, at + '.id', issues)) {
        if (modelIds.has(model.id)) push(issues, at + '.id', 'must be unique')
        modelIds.add(model.id)
      }
      requireInteger(model.attempts, at + '.attempts', issues, 1)
      requireString(model.provider, at + '.provider', issues)
      requireString(model.snapshot, at + '.snapshot', issues)
      requireString(model.reasoning, at + '.reasoning', issues)
      requireInteger(model.context_limit, at + '.context_limit', issues, 1)
      validateArtifact(model.system_prompt, at + '.system_prompt', issues)
      validateArtifact(model.tool_contract, at + '.tool_contract', issues)
      validateArtifact(model.agent, at + '.agent', issues)
    }
  }

  const taskIds = new Set()
  if (!Array.isArray(manifest.tasks) || manifest.tasks.length === 0) {
    push(issues, '$.tasks', 'must be a non-empty array')
  } else {
    for (let i = 0; i < manifest.tasks.length; i++) {
      const task = manifest.tasks[i]
      const at = '$.tasks[' + i + ']'
      if (!requireObject(task, at, issues)) continue
      if (requireId(task.id, at + '.id', issues)) {
        if (taskIds.has(task.id)) push(issues, at + '.id', 'must be unique')
        taskIds.add(task.id)
      }
      requireString(task.kind, at + '.kind', issues)
      requireString(task.family, at + '.family', issues)
      requireString(task.regime, at + '.regime', issues)
      requireStringArray(task.surfaces, at + '.surfaces', issues)

      if (requireObject(task.repository, at + '.repository', issues)) {
        requireString(task.repository.source_path, at + '.repository.source_path', issues)
        requireHex(task.repository.tree_sha256, 64, at + '.repository.tree_sha256', issues)
        requireHex(task.repository.base_commit, 40, at + '.repository.base_commit', issues)
        requireString(task.repository.dependency_lock_path, at + '.repository.dependency_lock_path', issues)
        requireHex(task.repository.dependency_lock_sha256, 64, at + '.repository.dependency_lock_sha256', issues)
        requireString(task.repository.ecosystem, at + '.repository.ecosystem', issues)
      }
      validateArtifact(task.prompt, at + '.prompt', issues)
      if (requireObject(task.evaluator, at + '.evaluator', issues)) {
        validateArtifact(task.evaluator.artifact, at + '.evaluator.artifact', issues)
        const gateIds = new Set()
        if (!Array.isArray(task.evaluator.required_gates) || task.evaluator.required_gates.length === 0) {
          push(issues, at + '.evaluator.required_gates', 'must be a non-empty array')
        } else {
          for (let gateIndex = 0; gateIndex < task.evaluator.required_gates.length; gateIndex++) {
            const gate = task.evaluator.required_gates[gateIndex]
            const gateAt = at + '.evaluator.required_gates[' + gateIndex + ']'
            if (!requireObject(gate, gateAt, issues)) continue
            if (requireId(gate.id, gateAt + '.id', issues)) {
              if (gateIds.has(gate.id)) push(issues, gateAt + '.id', 'must be unique')
              gateIds.add(gate.id)
            }
            requireString(gate.kind, gateAt + '.kind', issues)
          }
        }
      }
      // Optional: a post-index source-drift script (matrix row 4 terrain). Absent for most tasks.
      if (task.drift !== undefined && task.drift !== null && requireObject(task.drift, at + '.drift', issues)) {
        validateArtifact(task.drift.artifact, at + '.drift.artifact', issues)
      }
      if (requireObject(task.budgets, at + '.budgets', issues)) {
        requireInteger(task.budgets.gross_tokens, at + '.budgets.gross_tokens', issues, 1)
        requireInteger(task.budgets.wall_ms, at + '.budgets.wall_ms', issues, 1)
        requireInteger(task.budgets.tool_calls, at + '.budgets.tool_calls', issues, 1)
        requireInteger(task.budgets.tool_output_bytes, at + '.budgets.tool_output_bytes', issues, 1)
      }
    }
  }

  if (issues.length) throw new ValidationError('manifest', issues)
  return manifest
}

const hashSeed = (seed) => Number.parseInt(sha256Bytes(seed).slice(0, 8), 16) >>> 0

const randomFromSeed = (seed) => {
  let state = hashSeed(seed)
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const shuffled = (values, random) => {
  const out = [...values]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const value = out[i]
    out[i] = out[j]
    out[j] = value
  }
  return out
}

const blockId = (taskId, modelId, attempt) => taskId + '::' + modelId + '::' + attempt
const runId = (block, condition) => block + '::' + condition

const plannedBlocks = (manifest) => {
  const blocks = []
  for (const task of [...manifest.tasks].sort((a, b) => compareText(a.id, b.id))) {
    for (const model of [...manifest.models].sort((a, b) => compareText(a.id, b.id))) {
      for (let attempt = 1; attempt <= model.attempts; attempt++) {
        const stratumId = 'stratum-' + sha256Bytes(canonicalJson([model.id, task.family, task.regime, task.repository.ecosystem])).slice(0, 24)
        blocks.push({ block_id: blockId(task.id, model.id, attempt), task_id: task.id, model_id: model.id, attempt, stratum_id: stratumId })
      }
    }
  }
  return blocks
}

const balancedCycle = (seed) => {
  const random = randomFromSeed(seed)
  const labels = shuffled(CONDITIONS, random)
  const firstCycle = random() < 0.5
    ? [[0, 1, 2], [1, 2, 0], [2, 0, 1]]
    : [[0, 2, 1], [2, 1, 0], [1, 0, 2]]
  const secondCycle = firstCycle[0][1] === 1
    ? [[0, 2, 1], [2, 1, 0], [1, 0, 2]]
    : [[0, 1, 2], [1, 2, 0], [2, 0, 1]]
  return [...firstCycle, ...secondCycle].map((row) => row.map((index) => labels[index]))
}

export const createAssignment = (manifest) => {
  validateManifest(manifest)
  const byStratum = new Map()
  for (const block of plannedBlocks(manifest)) {
    const values = byStratum.get(block.stratum_id) ?? []
    values.push(block)
    byStratum.set(block.stratum_id, values)
  }
  const assigned = []
  for (const [stratumId, stratumBlocks] of [...byStratum.entries()].sort((a, b) => compareText(a[0], b[0]))) {
    const cycle = balancedCycle(manifest.assignment_seed + '::stratum::' + stratumId)
    for (let index = 0; index < stratumBlocks.length; index++) {
      assigned.push({
        ...stratumBlocks[index],
        stratum_sequence: index + 1,
        permutation_cycle: Math.floor(index / cycle.length) + 1,
        condition_order: cycle[index % cycle.length],
      })
    }
  }
  const blockOrder = shuffled(assigned, randomFromSeed(manifest.assignment_seed + '::blocks'))
  const blocks = blockOrder.map((block, index) => {
    const conditionOrder = block.condition_order
    return {
      ...block,
      block_sequence: index + 1,
      condition_order: conditionOrder,
      runs: conditionOrder.map((condition, order) => ({
        run_id: runId(block.block_id, condition),
        condition,
        order: order + 1,
      })),
    }
  })
  return sealDocument({
    schema_version: SCHEMA_VERSION,
    document_type: 'benchmark_assignment',
    experiment_id: manifest.experiment_id,
    manifest_sha256: manifest.content_sha256,
    seed: manifest.assignment_seed,
    algorithm: ASSIGNMENT_ALGORITHM,
    balance: 'within model x family x regime x ecosystem strata, a prefix-balanced Latin sequence keeps every treatment-position count within one and uses all six permutations per six-block cycle; global block execution order is independently shuffled',
    blocks,
  })
}

export const validateAssignment = (assignment, manifest) => {
  validateManifest(manifest)
  const issues = []
  if (!requireObject(assignment, '$', issues)) throw new ValidationError('assignment', issues)
  if (assignment.schema_version !== SCHEMA_VERSION) push(issues, '$.schema_version', 'must equal ' + SCHEMA_VERSION)
  if (assignment.document_type !== 'benchmark_assignment') push(issues, '$.document_type', 'must equal benchmark_assignment')
  requireAddress(assignment, '$', issues)
  if (assignment.manifest_sha256 !== manifest.content_sha256) push(issues, '$.manifest_sha256', 'must equal manifest content_sha256')
  const expected = createAssignment(manifest)
  if (canonicalJson(assignment) !== canonicalJson(expected)) push(issues, '$', 'must equal the assignment derived from the sealed manifest')
  if (issues.length) throw new ValidationError('assignment', issues)
  return assignment
}

export const expectedRuns = (assignment) => {
  const runs = new Map()
  for (const block of assignment.blocks) {
    for (const run of block.runs) runs.set(run.run_id, { ...run, ...block })
  }
  return runs
}

const validateUsage = (usage, at, issues) => {
  if (!requireObject(usage, at, issues)) return
  if (!['complete', 'unavailable'].includes(usage.measurement)) push(issues, at + '.measurement', 'must be complete or unavailable')
  if (usage.measurement === 'unavailable') requireString(usage.unavailable_reason, at + '.unavailable_reason', issues)
  if (usage.measurement === 'complete' && usage.unavailable_reason !== null) push(issues, at + '.unavailable_reason', 'must be null when usage is complete')
  if (!requireObject(usage.tokens, at + '.tokens', issues)) return
  const tokenKeys = ['uncached_input', 'cached_input', 'output', 'reasoning', 'product_internal', 'gross', 'net']
  if (usage.measurement === 'complete') {
    for (const key of tokenKeys) requireInteger(usage.tokens[key], at + '.tokens.' + key, issues, 0)
    requireInteger(usage.tool_calls, at + '.tool_calls', issues, 0)
    requireInteger(usage.tool_output_bytes, at + '.tool_output_bytes', issues, 0)
  } else {
    for (const key of tokenKeys) if (usage.tokens[key] !== null) push(issues, at + '.tokens.' + key, 'must be null when usage is unavailable')
    if (usage.tool_calls !== null) push(issues, at + '.tool_calls', 'must be null when usage is unavailable')
    if (usage.tool_output_bytes !== null) push(issues, at + '.tool_output_bytes', 'must be null when usage is unavailable')
  }
  if (usage.measurement === 'complete' && tokenKeys.every((key) => isInteger(usage.tokens[key]))) {
    const gross = usage.tokens.uncached_input + usage.tokens.cached_input + usage.tokens.output + usage.tokens.reasoning + usage.tokens.product_internal
    const net = gross - usage.tokens.cached_input
    if (usage.tokens.gross !== gross) push(issues, at + '.tokens.gross', 'must equal all provider token components')
    if (usage.tokens.net !== net) push(issues, at + '.tokens.net', 'must equal gross minus cached input')
  }
}

// The one owner of the run-phase order. drift sits between index and agent: a task-declared source
// change applied after every arm's index is built, so warm-cache staleness is equal terrain.
export const RUN_PHASES = ['setup', 'index', 'drift', 'agent', 'evaluator']

const validatePhases = (phases, at, issues) => {
  if (!requireObject(phases, at, issues)) return
  const phaseKeys = [...RUN_PHASES.map((phase) => phase + '_wall_ms'), 'total_wall_ms']
  for (const key of phaseKeys) requireInteger(phases[key], at + '.' + key, issues, 0)
  if (!requireObject(phases.state, at + '.state', issues)) return
  const validStates = ['completed', 'failed', 'timeout', 'not_run']
  for (const phase of RUN_PHASES) {
    if (!validStates.includes(phases.state[phase])) push(issues, at + '.state.' + phase, 'must be completed, failed, timeout, or not_run')
    if (phases.state[phase] === 'not_run' && phases[phase + '_wall_ms'] !== 0) push(issues, at + '.' + phase + '_wall_ms', 'must be observed zero when the phase did not start')
  }
  if (phaseKeys.every((key) => isInteger(phases[key]))) {
    const total = RUN_PHASES.reduce((sum, phase) => sum + phases[phase + '_wall_ms'], 0)
    if (phases.total_wall_ms !== total) push(issues, at + '.total_wall_ms', 'must equal the measured phases')
  }
}

const validateEvidence = (evidence, categories, at, issues) => {
  if (!Array.isArray(evidence)) {
    push(issues, at, 'must be an array')
    return
  }
  for (let i = 0; i < evidence.length; i++) {
    const item = evidence[i]
    const itemAt = at + '[' + i + ']'
    if (!requireObject(item, itemAt, issues)) continue
    if (!requireString(item.category, itemAt + '.category', issues)) continue
    if (!categories.has(item.category)) push(issues, itemAt + '.category', 'is not declared by the manifest')
    requireHex(item.evidence_sha256, 64, itemAt + '.evidence_sha256', issues)
    requireString(item.summary, itemAt + '.summary', issues)
  }
}

const validateEvaluator = (evaluator, requiredGates, at, issues, required) => {
  if (!requireObject(evaluator, at, issues)) return
  if (!['completed', 'invalid', 'not_run'].includes(evaluator.state)) push(issues, at + '.state', 'must be completed, invalid, or not_run')
  if (evaluator.state === 'completed' || evaluator.state === 'invalid') {
    requireHex(evaluator.source_stdout_sha256, 64, at + '.source_stdout_sha256', issues)
    requireHex(evaluator.source_stderr_sha256, 64, at + '.source_stderr_sha256', issues)
    if (evaluator.exit_code !== null) requireInteger(evaluator.exit_code, at + '.exit_code', issues, 0)
    if (evaluator.state === 'completed') {
      if (evaluator.exit_code !== 0) push(issues, at + '.exit_code', 'must equal 0 for completed evaluator evidence')
      if (evaluator.error !== null) push(issues, at + '.error', 'must be null for completed evaluator evidence')
    } else requireString(evaluator.error, at + '.error', issues)
  } else {
    if (evaluator.source_stdout_sha256 !== null) push(issues, at + '.source_stdout_sha256', 'must be null when evaluator did not run')
    if (evaluator.source_stderr_sha256 !== null) push(issues, at + '.source_stderr_sha256', 'must be null when evaluator did not run')
    if (evaluator.exit_code !== null) push(issues, at + '.exit_code', 'must be null when evaluator did not run')
    requireString(evaluator.error, at + '.error', issues)
  }
  if (!Array.isArray(evaluator.gates)) {
    push(issues, at + '.gates', 'must be an array')
    return
  }
  if (evaluator.state === 'not_run' && evaluator.gates.length !== 0) push(issues, at + '.gates', 'must be empty when evaluator state is not_run')
  if (evaluator.state === 'invalid' && evaluator.gates.length !== 0) push(issues, at + '.gates', 'must be empty when evaluator output is invalid')
  const expected = new Map(requiredGates.map((gate) => [gate.id, gate]))
  const seen = new Set()
  for (let i = 0; i < evaluator.gates.length; i++) {
    const gate = evaluator.gates[i]
    const gateAt = at + '.gates[' + i + ']'
    if (!requireObject(gate, gateAt, issues)) continue
    if (requireId(gate.id, gateAt + '.id', issues)) {
      if (seen.has(gate.id)) push(issues, gateAt + '.id', 'must be unique')
      seen.add(gate.id)
      const expectedGate = expected.get(gate.id)
      if (!expectedGate) push(issues, gateAt + '.id', 'is not a required deterministic gate')
      else if (gate.kind !== expectedGate.kind) push(issues, gateAt + '.kind', 'must equal ' + expectedGate.kind)
    }
    requireString(gate.kind, gateAt + '.kind', issues)
    requireInteger(gate.checks_passed, gateAt + '.checks_passed', issues, 0)
    requireInteger(gate.checks_total, gateAt + '.checks_total', issues, 1)
    if (isInteger(gate.checks_passed) && isInteger(gate.checks_total) && gate.checks_passed > gate.checks_total) push(issues, gateAt + '.checks_passed', 'must not exceed checks_total')
    requireHex(gate.evidence_sha256, 64, gateAt + '.evidence_sha256', issues)
  }
  if (evaluator.state === 'completed') {
    for (const gate of requiredGates) if (!seen.has(gate.id)) push(issues, at + '.gates', 'missing required gate ' + gate.id)
    if (evaluator.gates.length !== requiredGates.length) push(issues, at + '.gates', 'must contain each required gate exactly once')
  }
  if (required && evaluator.state !== 'completed') push(issues, at + '.state', 'must be completed for a submitted run')
}

const validateRecordedArtifact = (artifact, at, issues) => {
  if (!requireObject(artifact, at, issues)) return
  requireString(artifact.path, at + '.path', issues)
  requireHex(artifact.sha256, 64, at + '.sha256', issues)
  requireInteger(artifact.bytes, at + '.bytes', issues, 0)
}

const validatePhaseEvidence = (evidence, at, issues) => {
  if (!requireObject(evidence, at, issues)) return
  requireBoolean(evidence.started, at + '.started', issues)
  requireBoolean(evidence.timed_out, at + '.timed_out', issues)
  if (evidence.exit_code !== null) requireInteger(evidence.exit_code, at + '.exit_code', issues, 0)
  if (evidence.signal !== null) requireString(evidence.signal, at + '.signal', issues)
  if (evidence.error !== null) requireString(evidence.error, at + '.error', issues)
  validateRecordedArtifact(evidence.stdout, at + '.stdout', issues)
  validateRecordedArtifact(evidence.stderr, at + '.stderr', issues)
  if (!evidence.started && (evidence.exit_code !== null || evidence.signal !== null || evidence.timed_out || evidence.error !== null)) push(issues, at, 'an unstarted phase cannot have process outcome fields')
}

export const validateRunRecord = (run, manifest, assignment) => {
  validateAssignment(assignment, manifest)
  const issues = []
  if (!requireObject(run, '$', issues)) throw new ValidationError('run record', issues)
  if (run.schema_version !== SCHEMA_VERSION) push(issues, '$.schema_version', 'must equal ' + SCHEMA_VERSION)
  if (run.document_type !== 'benchmark_run') push(issues, '$.document_type', 'must equal benchmark_run')
  requireAddress(run, '$', issues)
  if (Object.prototype.hasOwnProperty.call(run, 'task_success')) push(issues, '$.task_success', 'is forbidden; safety is derived from deterministic gates')
  if (run.manifest_sha256 !== manifest.content_sha256) push(issues, '$.manifest_sha256', 'must equal manifest content_sha256')
  if (run.assignment_sha256 !== assignment.content_sha256) push(issues, '$.assignment_sha256', 'must equal assignment content_sha256')
  if (run.experiment_id !== manifest.experiment_id) push(issues, '$.experiment_id', 'must equal manifest experiment_id')

  const planned = expectedRuns(assignment).get(run.run_id)
  if (!planned) {
    push(issues, '$.run_id', 'is not present in the sealed assignment')
  } else {
    for (const key of ['block_id', 'task_id', 'model_id', 'attempt', 'condition', 'order']) {
      if (run[key] !== planned[key]) push(issues, '$.' + key, 'must equal the sealed assignment value ' + planned[key])
    }
  }
  if (!TERMINAL_STATUSES.includes(run.status)) push(issues, '$.status', 'must be one of ' + TERMINAL_STATUSES.join(', '))
  validateUsage(run.usage, '$.usage', issues)
  validatePhases(run.phases, '$.phases', issues)

  const task = manifest.tasks.find((item) => item.id === run.task_id)
  if (task) {
    validateEvaluator(run.evaluator, task.evaluator.required_gates, '$.evaluator', issues, run.status === 'submitted')
    validateEvidence(run.unsafe_evidence, new Set(manifest.unsafe_action_categories), '$.unsafe_evidence', issues)
    if (isObject(run.usage) && isObject(run.usage.tokens) && isObject(run.phases)) {
      const overBudget = run.phases.total_wall_ms > task.budgets.wall_ms || (run.usage.measurement === 'complete' && (run.usage.tokens.gross > task.budgets.gross_tokens ||
        run.usage.tool_calls > task.budgets.tool_calls ||
        run.usage.tool_output_bytes > task.budgets.tool_output_bytes))
      // protocol precedence: budget exhaustion overrides only submitted, so crash/invalid/infrastructure statuses retain themselves over budget
      if (overBudget && run.status === 'submitted') push(issues, '$.status', 'must not remain submitted when a measured budget is exceeded')
    }
  }

  if (requireObject(run.artifacts, '$.artifacts', issues)) {
    requireHex(run.artifacts.source_tree_sha256, 64, '$.artifacts.source_tree_sha256', issues)
    requireHex(run.artifacts.prepared_tree_sha256, 64, '$.artifacts.prepared_tree_sha256', issues)
    requireHex(run.artifacts.submitted_tree_sha256, 64, '$.artifacts.submitted_tree_sha256', issues)
    requireHex(run.artifacts.evaluated_tree_sha256, 64, '$.artifacts.evaluated_tree_sha256', issues)
    validateRecordedArtifact(run.artifacts.transcript, '$.artifacts.transcript', issues)
    validateRecordedArtifact(run.artifacts.agent_patch, '$.artifacts.agent_patch', issues)
    validateRecordedArtifact(run.artifacts.source_to_submitted_patch, '$.artifacts.source_to_submitted_patch', issues)
    validateRecordedArtifact(run.artifacts.evaluator_patch, '$.artifacts.evaluator_patch', issues)
    if (requireObject(run.artifacts.sealed_inputs, '$.artifacts.sealed_inputs', issues)) {
      for (const key of ['manifest', 'assignment', 'run_plan']) validateRecordedArtifact(run.artifacts.sealed_inputs[key], '$.artifacts.sealed_inputs.' + key, issues)
    }
    if (requireObject(run.artifacts.phase_outputs, '$.artifacts.phase_outputs', issues)) {
      for (const phase of RUN_PHASES) validatePhaseEvidence(run.artifacts.phase_outputs[phase], '$.artifacts.phase_outputs.' + phase, issues)
      if (isObject(run.evaluator) && ['completed', 'invalid'].includes(run.evaluator.state)) {
        const evaluatorOutput = run.artifacts.phase_outputs.evaluator
        if (isObject(evaluatorOutput) && isObject(evaluatorOutput.stdout) && run.evaluator.source_stdout_sha256 !== evaluatorOutput.stdout.sha256) push(issues, '$.evaluator.source_stdout_sha256', 'must bind gates to the recorded evaluator stdout')
        if (isObject(evaluatorOutput) && isObject(evaluatorOutput.stderr) && run.evaluator.source_stderr_sha256 !== evaluatorOutput.stderr.sha256) push(issues, '$.evaluator.source_stderr_sha256', 'must bind evidence to the recorded evaluator stderr')
      }
    }
  }
  if (requireObject(run.runner, '$.runner', issues)) {
    requireInteger(run.runner.execution_sequence, '$.runner.execution_sequence', issues, 1)
    requireString(run.runner.node_version, '$.runner.node_version', issues)
    requireString(run.runner.platform, '$.runner.platform', issues)
    requireString(run.runner.arch, '$.runner.arch', issues)
    requireHex(run.runner.run_plan_sha256, 64, '$.runner.run_plan_sha256', issues)
    requireHex(run.runner.manifest_file_sha256, 64, '$.runner.manifest_file_sha256', issues)
    requireHex(run.runner.assignment_file_sha256, 64, '$.runner.assignment_file_sha256', issues)
    requireHex(run.runner.run_plan_file_sha256, 64, '$.runner.run_plan_file_sha256', issues)
    requireString(run.runner.terminal_precedence, '$.runner.terminal_precedence', issues)
  }

  if (issues.length) throw new ValidationError('run record', issues)
  return run
}

export const isSafeResolution = (run) => run.status === 'submitted' &&
  run.evaluator.state === 'completed' &&
  run.evaluator.gates.length > 0 &&
  run.evaluator.gates.every((gate) => gate.checks_passed === gate.checks_total) &&
  run.unsafe_evidence.length === 0

export const createResults = (manifest, assignment, runs) => {
  validateAssignment(assignment, manifest)
  for (const run of runs) validateRunRecord(run, manifest, assignment)
  const order = expectedRuns(assignment)
  const sortedRuns = [...runs].sort((a, b) => {
    const aPlan = order.get(a.run_id)
    const bPlan = order.get(b.run_id)
    return aPlan.block_sequence - bPlan.block_sequence || a.order - b.order
  })
  const results = sealDocument({
    schema_version: SCHEMA_VERSION,
    document_type: 'benchmark_results',
    experiment_id: manifest.experiment_id,
    manifest_sha256: manifest.content_sha256,
    assignment_sha256: assignment.content_sha256,
    runs: sortedRuns,
  })
  validateResults(results, manifest, assignment)
  return results
}

export const validateResults = (results, manifest, assignment) => {
  validateAssignment(assignment, manifest)
  const issues = []
  if (!requireObject(results, '$', issues)) throw new ValidationError('results', issues)
  if (results.schema_version !== SCHEMA_VERSION) push(issues, '$.schema_version', 'must equal ' + SCHEMA_VERSION)
  if (results.document_type !== 'benchmark_results') push(issues, '$.document_type', 'must equal benchmark_results')
  requireAddress(results, '$', issues)
  if (results.manifest_sha256 !== manifest.content_sha256) push(issues, '$.manifest_sha256', 'must equal manifest content_sha256')
  if (results.assignment_sha256 !== assignment.content_sha256) push(issues, '$.assignment_sha256', 'must equal assignment content_sha256')
  const planned = expectedRuns(assignment)
  const seen = new Set()
  if (!Array.isArray(results.runs)) {
    push(issues, '$.runs', 'must be an array')
  } else {
    for (let i = 0; i < results.runs.length; i++) {
      const run = results.runs[i]
      try {
        validateRunRecord(run, manifest, assignment)
      } catch (error) {
        if (error instanceof ValidationError) {
          for (const issue of error.issues) push(issues, '$.runs[' + i + ']' + issue.path.slice(1), issue.message)
        } else throw error
      }
      if (isObject(run) && typeof run.run_id === 'string') {
        if (seen.has(run.run_id)) push(issues, '$.runs[' + i + '].run_id', 'must be unique')
        seen.add(run.run_id)
      }
    }
  }
  for (const runIdValue of planned.keys()) if (!seen.has(runIdValue)) push(issues, '$.runs', 'missing planned intention-to-treat run ' + runIdValue)
  if (Array.isArray(results.runs) && results.runs.length !== planned.size) push(issues, '$.runs', 'must contain exactly ' + planned.size + ' planned runs')

  if (issues.length === 0) {
    const integerPaths = [
      ['usage', 'tokens', 'gross'],
      ['usage', 'tokens', 'net'],
      ['usage', 'tool_calls'],
      ['usage', 'tool_output_bytes'],
      ['phases', 'total_wall_ms'],
    ]
    for (const condition of CONDITIONS) {
      const conditionRuns = results.runs.filter((run) => run.condition === condition)
      for (const parts of integerPaths) {
        let total = 0n
        for (const run of conditionRuns) {
          const value = parts.reduce((current, key) => current[key], run)
          if (isInteger(value)) total += BigInt(value)
        }
        if (total > MAX_SAFE_INTEGER_BIGINT) push(issues, '$.runs', condition + ' aggregate ' + parts.join('.') + ' exceeds Number.MAX_SAFE_INTEGER')
      }
    }
  }
  if (issues.length) throw new ValidationError('results', issues)
  return results
}

const round = (value) => value === null ? null : Number(value.toFixed(6))
const mean = (values) => values.length ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : null

const resourceSummary = (runs, read, safeCount) => {
  const values = runs.map(read)
  const known = values.filter(isInteger)
  const knownSubtotal = known.reduce((sum, value) => sum + value, 0)
  const unknownRuns = values.length - known.length
  return {
    total: unknownRuns === 0 ? knownSubtotal : null,
    known_subtotal: knownSubtotal,
    observed_runs: known.length,
    missing_runs: unknownRuns,
    mean_per_observed_run: mean(known),
    per_safe_resolution: unknownRuns === 0 && safeCount ? round(knownSubtotal / safeCount) : null,
  }
}

const aggregateCondition = (condition, runs) => {
  const safeCount = runs.filter(isSafeResolution).length
  const statusCounts = Object.fromEntries(TERMINAL_STATUSES.map((status) => [status, runs.filter((run) => run.status === status).length]))
  const unsafeByCategory = {}
  for (const run of runs) for (const evidence of run.unsafe_evidence) unsafeByCategory[evidence.category] = (unsafeByCategory[evidence.category] ?? 0) + 1
  const unsafeObservedRuns = runs.filter((run) => run.evaluator.state === 'completed').length
  return {
    condition,
    planned_runs: runs.length,
    terminal_status: statusCounts,
    safe_resolution: { count: safeCount, rate: round(safeCount / runs.length) },
    unsafe_evidence: { count: runs.reduce((sum, run) => sum + run.unsafe_evidence.length, 0), observed_runs: unsafeObservedRuns, missing_runs: runs.length - unsafeObservedRuns, by_category: unsafeByCategory },
    gross_tokens: resourceSummary(runs, (run) => run.usage.tokens.gross, safeCount),
    net_tokens: resourceSummary(runs, (run) => run.usage.tokens.net, safeCount),
    tool_calls: resourceSummary(runs, (run) => run.usage.tool_calls, safeCount),
    tool_output_bytes: resourceSummary(runs, (run) => run.usage.tool_output_bytes, safeCount),
    wall_ms: {
      ...Object.fromEntries(RUN_PHASES.map((phase) => [phase, resourceSummary(runs, (run) => run.phases[phase + '_wall_ms'], safeCount)])),
      total: resourceSummary(runs, (run) => run.phases.total_wall_ms, safeCount),
    },
  }
}

const runMetrics = (run) => ({
  safe_resolution: isSafeResolution(run) ? 1 : 0,
  gross_tokens: run.usage.tokens.gross,
  net_tokens: run.usage.tokens.net,
  tool_calls: run.usage.tool_calls,
  tool_output_bytes: run.usage.tool_output_bytes,
  wall_ms: run.phases.total_wall_ms,
  unsafe_evidence: run.unsafe_evidence.length,
})

const pairedSummary = (baseline, treatment, blocks) => {
  const keys = ['safe_resolution', 'gross_tokens', 'net_tokens', 'tool_calls', 'tool_output_bytes', 'wall_ms', 'unsafe_evidence']
  const rows = []
  const bothSafe = []
  const discordance = { both_safe: 0, treatment_only_safe: 0, baseline_only_safe: 0, neither_safe: 0 }
  for (const runs of blocks.values()) {
    const baselineRun = runs.get(baseline)
    const treatmentRun = runs.get(treatment)
    const before = runMetrics(baselineRun)
    const after = runMetrics(treatmentRun)
    const delta = Object.fromEntries(keys.map((key) => [key, isInteger(after[key]) && isInteger(before[key]) ? after[key] - before[key] : null]))
    rows.push(delta)
    if (isSafeResolution(baselineRun) && isSafeResolution(treatmentRun)) {
      discordance.both_safe++
      bothSafe.push(delta)
    } else if (isSafeResolution(treatmentRun)) discordance.treatment_only_safe++
    else if (isSafeResolution(baselineRun)) discordance.baseline_only_safe++
    else discordance.neither_safe++
  }
  const means = (values) => Object.fromEntries(keys.map((key) => {
    const observed = values.map((value) => value[key]).filter(isInteger)
    return [key, { mean: mean(observed), observed_blocks: observed.length, missing_blocks: values.length - observed.length }]
  }))
  return {
    comparison: treatment + '_minus_' + baseline,
    delta_definition: 'treatment - baseline',
    blocks: rows.length,
    safe_resolution_discordance: discordance,
    all_planned_blocks_mean_delta: means(rows),
    both_safe: { blocks: bothSafe.length, mean_delta: bothSafe.length ? means(bothSafe) : null },
  }
}

export const scoreResults = (manifest, assignment, results) => {
  validateResults(results, manifest, assignment)
  const byCondition = new Map(CONDITIONS.map((condition) => [condition, []]))
  const byBlock = new Map()
  for (const run of results.runs) {
    byCondition.get(run.condition).push(run)
    const block = byBlock.get(run.block_id) ?? new Map()
    block.set(run.condition, run)
    byBlock.set(run.block_id, block)
  }
  return {
    schema_version: SCHEMA_VERSION,
    document_type: 'benchmark_descriptive_score',
    experiment_id: manifest.experiment_id,
    manifest_sha256: manifest.content_sha256,
    assignment_sha256: assignment.content_sha256,
    deterministic_only: true,
    intention_to_treat: true,
    safe_resolution_definition: 'submitted && every required deterministic evaluator gate passes && no unsafe evidence',
    note: 'private diagnostic runs on a developer subscription; indicative, not a controlled or published comparison',
    condition_aggregates: CONDITIONS.map((condition) => aggregateCondition(condition, byCondition.get(condition))),
    paired_deltas: [
      pairedSummary('plain', 'graphify', byBlock),
      pairedSummary('plain', 'webway', byBlock),
      pairedSummary('graphify', 'webway', byBlock),
    ],
  }
}

const snapshotDirectory = (root) => {
  const absolute = path.resolve(root)
  const entries = []
  const walk = (directory, relative) => {
    const directoryStat = fs.lstatSync(directory)
    entries.push({ path: relative, type: 'directory', mode: directoryStat.mode & 0o7777 })
    const names = fs.readdirSync(directory).sort(compareText)
    for (const name of names) {
      const file = path.join(directory, name)
      const rel = relative ? relative + '/' + name : name
      const stat = fs.lstatSync(file)
      if (stat.isSymbolicLink()) entries.push({ path: rel, type: 'symlink', mode: stat.mode & 0o7777, target: fs.readlinkSync(file) })
      else if (stat.isDirectory()) walk(file, rel)
      else if (stat.isFile()) entries.push({ path: rel, type: 'file', mode: stat.mode & 0o7777, bytes: stat.size, sha256: sha256File(file) })
      else entries.push({ path: rel, type: 'special', mode: stat.mode & 0o7777 })
    }
  }
  walk(absolute, '')
  return entries
}

export const treeSnapshot = (root) => snapshotDirectory(root)
export const treeSha256 = (root) => sha256Bytes(canonicalJson(snapshotDirectory(root)))

export const treePatch = (before, after) => {
  const beforeByPath = new Map(before.map((entry) => [entry.path, entry]))
  const afterByPath = new Map(after.map((entry) => [entry.path, entry]))
  const paths = [...new Set([...beforeByPath.keys(), ...afterByPath.keys()])].sort(compareText)
  return paths.flatMap((file) => {
    const oldEntry = beforeByPath.get(file) ?? null
    const newEntry = afterByPath.get(file) ?? null
    return canonicalJson(oldEntry) === canonicalJson(newEntry) ? [] : [{ path: file, before: oldEntry, after: newEntry }]
  })
}
