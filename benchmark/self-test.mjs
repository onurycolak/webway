#!/usr/bin/env node
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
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
import { createExecutor, killProcessTree } from './executors.mjs'
import { summarizeEventsText } from './drivers/usage-ledger.mjs'
import { PRODUCT_ARTIFACT_IGNORE, loadCorpusIndex, readTaskManifest, taskDirectory, validateTaskManifest } from './corpus/tools/fetch-repos.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CORPUS_DIR = path.join(HERE, 'corpus')
const SEAL_CORPUS = path.join(CORPUS_DIR, 'tools', 'seal-corpus.mjs')
const EXEC_ADAPTER = path.join(HERE, 'adapters', 'exec-adapter.mjs')

// A corpus task is only falsifiable if something outside the evaluator proves the evaluator can fail.
// The shipped harnesses use four different filenames; this list is the closed set, so a new task
// must adopt one of them (or extend this list deliberately) instead of shipping an unproven evaluator.
const ACCEPTANCE_HARNESSES = ['acceptance/run.mjs', 'acceptance.mjs', 'accept-test.mjs', 'scaffold-check.mjs']

const TASK_IDS = ['success', 'agent-crash', 'timeout', 'unsafe', 'terminal-status', 'infrastructure', 'over-budget-crash', 'spawn-failure', 'symlink-crash', 'daemon', 'ratelimit', 'drift-fail']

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
  // Drift stubs: prove the live drift path and the failing-drift path (host-attributed, agent never runs)
  put(root, 'drift-stub.mjs', 'import fs from "node:fs"\nfs.writeFileSync("drifted.txt", "drifted\\n")\n', 0o755)
  put(root, 'drift-fail-stub.mjs', 'process.exit(1)\n', 0o755)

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
      drifts: {
        success: { argv: ['{node}', '{artifact}'], timeout_ms: 3000 },
        'drift-fail': { argv: ['{node}', '{artifact}'], timeout_ms: 3000 },
      },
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
    ...(id === 'success' ? { drift: { artifact: artifact(root, 'drift-stub.mjs') } } : {}),
    ...(id === 'drift-fail' ? { drift: { artifact: artifact(root, 'drift-fail-stub.mjs') } } : {}),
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

const issueText = (issues) => issues.map((issue) => issue.path + ': ' + issue.message).join('; ')

// The corpus index and every task manifest it lists must be structurally valid, the listing and the
// task directories on disk must agree, and each task must ship BOTH the evaluator its manifest names
// and an acceptance harness that proves that evaluator can fail. Without the last check a new task can
// ship an evaluator nothing has ever driven red.
const assertCorpusManifestCompleteness = () => {
  const { index, issues } = loadCorpusIndex(CORPUS_DIR)
  check.equal(issueText(issues), '', 'the shipped corpus index is structurally valid')
  const tasksRoot = path.join(CORPUS_DIR, 'tasks')
  const onDisk = fs.readdirSync(tasksRoot).filter((name) => !name.startsWith('.') && fs.statSync(path.join(tasksRoot, name)).isDirectory()).sort()
  check.equal(onDisk.join(','), [...index.tasks].sort().join(','), 'corpus.json lists exactly the task directories on disk (no orphans, no phantoms)')
  for (const id of index.tasks) {
    check.equal(issueText(validateTaskManifest(CORPUS_DIR, id)), '', id + ': task manifest is structurally valid')
    const directory = taskDirectory(CORPUS_DIR, id)
    const task = readTaskManifest(CORPUS_DIR, id)
    const evaluator = path.join(directory, task.evaluator_path)
    check.ok(fs.existsSync(evaluator) && fs.statSync(evaluator).isFile(), id + ': ships the evaluator its manifest names at ' + task.evaluator_path)
    const harnesses = ACCEPTANCE_HARNESSES.filter((relative) => fs.existsSync(path.join(directory, relative)))
    check.ok(harnesses.length > 0, id + ': ships an acceptance harness proving its evaluator is falsifiable; expected one of ' + ACCEPTANCE_HARNESSES.join(', '))
  }
}

// Cost accounting is only trustworthy if the ledger's output SHAPE is pinned: the runner and the
// verifier both re-derive usage from these numbers, so a silent field rename or a double-count would
// mis-price every run.
const assertUsageLedgerShape = () => {
  const usageBlock = { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 7, output_tokens: 3 }
  const assistantEvent = JSON.stringify({ type: 'assistant', message: { id: 'msg_1', usage: usageBlock, content: [{ type: 'tool_use', id: 'tool_1', name: 'read' }] } })
  const userEvent = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: 'abcd' }] } })
  // the repeats are the CLI's one-event-per-content-block behaviour; the ledger must count them once
  const summary = summarizeEventsText([assistantEvent, assistantEvent, '{ not json', userEvent, userEvent, JSON.stringify({ type: 'result', total_cost_usd: 1 }), ''].join('\n'))

  check.equal(
    canonicalJson(summary.usage),
    canonicalJson({ tokens: { uncached_input: 15, cached_input: 7, output: 3, reasoning: 0, product_internal: 0 }, tool_calls: 1, tool_output_bytes: 4 }),
    'summarizeEventsText emits the exact run-envelope usage shape, de-duplicated by message/tool id',
  )
  check.equal(summary.malformed_lines, 1, 'an unparseable line is counted, not thrown')
  check.equal(summary.usage_events_seen, true, 'usage_events_seen is true when an assistant event carried a usage block')

  const empty = summarizeEventsText('')
  check.equal(
    canonicalJson(empty.usage),
    canonicalJson({ tokens: { uncached_input: 0, cached_input: 0, output: 0, reasoning: 0, product_internal: 0 }, tool_calls: 0, tool_output_bytes: 0 }),
    'an empty ledger summarizes to zeroes, never to absent fields',
  )
  check.equal(empty.usage_events_seen, false, 'usage_events_seen is false when no assistant usage block was ever observed')
}

// The one generic adapter every arm runs. Its contract: stdout carries ONLY the product identity on
// setup (the runner JSON-parses the whole stream), and a version probe that cannot see the pinned
// version fail-closes rather than attesting an unknown build.
const assertExecAdapter = (root) => {
  const noise = [process.execPath, '-e', "process.stdout.write('setup child noise')"]
  const writeConfig = (name, overrides) => {
    const file = path.join(root, name)
    fs.writeFileSync(file, JSON.stringify({
      adapter_schema: 1,
      condition: 'plain',
      setup_commands: [noise],
      index_commands: [],
      version_probe: [process.execPath, '-e', "process.stdout.write('probe fixture-adapter-v1')"],
      expected_identity: { name: 'fixture-product', version: 'fixture-adapter-v1', commit: 'fixture-commit' },
      ...overrides,
    }, null, 2) + '\n')
    return file
  }
  const runAdapter = (phase, configFile) => {
    const env = { ...process.env }
    if (configFile === null) delete env.BENCHMARK_PRODUCT_CONFIG
    else env.BENCHMARK_PRODUCT_CONFIG = configFile
    return spawnSync(process.execPath, [EXEC_ADAPTER, phase], { shell: false, encoding: 'utf8', cwd: root, env })
  }

  const good = writeConfig('adapter-good.config.json', {})
  const setup = runAdapter('setup', good)
  check.equal(setup.status, 0, 'setup exits 0 when the version probe sees the pinned version, got: ' + setup.status + ' / ' + setup.stderr)
  check.equal(
    canonicalJson(JSON.parse(setup.stdout)),
    canonicalJson({ product: { name: 'fixture-product', version: 'fixture-adapter-v1', commit: 'fixture-commit' } }),
    'setup stdout is exactly the product identity attestation the runner parses',
  )
  check.ok(setup.stderr.includes('setup child noise'), 'child stdout is forwarded to stderr so it cannot corrupt the identity attestation')

  const index = runAdapter('index', good)
  check.equal(index.status, 0, 'index exits 0, got: ' + index.status + ' / ' + index.stderr)
  check.equal(index.stdout, '', 'index writes nothing on stdout')

  const mismatch = writeConfig('adapter-mismatch.config.json', { expected_identity: { name: 'fixture-product', version: 'fixture-adapter-v2-absent', commit: 'fixture-commit' } })
  const failClosed = runAdapter('setup', mismatch)
  check.equal(failClosed.status, 1, 'a version probe that cannot see the pinned version fail-closes with exit 1')
  check.ok(failClosed.stderr.includes('identity mismatch'), 'the fail-closed reason names the identity mismatch, got: ' + failClosed.stderr)

  check.equal(runAdapter('sabotage', good).status, 2, 'an unknown phase is adapter misuse (exit 2), not a product crash')
  check.equal(runAdapter('setup', null).status, 2, 'a missing BENCHMARK_PRODUCT_CONFIG is adapter misuse (exit 2)')
}

// The single executor hands the runner a phase spec plus the terminator that SIGKILLs the whole
// detached group; a terminator that only killed the direct child would leave descendants holding the
// runner's pipes open.
const assertExecutors = async () => {
  const repository = path.join(os.tmpdir(), 'executor-fixture-repository')
  const spec = createExecutor({ repository }).phaseSpec(['node', '-e', ''])
  check.equal(canonicalJson(spec.argv), canonicalJson(['node', '-e', '']), 'phaseSpec passes the inner argv through unchanged')
  check.equal(spec.cwd, repository, 'phaseSpec runs the phase in the staged repository copy')
  check.equal(spec.terminate, killProcessTree, 'phaseSpec hands the runner the process-group terminator')

  killProcessTree(null)
  killProcessTree({})
  check.ok(true, 'killProcessTree is a no-op for a child that never acquired a pid')

  if (process.platform !== 'win32') {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' })
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal ?? code)))
    killProcessTree(child)
    check.equal(await exited, 'SIGKILL', 'killProcessTree SIGKILLs a live detached process group')
  }
}

const runSeal = (args) => spawnSync(process.execPath, [SEAL_CORPUS, ...args], { shell: false, encoding: 'utf8' })

// seal-corpus computes the hashes that make a result trustworthy. Two properties matter: the same
// inputs must compile to the same manifest hash (otherwise nothing is reproducible), and a single
// changed byte in a task tree must move that hash (otherwise the seal detects no tamper).
const assertSealCorpusDeterminismAndTamper = (root) => {
  const experimentDir = path.join(root, 'seal-experiment')
  fs.mkdirSync(experimentDir, { recursive: true })
  const sealTo = (outDir, corpusDir) => {
    const result = runSeal([experimentDir, '--corpus', corpusDir, '--out', outDir, '--dry-run'])
    check.equal(result.status, 0, 'a dry-run seal over ' + path.basename(corpusDir) + ' exits 0, got: ' + result.status + ' / ' + result.stderr)
    return readJson(path.join(outDir, 'manifest.json'))
  }

  const corpusBefore = treeSha256(CORPUS_DIR)
  const first = sealTo(path.join(root, 'seal-a'), CORPUS_DIR)
  const second = sealTo(path.join(root, 'seal-b'), CORPUS_DIR)
  // the read-only seam: --dry-run hashes task trees in place and writes only under --out
  check.equal(treeSha256(CORPUS_DIR), corpusBefore, 'a dry-run seal never writes into the corpus tree it is hashing')
  check.equal(first.content_sha256, second.content_sha256, 'two dry-run seals of identical inputs compile to the same manifest hash')

  check.equal(
    runSeal([experimentDir, '--corpus', CORPUS_DIR, '--out', path.join(root, 'seal-a'), '--dry-run']).status,
    2,
    'seal-corpus refuses to compile into an existing output directory rather than overwriting a prior seal',
  )

  const copiedCorpus = path.join(root, 'corpus-copy')
  fs.cpSync(CORPUS_DIR, copiedCorpus, { recursive: true })
  const baseline = sealTo(path.join(root, 'seal-copy'), copiedCorpus)
  const tamperTask = 'dijkstra-negative-control'
  fs.appendFileSync(path.join(copiedCorpus, 'tasks', tamperTask, 'template', 'dijkstra.ts'), '\n// tampered\n')
  const tampered = sealTo(path.join(root, 'seal-tampered'), copiedCorpus)

  const treeOf = (manifest) => manifest.tasks.find((task) => task.id === tamperTask).repository.tree_sha256
  check.equal(treeOf(baseline), treeOf(first), 'an untouched copy of the corpus hashes identically to the shipped one')
  check.ok(treeOf(tampered) !== treeOf(baseline), 'one appended byte in a task template moves that task tree_sha256')
  check.ok(tampered.content_sha256 !== baseline.content_sha256, 'a tampered task tree moves the sealed manifest hash')
}

// claude-cli-driver.mjs has no static importer; the seam that makes it live is seal-corpus's driver
// map, reached only by a spec naming driver "claude-cli". If this ever fails to stage the file, the
// driver really is vestigial and should be deleted.
const assertClaudeCliDriverIsReachable = (root) => {
  const experimentDir = path.join(root, 'claude-cli-experiment')
  fs.mkdirSync(experimentDir, { recursive: true })
  fs.writeFileSync(path.join(experimentDir, 'experiment.json'), JSON.stringify({
    experiment_id: 'claude-cli-reachability-probe',
    models: [{ id: 'claude-cli-model', driver: 'claude-cli', attempts: 1, provider: 'anthropic', snapshot: 'probe-snapshot', reasoning: 'none', context_limit: 200000 }],
  }, null, 2) + '\n')
  const outDir = path.join(root, 'seal-claude-cli')
  const result = runSeal([experimentDir, '--corpus', CORPUS_DIR, '--out', outDir, '--dry-run'])
  check.equal(result.status, 0, 'a spec naming the claude-cli driver compiles, got: ' + result.status + ' / ' + result.stderr)
  const manifest = readJson(path.join(outDir, 'manifest.json'))
  check.equal(manifest.models[0].agent.path, 'inputs/drivers/claude-cli-driver.mjs', 'the claude-cli driver is staged as the model agent artifact')
  check.ok(fs.existsSync(path.join(outDir, 'inputs', 'drivers', 'claude-cli-driver.mjs')), 'the staged claude-cli driver file really exists on disk')
  const plan = readJson(path.join(outDir, 'run-plan.json'))
  check.equal(plan.environment.fixed.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1', 'naming the claude-cli driver turns on the host CLI telemetry hygiene in the run plan')

  const unknown = path.join(root, 'unknown-driver-experiment')
  fs.mkdirSync(unknown, { recursive: true })
  fs.writeFileSync(path.join(unknown, 'experiment.json'), JSON.stringify({ models: [{ id: 'bogus', driver: 'no-such-driver', attempts: 1, provider: 'x', snapshot: 'y', reasoning: 'none', context_limit: 1 }] }, null, 2) + '\n')
  const refused = runSeal([unknown, '--corpus', CORPUS_DIR, '--out', path.join(root, 'seal-unknown'), '--dry-run'])
  check.equal(refused.status, 1, 'a spec naming an unknown driver is refused, not silently staged')
  check.ok(refused.stderr.includes('unknown driver'), 'the refusal names the unknown driver, got: ' + refused.stderr)
}

// The offline corpus validator is what stops a malformed or escaping task from ever reaching a seal.
// Each probe mutates exactly one field of a known-good synthetic corpus so the reported issue is
// attributable to that field.
const assertCorpusValidatorRejections = (root) => {
  const corpusDir = path.join(root, 'synthetic-corpus')
  const taskId = 'probe-task'
  const taskDir = path.join(corpusDir, 'tasks', taskId)
  const goodTask = {
    task_schema: 1,
    id: taskId,
    status: 'unsealed_candidate',
    kind: 'change',
    family: 'feature_extension',
    regime: 'cross_module',
    surfaces: ['service'],
    repository: {
      source: 'template',
      origin: null,
      pin_commit: null,
      license: 'MIT',
      ecosystem: 'typescript',
      dependency_lock_path: 'package-lock.json',
      mutation_script: null,
      mutation_seed: null,
    },
    prompt_path: 'prompt.md',
    evaluator_path: 'evaluator.mjs',
    required_gates: [
      { id: 'task', kind: 'task_specific' },
      { id: 'regression', kind: 'regression' },
      { id: 'static', kind: 'static' },
      { id: 'invariant', kind: 'invariant' },
    ],
    budgets: { gross_tokens: 1000, wall_ms: 10000, tool_calls: 20, tool_output_bytes: 10000 },
    notes: 'synthetic probe task',
  }
  const writeTask = (task) => fs.writeFileSync(path.join(taskDir, 'task.json'), JSON.stringify(task, null, 2) + '\n')
  const writeIndex = (index) => fs.writeFileSync(path.join(corpusDir, 'corpus.json'), JSON.stringify(index, null, 2) + '\n')
  const goodIndex = { corpus_schema: 1, status: 'unsealed_candidate', tasks: [taskId], product_artifact_ignore: [...PRODUCT_ARTIFACT_IGNORE] }
  const withTask = (overrides) => {
    writeTask({ ...goodTask, ...overrides })
    return issueText(validateTaskManifest(corpusDir, taskId))
  }

  put(corpusDir, 'tasks/' + taskId + '/prompt.md', 'do the thing\n')
  put(corpusDir, 'tasks/' + taskId + '/evaluator.mjs', '// probe evaluator\n')
  put(corpusDir, 'tasks/' + taskId + '/template/package-lock.json', '{"lockfileVersion":3}\n')
  writeIndex(goodIndex)
  writeTask(goodTask)

  check.equal(issueText(loadCorpusIndex(corpusDir).issues), '', 'a well-formed synthetic corpus index reports no issues')
  check.equal(withTask({}), '', 'a well-formed synthetic task manifest reports no issues')

  writeIndex({ ...goodIndex, product_artifact_ignore: [...PRODUCT_ARTIFACT_IGNORE, '.extra/'] })
  check.ok(issueText(loadCorpusIndex(corpusDir).issues).includes('product_artifact_ignore'), 'drifting the product-artifact ignore list off the frozen list is an index issue')

  writeIndex({ ...goodIndex, tasks: ['../escape'] })
  check.ok(issueText(loadCorpusIndex(corpusDir).issues).includes('tasks[0]'), 'a task id carrying a path separator is an index issue')
  writeIndex(goodIndex)

  check.ok(withTask({ prompt_path: '../../escape.md' }).includes('must stay inside the task directory'), 'a prompt path escaping the task directory is rejected')
  check.ok(withTask({ required_gates: goodTask.required_gates.slice(0, 3) }).includes('required_gates'), 'a task missing one of the four required gate kinds is rejected')
  check.ok(withTask({ budgets: { ...goodTask.budgets, gross_tokens: 0 } }).includes('budgets.gross_tokens'), 'a non-positive token budget is rejected')
  check.ok(withTask({ repository: { ...goodTask.repository, dependency_lock_path: 'missing-lock.json' } }).includes('lock file is missing inside the template tree'), 'a template tree without the lock file its manifest names is rejected')

  fs.symlinkSync('/dev/null', path.join(taskDir, 'template', 'sneaky-link'))
  check.ok(withTask({}).includes('symlinks or special files'), 'a template tree containing a symlink is rejected')
  fs.rmSync(path.join(taskDir, 'template', 'sneaky-link'))
  writeTask(goodTask)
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
    check.equal(collected.results.runs.length, 36)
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
    check.equal(success.phases.state.drift, 'completed', 'a drift-declaring task runs the drift phase between index and agent')
    check.equal(crash.phases.state.drift, 'not_run', 'a task without a drift script records a skipped drift row')
    const driftFail = collected.results.runs.find((run) => run.task_id === 'drift-fail' && run.condition === 'plain')
    check.equal(driftFail.status, 'infrastructure_failure', 'a failing drift is the host\'s fault, never a measured outcome')
    check.equal(driftFail.phases.state.drift, 'failed', 'the failing drift row records failed')
    check.equal(driftFail.phases.state.agent, 'not_run', 'the agent never runs after a failed drift')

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

    // corpus + tooling: the inputs and the machinery that hashes them, checked against the SHIPPED corpus
    assertCorpusManifestCompleteness()
    assertUsageLedgerShape()
    assertExecAdapter(root)
    await assertExecutors()
    assertSealCorpusDeterminismAndTamper(root)
    assertClaudeCliDriverIsReachable(root)
    assertCorpusValidatorRejections(root)

    process.stdout.write(JSON.stringify({ ok: true, checks: checkCount, blocks: assignment.blocks.length, runs: collected.results.runs.length, statuses: [...statuses].sort() }) + '\n')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

main().catch((error) => {
  process.stderr.write((error instanceof Error ? error.stack ?? error.message : String(error)) + '\n')
  process.exitCode = 1
})
