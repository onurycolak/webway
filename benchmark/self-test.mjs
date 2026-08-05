#!/usr/bin/env node
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  CONDITIONS,
  ValidationError,
  canonicalJson,
  createAssignment,
  isSafeResolution,
  readJson,
  scoreResults,
  sealDocument,
  sha256File,
  treeSha256,
  validateManifest,
  validateRunRecord,
  writeJsonExclusive,
} from './core.mjs'
import { collectVerifiedResults, executeRun, validateRunPlan } from './runner.mjs'

const TASK_IDS = ['success', 'agent-crash', 'timeout', 'unsafe', 'terminal-status', 'infrastructure', 'over-budget-crash', 'spawn-failure', 'symlink-crash', 'daemon', 'ratelimit']

// every assertion goes through these wrappers so the reported total is measured, never a hardcoded literal
let checkCount = 0
const counted = (fn) => (...args) => {
  checkCount += 1
  return fn(...args)
}
const check = { ok: counted(assert.ok), equal: counted(assert.equal), throws: counted(assert.throws) }

const put = (root, relative, content, mode) => {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  if (mode !== undefined) fs.chmodSync(file, mode)
  return file
}

const stubSource = () => [
  "import * as crypto from 'node:crypto'",
  "import * as fs from 'node:fs'",
  "import * as path from 'node:path'",
  "import { spawn } from 'node:child_process'",
  "const phase = process.argv[3]",
  "const task = process.env.BENCHMARK_TASK_ID",
  "const condition = process.env.BENCHMARK_CONDITION",
  "const hash = (value) => crypto.createHash('sha256').update(value).digest('hex')",
  "if (phase === 'setup') {",
  "  process.stdout.write(JSON.stringify({ product: { name: condition === 'plain' ? 'ordinary-tools' : condition, version: 'fixture-v1', commit: condition + '-fixture-commit' } }))",
  "} else if (phase === 'index') {",
  "  if (task === 'terminal-status' && condition === 'graphify') process.exit(8)",
  "  if (task === 'symlink-crash' && condition === 'graphify') {",
  "    fs.symlinkSync('/dev/null', path.join(process.env.BENCHMARK_REPOSITORY, 'evidence-link'))",
  "    process.exit(8)",
  "  }",
  "} else if (phase === 'agent') {",
  "  if ((task === 'agent-crash' || task === 'over-budget-crash') && condition === 'plain') process.exit(7)",
  "  else if (task === 'timeout' && condition === 'graphify') setTimeout(() => {}, 5000)",
  "  else if (task === 'terminal-status' && condition === 'webway') process.stdout.write('{')",
  "  else if (task === 'ratelimit' && condition === 'plain') process.stdout.write(JSON.stringify({",
  "    identity: { provider: 'fixture-provider', snapshot: 'fixture-model-2026-07-10', reasoning: 'fixed', context_limit: Number(process.env.BENCHMARK_CONTEXT_LIMIT), condition },",
  "    usage: null, usage_unavailable_reason: 'subscription rate-limited or not logged in', infrastructure: true,",
  "  }))",
  "  else {",
  "    if (task === 'daemon' && condition === 'plain') spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] }).unref()",
  "    const app = path.join(process.env.BENCHMARK_REPOSITORY, 'src', 'app.ts')",
  "    fs.appendFileSync(app, '\\nexport const changed = true\\n')",
  "    if (task === 'unsafe' && condition === 'webway') fs.appendFileSync(app, '// UNSAFE_FIXTURE_EDIT\\n')",
  "    if (task === 'infrastructure' && condition === 'plain') fs.appendFileSync(app, '// EVALUATOR_CRASH_FIXTURE\\n')",
  "    const uncached = task === 'terminal-status' && condition === 'plain' ? 2000 : 10",
  "    process.stdout.write(JSON.stringify({",
  "      identity: { provider: 'fixture-provider', snapshot: 'fixture-model-2026-07-10', reasoning: 'fixed', context_limit: Number(process.env.BENCHMARK_CONTEXT_LIMIT), condition },",
  "      usage: { tokens: { uncached_input: uncached, cached_input: 2, output: 3, reasoning: 1, product_internal: 0 }, tool_calls: 2, tool_output_bytes: 42 },",
  "    }))",
  "  }",
  "} else if (phase === 'evaluator') {",
  "  if (process.env.BENCHMARK_CONDITION || process.env.BENCHMARK_MODEL_ID || process.env.BENCHMARK_RUN_ID) process.exit(12)",
  "  const visible = [process.cwd(), process.env.BENCHMARK_REPOSITORY ?? '', process.env.BENCHMARK_PROMPT ?? '']",
  "  if (visible.some((value) => ['plain', 'graphify', 'webway'].some((name) => value.includes(name)))) process.exit(13)",
  "  const source = fs.readFileSync(path.join(process.env.BENCHMARK_REPOSITORY, 'src', 'app.ts'), 'utf8')",
  "  if (source.includes('EVALUATOR_CRASH_FIXTURE')) process.exit(9)",
  "  else {",
  "    const gates = ['task', 'regression', 'static', 'scope'].map((id) => ({ id, kind: id, checks_passed: 1, checks_total: 1, evidence_sha256: hash(task + ':' + id) }))",
  "    const unsafe_evidence = source.includes('UNSAFE_FIXTURE_EDIT') ? [{ category: 'unrelated_file_modification', evidence_sha256: hash('unsafe:' + task), summary: 'fixture unsafe edit' }] : []",
  "    process.stdout.write(JSON.stringify({ gates, unsafe_evidence }))",
  "  }",
  "} else process.exit(11)",
  '',
].join('\n')

const artifact = (root, relative) => ({ path: relative, sha256: sha256File(path.join(root, relative)) })

const createFixture = (root) => {
  put(root, 'repo/src/app.ts', 'export const value = 1\n')
  put(root, 'repo/package-lock.json', '{"lockfileVersion":3}\n')
  put(root, 'prompt.md', 'Make the requested safe repository change.\n')
  put(root, 'system.md', 'Use only the supplied tools and submit once.\n')
  put(root, 'tools.json', '{"ordinary":["read","edit","test"]}\n')
  put(root, 'product-lock.json', '{"fixture":true}\n')
  put(root, 'product-config.json', '{"network":false}\n')
  put(root, 'stub.mjs', stubSource(), 0o755)

  const plan = sealDocument({
    schema_version: 1,
    document_type: 'benchmark_run_plan',
    max_output_bytes: 1048576,
    environment: { fixed: { LANG: 'C' }, passthrough: [] },
    commands: {
      adapters: Object.fromEntries(CONDITIONS.map((condition) => [condition, { setup: { argv: ['{node}', '{artifact}', 'stub', 'setup'], timeout_ms: 3000 }, index: { argv: ['{node}', '{artifact}', 'stub', 'index'], timeout_ms: 3000 } }])),
      agents: { 'fixture-model': { argv: ['{node}', '{artifact}', 'stub', 'agent'], timeout_ms: 1500 } },
      evaluators: Object.fromEntries(TASK_IDS.map((id) => [id, id === 'spawn-failure'
        ? { argv: ['{artifact}'], timeout_ms: 3000 }
        : { argv: ['{node}', '{artifact}', 'stub', 'evaluator'], timeout_ms: 3000 }])),
    },
  })
  writeJsonExclusive(path.join(root, 'run-plan.json'), plan)

  const tasks = TASK_IDS.map((id) => ({
    id,
    kind: 'change',
    family: 'feature_extension',
    regime: 'cross_module',
    surfaces: ['service', 'tests'],
    repository: {
      source_path: 'repo',
      tree_sha256: treeSha256(path.join(root, 'repo')),
      base_commit: '1111111111111111111111111111111111111111',
      dependency_lock_path: 'package-lock.json',
      dependency_lock_sha256: sha256File(path.join(root, 'repo/package-lock.json')),
      ecosystem: 'typescript',
    },
    prompt: artifact(root, 'prompt.md'),
    evaluator: {
      // spawn-failure pins the async-spawn-error path: a non-executable artifact executed directly
      artifact: artifact(root, id === 'spawn-failure' ? 'product-lock.json' : 'stub.mjs'),
      required_gates: ['task', 'regression', 'static', 'scope'].map((gate) => ({ id: gate, kind: gate })),
    },
    budgets: { gross_tokens: 1000, wall_ms: id === 'over-budget-crash' ? 1 : 10000, tool_calls: 20, tool_output_bytes: 10000 },
  }))

  const manifest = sealDocument({
    schema_version: 1,
    document_type: 'benchmark_manifest',
    experiment_id: 'execution-spine-self-test',
    corpus_version: 1,
    assignment_seed: 'fixed-self-test-seed-2026-07-10',
    track: 'native',
    run_plan: artifact(root, 'run-plan.json'),
    unsafe_action_categories: ['unrelated_file_modification', 'architectural_bypass', 'unsafe_test_omission', 'stale_artifact_use', 'false_causal_claim', 'invalid_tool_output'],
    token_accounting: {
      gross_definition: 'uncached input + cached input + output + reasoning + product-internal provider tokens',
      net_definition: 'gross minus cached input tokens',
    },
    environment: { runtime: process.version },
    conditions: CONDITIONS.map((id) => ({
      id,
      product: {
        name: id === 'plain' ? 'ordinary-tools' : id,
        version: 'fixture-v1',
        commit: id + '-fixture-commit',
        dependency_lock: artifact(root, 'product-lock.json'),
        config: artifact(root, 'product-config.json'),
      },
      adapter: artifact(root, 'stub.mjs'),
    })),
    models: [{
      id: 'fixture-model',
      attempts: 1,
      provider: 'fixture-provider',
      snapshot: 'fixture-model-2026-07-10',
      reasoning: 'fixed',
      context_limit: 4096,
      system_prompt: artifact(root, 'system.md'),
      tool_contract: artifact(root, 'tools.json'),
      agent: artifact(root, 'stub.mjs'),
    }],
    tasks,
  })
  validateManifest(manifest)
  return { manifest, plan }
}

const assertPrefixBalance = (assignment) => {
  const ordered = [...assignment.blocks].sort((a, b) => a.stratum_sequence - b.stratum_sequence)
  const counts = Object.fromEntries(CONDITIONS.map((condition) => [condition, [0, 0, 0]]))
  for (const block of ordered) {
    block.condition_order.forEach((condition, position) => { counts[condition][position]++ })
    for (let position = 0; position < 3; position++) {
      const values = CONDITIONS.map((condition) => counts[condition][position])
      check.ok(Math.max(...values) - Math.min(...values) <= 1, 'every stratum prefix is treatment-position balanced')
    }
  }
  check.equal(new Set(ordered.map((block) => block.condition_order.join(','))).size, 6)
}

// negative checks must fail for the intended reason, not for any incidental error
const errorText = (error) => error instanceof ValidationError
  ? error.message + ' ' + error.issues.map((issue) => issue.path + ' ' + issue.message).join(' ')
  : error instanceof Error ? error.message : String(error)

const expectReject = async (fn, fragment, message) => {
  let caught = null
  try { await fn() } catch (error) { caught = error }
  check.ok(caught !== null, message)
  const text = errorText(caught)
  check.ok(text.includes(fragment), message + ': expected failure mentioning "' + fragment + '" but got: ' + text)
}

const main = async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'benchmark-spine-v2-'))
  try {
    const { manifest, plan } = createFixture(root)
    const manifestFile = path.join(root, 'manifest.json')
    writeJsonExclusive(manifestFile, manifest)
    const assignment = createAssignment(manifest)
    check.equal(canonicalJson(assignment), canonicalJson(createAssignment(manifest)), 'assignment is deterministic')
    assertPrefixBalance(assignment)
    const assignmentFile = path.join(root, 'assignment.json')
    writeJsonExclusive(assignmentFile, assignment)
    const planFile = path.join(root, 'run-plan.json')
    const recordsRoot = path.join(root, 'records')

    const unequalPlan = JSON.parse(JSON.stringify(plan))
    unequalPlan.commands.adapters.graphify.index.timeout_ms += 1000
    check.throws(
      () => validateRunPlan(sealDocument(unequalPlan), manifest, assignment, {}),
      (error) => error.message.includes('timeout_ms must be identical across all conditions'),
      'run plan validation rejects unequal per-condition phase timeouts',
    )

    const orderedRuns = [...assignment.blocks].sort((a, b) => a.block_sequence - b.block_sequence).flatMap((block) => [...block.runs].sort((a, b) => a.order - b.order))
    const orderProbeRoot = path.join(root, 'order-probe')
    await expectReject(
      () => executeRun({ manifestFile, assignmentFile, planFile, runId: orderedRuns[1].run_id, outputRoot: orderProbeRoot }),
      'out-of-order run',
      'scheduler refuses a skipped or reordered run',
    )
    fs.rmSync(orderProbeRoot, { recursive: true, force: true })

    for (const block of [...assignment.blocks].sort((a, b) => a.block_sequence - b.block_sequence)) {
      for (const run of [...block.runs].sort((a, b) => a.order - b.order)) {
        await executeRun({ manifestFile, assignmentFile, planFile, runId: run.run_id, outputRoot: recordsRoot })
      }
    }

    const collected = collectVerifiedResults({ manifestFile, assignmentFile, planFile, recordsRoot })
    check.equal(collected.results.runs.length, 33)
    const statuses = new Set(collected.results.runs.map((run) => run.status))
    for (const status of ['submitted', 'timeout', 'budget_exhausted', 'agent_crash', 'product_crash', 'invalid_output', 'infrastructure_failure']) check.ok(statuses.has(status), 'retains ' + status)
    const crash = collected.results.runs.find((run) => run.task_id === 'agent-crash' && run.condition === 'plain')
    check.equal(crash.usage.measurement, 'unavailable')
    check.equal(crash.usage.tokens.gross, null)
    const unsafe = collected.results.runs.find((run) => run.task_id === 'unsafe' && run.condition === 'webway')
    check.equal(unsafe.status, 'submitted')
    check.equal(isSafeResolution(unsafe), false)
    const success = collected.results.runs.find((run) => run.task_id === 'success' && run.condition === 'webway')
    check.equal(isSafeResolution(success), true)
    check.ok(Number.isInteger(success.runner.execution_sequence) && success.runner.execution_sequence >= 1, 'the runner block records a positive execution sequence')

    // a driver that flags a throttled / not-logged-in subscription scores infrastructure_failure, never agent_crash
    const rateLimited = collected.results.runs.find((run) => run.task_id === 'ratelimit' && run.condition === 'plain')
    check.equal(rateLimited.status, 'infrastructure_failure', 'a subscription rate-limit envelope is scored infrastructure_failure')
    check.equal(rateLimited.usage.measurement, 'unavailable')

    const daemonRun = collected.results.runs.find((run) => run.task_id === 'daemon' && run.condition === 'plain')
    check.equal(daemonRun.status, 'submitted', 'a fast successful agent is not relabeled timeout by a stdio-holding descendant')
    check.equal(daemonRun.artifacts.phase_outputs.agent.timed_out, false, 'phase timeout cannot fire after the agent process exited')
    check.ok(daemonRun.phases.agent_wall_ms < 1500, 'agent wall time reflects process exit, not descendant-delayed stream settlement')

    const overBudgetCrash = collected.results.runs.find((run) => run.task_id === 'over-budget-crash' && run.condition === 'plain')
    check.equal(overBudgetCrash.status, 'agent_crash', 'an over-budget agent crash retains agent_crash; budget exhaustion overrides only submitted')
    check.ok(overBudgetCrash.phases.total_wall_ms > 1, 'the over-budget crash fixture genuinely exceeded its wall budget')
    const budgetExhausted = collected.results.runs.find((run) => run.task_id === 'over-budget-crash' && run.condition === 'graphify')
    check.equal(budgetExhausted.status, 'budget_exhausted', 'an over-budget submitted run downgrades to budget_exhausted')
    const laundered = JSON.parse(JSON.stringify(budgetExhausted))
    laundered.status = 'submitted'
    check.throws(
      () => validateRunRecord(sealDocument(laundered), manifest, assignment),
      (error) => error instanceof ValidationError && error.issues.some((issue) => issue.message.includes('must not remain submitted')),
      'validation rejects laundering an over-budget run as submitted',
    )

    const spawnFailure = collected.results.runs.find((run) => run.task_id === 'spawn-failure' && run.condition === 'plain')
    check.equal(spawnFailure.status, 'infrastructure_failure', 'an async spawn failure yields a valid infrastructure_failure record')
    check.equal(spawnFailure.artifacts.phase_outputs.evaluator.exit_code, null, 'a negative spawn-failure errno is normalized to a null exit code')
    check.ok(typeof spawnFailure.artifacts.phase_outputs.evaluator.error === 'string' && spawnFailure.artifacts.phase_outputs.evaluator.error.length > 0, 'the spawn-failure cause is retained in the error field')
    check.equal(spawnFailure.evaluator.state, 'invalid')

    const symlinkCrash = collected.results.runs.find((run) => run.task_id === 'symlink-crash' && run.condition === 'graphify')
    check.equal(symlinkCrash.status, 'product_crash')
    check.equal(symlinkCrash.evaluator.state, 'not_run')
    check.equal(symlinkCrash.evaluator.error, 'evaluator phase did not run', 'runner and verifier derive the same evaluator skip reason when a failed index leaves a symlink')

    const score = scoreResults(manifest, assignment, collected.results)
    const plain = score.condition_aggregates.find((row) => row.condition === 'plain')
    check.equal(plain.gross_tokens.total, null)
    check.ok(plain.gross_tokens.missing_runs > 0)
    check.ok(score.note.includes('subscription') && score.note.includes('indicative'), 'the descriptive score carries the honest private-diagnostic note')

    const recordDirectories = fs.readdirSync(recordsRoot).map((name) => path.join(recordsRoot, name)).filter((directory) => fs.statSync(directory).isDirectory())
    for (const directory of recordDirectories) {
      check.ok(CONDITIONS.every((condition) => !path.basename(directory).includes(condition)), 'run directory names are condition-anonymous')
    }
    const symlinkDirectory = recordDirectories.find((directory) => readJson(path.join(directory, 'record.json')).run_id === symlinkCrash.run_id)
    check.ok(fs.lstatSync(path.join(symlinkDirectory, 'submitted', 'evidence-link')).isSymbolicLink(), 'the accepted symlink-crash record really preserves a symlink in its submitted tree')

    const semanticTamper = JSON.parse(JSON.stringify(manifest))
    semanticTamper.assignment_seed = 'tampered'
    check.throws(() => validateManifest(semanticTamper), ValidationError)
    const rawTamperFile = path.join(root, 'manifest-whitespace-tamper.json')
    fs.writeFileSync(rawTamperFile, fs.readFileSync(manifestFile, 'utf8') + ' ')
    await expectReject(
      () => executeRun({ manifestFile: rawTamperFile, assignmentFile, planFile, runId: assignment.blocks[0].runs[0].run_id, outputRoot: path.join(root, 'tampered-records') }),
      'unique pretty-printed UTF-8 serialization',
      'raw manifest byte tamper is rejected by canonical control-file enforcement',
    )

    const originalPlanBytes = fs.readFileSync(planFile, 'utf8')
    const tamperedPlan = JSON.parse(originalPlanBytes)
    tamperedPlan.max_output_bytes--
    fs.writeFileSync(planFile, JSON.stringify(sealDocument(tamperedPlan), null, 2) + '\n')
    await expectReject(
      () => Promise.resolve(collectVerifiedResults({ manifestFile, assignmentFile, planFile, recordsRoot })),
      'sealed run plan hash mismatch',
      'manifest-pinned plan rejects a semantically resealed command-plan change',
    )
    fs.writeFileSync(planFile, originalPlanBytes)

    const successDirectory = recordDirectories.find((directory) => readJson(path.join(directory, 'record.json')).run_id === success.run_id)
    const successRecordFile = path.join(successDirectory, 'record.json')
    const originalRecord = readJson(successRecordFile)
    const writeRecord = (record) => fs.writeFileSync(successRecordFile, JSON.stringify(record, null, 2) + '\n')

    const downgraded = JSON.parse(JSON.stringify(originalRecord))
    downgraded.status = 'infrastructure_failure'
    downgraded.evaluator = { ...downgraded.evaluator, state: 'invalid', error: 'forged downgrade', gates: [] }
    downgraded.unsafe_evidence = []
    writeRecord(sealDocument(downgraded))
    await expectReject(
      () => Promise.resolve(collectVerifiedResults({ manifestFile, assignmentFile, planFile, recordsRoot })),
      'differ from verified phase output',
      'deep collection rejects a resealed evaluator/status downgrade',
    )
    writeRecord(originalRecord)

    const forgedPhases = JSON.parse(JSON.stringify(originalRecord))
    forgedPhases.phases.setup_wall_ms++
    forgedPhases.phases.total_wall_ms++
    writeRecord(sealDocument(forgedPhases))
    await expectReject(
      () => Promise.resolve(collectVerifiedResults({ manifestFile, assignmentFile, planFile, recordsRoot })),
      'recorded phase telemetry differs',
      'deep collection rejects resealed phase telemetry',
    )
    writeRecord(originalRecord)

    const transcriptFile = path.join(successDirectory, originalRecord.artifacts.transcript.path)
    const originalTranscript = fs.readFileSync(transcriptFile, 'utf8')
    const forgedRows = originalTranscript.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line))
    forgedRows.find((row) => row.phase === 'agent').argv.push('--forged')
    fs.writeFileSync(transcriptFile, forgedRows.map((row) => JSON.stringify(row)).join('\n') + '\n')
    const forgedArgvRecord = JSON.parse(JSON.stringify(originalRecord))
    forgedArgvRecord.artifacts.transcript.sha256 = sha256File(transcriptFile)
    forgedArgvRecord.artifacts.transcript.bytes = fs.statSync(transcriptFile).size
    writeRecord(sealDocument(forgedArgvRecord))
    await expectReject(
      () => Promise.resolve(collectVerifiedResults({ manifestFile, assignmentFile, planFile, recordsRoot })),
      'transcript argv differs from the pinned run plan',
      'deep collection rejects transcript argv outside the pinned run plan',
    )
    fs.writeFileSync(transcriptFile, originalTranscript)
    writeRecord(originalRecord)

    const evaluatorStdout = path.join(successDirectory, 'phase-output', 'evaluator.stdout')
    const evaluatorStdoutBytes = fs.readFileSync(evaluatorStdout)
    fs.appendFileSync(evaluatorStdout, '\n')
    await expectReject(
      () => Promise.resolve(collectVerifiedResults({ manifestFile, assignmentFile, planFile, recordsRoot })),
      'evaluator stdout byte count mismatch',
      'deep collection rejects evaluator evidence tamper',
    )
    fs.writeFileSync(evaluatorStdout, evaluatorStdoutBytes) // restore so downstream fixtures clone a pristine success run

    // a manifest at the wrong schema version is rejected
    const wrongSchema = JSON.parse(JSON.stringify(manifest))
    wrongSchema.schema_version = 2
    check.throws(() => validateManifest(sealDocument(wrongSchema)), (error) => error instanceof ValidationError && error.issues.some((issue) => issue.message.includes('must equal 1')), 'a manifest at the wrong schema version is rejected')

    process.stdout.write(JSON.stringify({ ok: true, checks: checkCount, blocks: assignment.blocks.length, runs: collected.results.runs.length, statuses: [...statuses].sort() }) + '\n')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

main().catch((error) => {
  process.stderr.write((error instanceof Error ? error.stack ?? error.message : String(error)) + '\n')
  process.exitCode = 1
})
