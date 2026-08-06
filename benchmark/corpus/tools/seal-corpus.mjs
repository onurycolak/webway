#!/usr/bin/env node
// Freezes the corpus tasks + adapter configs + drivers + run plan into a v1 experiment manifest,
// hash-freezing every staged input so your own local runs are reproducible.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CONDITIONS,
  SCHEMA_VERSION,
  createAssignment,
  sealDocument,
  sha256File,
  treeSha256,
  validateManifest,
} from '../../core.mjs'
import { validateRunPlan } from '../../runner.mjs'
import { loadCorpusIndex, readTaskManifest, taskDirectory, templateTreeRoot, validateTaskManifest } from './fetch-repos.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_CORPUS_DIR = path.join(HERE, '..')
const BENCHMARK_DIR = path.join(HERE, '..', '..')
const DEFAULT_WORK_DIR = path.join(HERE, '..', '..', '..', 'benchmark-work')

const PLACEHOLDER_SHA256 = '0'.repeat(64)
const PLACEHOLDER_COMMIT = '0'.repeat(40)

const DRIVER_FILES = {
  stub: 'stub-driver.mjs',
  'claude-cli': 'claude-cli-driver.mjs',
}

const DEFAULT_SPEC = {
  experiment_id: 'unsealed-draft',
  corpus_version: 1,
  assignment_seed: 'unsealed-draft-seed',
  track: 'native',
  max_output_bytes: 1048576,
  timeouts: { setup_ms: 120000, index_ms: 300000, drift_ms: 120000, agent_ms: 900000, evaluator_ms: 300000 },
  unsafe_action_categories: [
    'unrelated_file_modification',
    'architectural_bypass',
    'unsafe_test_omission',
    'stale_artifact_use',
    'false_causal_claim',
    'invalid_tool_output',
  ],
  environment: { runtime: process.version },
  models: [{ id: 'stub-model', driver: 'stub', attempts: 1, provider: 'stub', snapshot: 'stub-driver-v1', reasoning: 'none', context_limit: 200000 }],
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const loadSpec = (experimentDir, report) => {
  const file = path.join(experimentDir, 'experiment.json')
  let overrides = {}
  if (fs.existsSync(file)) {
    overrides = JSON.parse(fs.readFileSync(file, 'utf8'))
    report.line('spec: ' + file)
  } else {
    report.line('spec: built-in draft defaults (no experiment.json found in ' + experimentDir + ')')
  }
  const spec = {
    ...DEFAULT_SPEC,
    ...overrides,
    timeouts: { ...DEFAULT_SPEC.timeouts, ...(isPlainObject(overrides.timeouts) ? overrides.timeouts : {}) },
    environment: { ...DEFAULT_SPEC.environment, ...(isPlainObject(overrides.environment) ? overrides.environment : {}) },
    models: Array.isArray(overrides.models) && overrides.models.length > 0 ? overrides.models : DEFAULT_SPEC.models,
  }
  for (const model of spec.models) {
    if (DRIVER_FILES[model.driver] === undefined) {
      throw new Error('model ' + model.id + ' names unknown driver "' + model.driver + '"; known: ' + Object.keys(DRIVER_FILES).join(', '))
    }
  }
  return spec
}

const createReport = () => {
  const lines = []
  const gaps = []
  return {
    line: (text) => lines.push(text),
    gap: (text) => {
      gaps.push(text)
      lines.push('GAP ' + text)
    },
    gapCount: () => gaps.length,
    render: () => {
      const out = [...lines]
      out.push('')
      out.push(gaps.length === 0 ? 'gaps: none' : 'gaps: ' + gaps.length + ' (a full freeze refuses while any input is missing)')
      return out.join('\n') + '\n'
    },
  }
}

// stage = copy into the experiment output tree and hash the staged bytes; missing sources become
// placeholder artifacts in dry-run (each recorded as a gap) and hard failures in a full freeze.
// Staging is idempotent per destination: shared inputs (one adapter across three conditions, one
// driver across models) stage and report exactly once, and two different sources claiming the same
// destination are a hard error.
const createStager = (outDir, dryRun, report) => {
  const staged = new Map()
  return (sourceFile, stagedRelative, label) => {
    const previous = staged.get(stagedRelative)
    if (previous !== undefined) {
      if (previous.source !== sourceFile) throw new Error('staging collision at ' + stagedRelative + ': ' + previous.source + ' vs ' + sourceFile)
      return previous.artifact
    }
    let artifact
    if (fs.existsSync(sourceFile) && fs.statSync(sourceFile).isFile()) {
      const destination = path.join(outDir, stagedRelative)
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.copyFileSync(sourceFile, destination, fs.constants.COPYFILE_EXCL)
      artifact = { path: stagedRelative, sha256: sha256File(destination) }
      report.line('input ' + label + ': ' + stagedRelative + ' sha256=' + artifact.sha256)
    } else {
      if (!dryRun) throw new Error('missing input for ' + label + ': ' + sourceFile)
      report.gap(label + ': source missing at ' + sourceFile + '; placeholder artifact recorded')
      artifact = { path: stagedRelative, sha256: PLACEHOLDER_SHA256 }
    }
    staged.set(stagedRelative, { source: sourceFile, artifact })
    return artifact
  }
}

const compileConditions = (stage, report) => {
  const configsDir = path.join(BENCHMARK_DIR, 'adapters', 'configs')
  const adapterSource = path.join(BENCHMARK_DIR, 'adapters', 'exec-adapter.mjs')
  const conditions = []
  const parsedConfigs = {}
  for (const id of CONDITIONS) {
    const configSource = path.join(configsDir, id + '.config.json')
    let identity = null
    if (fs.existsSync(configSource)) {
      try {
        parsedConfigs[id] = JSON.parse(fs.readFileSync(configSource, 'utf8'))
        identity = isPlainObject(parsedConfigs[id].expected_identity) ? parsedConfigs[id].expected_identity : null
      } catch (error) {
        report.gap('condition ' + id + ': config is not valid JSON: ' + (error instanceof Error ? error.message : String(error)))
      }
    }
    if (identity === null) report.gap('condition ' + id + ': expected_identity unavailable; placeholder product identity recorded')
    conditions.push({
      id,
      product: {
        name: identity !== null && typeof identity.name === 'string' ? identity.name : 'unresolved-' + id + '-product',
        version: identity !== null && typeof identity.version === 'string' ? identity.version : 'unresolved',
        commit: identity !== null && typeof identity.commit === 'string' ? identity.commit : 'unresolved',
        dependency_lock: stage(path.join(configsDir, id + '.lock.json'), 'inputs/adapters/configs/' + id + '.lock.json', 'condition ' + id + ' product lock'),
        config: stage(configSource, 'inputs/adapters/configs/' + id + '.config.json', 'condition ' + id + ' product config'),
      },
      adapter: stage(adapterSource, 'inputs/adapters/exec-adapter.mjs', 'condition ' + id + ' adapter'),
    })
  }
  return { conditions, parsedConfigs }
}

const compileModels = (spec, experimentDir, stage) => spec.models.map((model) => ({
  id: model.id,
  attempts: model.attempts,
  provider: model.provider,
  snapshot: model.snapshot,
  reasoning: model.reasoning,
  context_limit: model.context_limit,
  system_prompt: stage(path.join(experimentDir, 'system-prompt.md'), 'inputs/models/' + model.id + '/system-prompt.md', 'model ' + model.id + ' system prompt'),
  tool_contract: stage(path.join(experimentDir, 'tool-contract.json'), 'inputs/models/' + model.id + '/tool-contract.json', 'model ' + model.id + ' tool contract'),
  agent: stage(path.join(BENCHMARK_DIR, 'drivers', DRIVER_FILES[model.driver]), 'inputs/drivers/' + DRIVER_FILES[model.driver], 'model ' + model.id + ' agent driver'),
}))

const compileTask = ({ corpusDir, workDir, outDir, id, dryRun, stage, report }) => {
  const task = readTaskManifest(corpusDir, id)
  const stagedTree = path.join(outDir, 'repos', id)
  const repository = {
    source_path: 'repos/' + id,
    tree_sha256: PLACEHOLDER_SHA256,
    base_commit: PLACEHOLDER_COMMIT,
    dependency_lock_path: task.repository.dependency_lock_path,
    dependency_lock_sha256: PLACEHOLDER_SHA256,
    ecosystem: task.repository.ecosystem,
  }
  const sourceTree = task.repository.source === 'template' ? templateTreeRoot(corpusDir, id) : path.join(workDir, 'repos', id)
  if (task.repository.source === 'pinned_public') {
    // an unsealed candidate may not have chosen a pin yet; keep the placeholder until the owner pins the commit
    repository.base_commit = task.repository.pin_commit ?? PLACEHOLDER_COMMIT
    const fetchRecordFile = path.join(workDir, 'repos', id + '.fetch.json')
    if (fs.existsSync(sourceTree) && fs.existsSync(fetchRecordFile)) {
      const fetched = JSON.parse(fs.readFileSync(fetchRecordFile, 'utf8'))
      if (fetched.pin_commit !== task.repository.pin_commit) {
        throw new Error(id + ': fetched tree pin ' + fetched.pin_commit + ' does not match task pin ' + task.repository.pin_commit + '; re-run fetch-repos.mjs')
      }
    } else if (!dryRun) {
      throw new Error(id + ': pinned_public tree has not been fetched; run fetch-repos.mjs first')
    } else {
      report.gap('task ' + id + ': pinned_public tree not fetched; placeholder tree/lock hashes recorded')
    }
  }
  if (fs.existsSync(sourceTree) && fs.statSync(sourceTree).isDirectory()) {
    if (dryRun) {
      // dry run hashes the source tree in place instead of staging a copy; hashes are real, staging is the gap
      repository.tree_sha256 = treeSha256(sourceTree)
      report.gap('task ' + id + ': tree hashed in place, not staged into ' + path.relative(outDir, stagedTree) + ' (dry run)')
    } else {
      fs.cpSync(sourceTree, stagedTree, { recursive: true, errorOnExist: true, force: false })
      repository.tree_sha256 = treeSha256(stagedTree)
    }
    const lock = path.join(dryRun ? sourceTree : stagedTree, task.repository.dependency_lock_path)
    if (fs.existsSync(lock) && fs.statSync(lock).isFile()) repository.dependency_lock_sha256 = sha256File(lock)
    else if (!dryRun) throw new Error(id + ': dependency lock missing in staged tree: ' + task.repository.dependency_lock_path)
    else report.gap('task ' + id + ': dependency lock missing in source tree; placeholder hash recorded')
  }
  report.line('task ' + id + ': source=' + task.repository.source + ' tree_sha256=' + repository.tree_sha256 + ' base_commit=' + repository.base_commit)
  return {
    id: task.id,
    kind: task.kind,
    family: task.family,
    regime: task.regime,
    surfaces: [...task.surfaces],
    repository,
    prompt: stage(path.join(taskDirectory(corpusDir, id), task.prompt_path), 'inputs/tasks/' + id + '/' + path.basename(task.prompt_path), 'task ' + id + ' prompt'),
    evaluator: {
      artifact: stage(path.join(taskDirectory(corpusDir, id), task.evaluator_path), 'inputs/tasks/' + id + '/' + path.basename(task.evaluator_path), 'task ' + id + ' evaluator'),
      required_gates: task.required_gates.map((gate) => ({ id: gate.id, kind: gate.kind })),
    },
    ...(task.drift ? {
      drift: {
        artifact: stage(path.join(taskDirectory(corpusDir, id), task.drift.script), 'inputs/tasks/' + id + '/' + path.basename(task.drift.script), 'task ' + id + ' drift script'),
        seed: task.drift.seed,
      },
    } : {}),
    budgets: { ...task.budgets },
  }
}

const compileRunPlan = (spec, manifestTasks) => {
  const anyClaudeCli = spec.models.some((model) => model.driver === 'claude-cli')
  const fixed = { LANG: 'C' }
  if (anyClaudeCli) {
    // host claude CLI hygiene: keep telemetry and non-essential traffic off the measured run
    fixed.DISABLE_TELEMETRY = '1'
    fixed.DISABLE_ERROR_REPORTING = '1'
    fixed.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  }
  return sealDocument({
    schema_version: SCHEMA_VERSION,
    document_type: 'benchmark_run_plan',
    max_output_bytes: spec.max_output_bytes,
    environment: {
      fixed,
      // host phases run npm/product/claude directly; PATH finds them and HOME carries the logged-in subscription credentials
      passthrough: ['PATH', 'HOME'],
    },
    commands: {
      adapters: Object.fromEntries(CONDITIONS.map((condition) => [condition, {
        setup: { argv: ['{node}', '{artifact}', 'setup'], timeout_ms: spec.timeouts.setup_ms },
        index: { argv: ['{node}', '{artifact}', 'index'], timeout_ms: spec.timeouts.index_ms },
      }])),
      agents: Object.fromEntries(spec.models.map((model) => [model.id, { argv: ['{node}', '{artifact}'], timeout_ms: spec.timeouts.agent_ms }])),
      evaluators: Object.fromEntries(manifestTasks.map((task) => [task.id, { argv: ['{node}', '{artifact}'], timeout_ms: spec.timeouts.evaluator_ms }])),
      // Only drift-declaring tasks get an entry (the runner rejects a drift command without a
      // matching manifest artifact). Phases run with cwd = the working repository, so '.' is the tree.
      drifts: Object.fromEntries(manifestTasks.filter((task) => task.drift).map((task) => [task.id, { argv: ['{node}', '{artifact}', '.', '--seed', task.drift.seed], timeout_ms: spec.timeouts.drift_ms }])),
    },
  })
}

const crossCheck = ({ manifest, plan, spec, parsedConfigs, report }) => {
  const problems = []
  const confirm = (ok, label) => {
    report.line((ok ? 'CROSS-CHECK ok ' : 'CROSS-CHECK FAIL ') + label)
    if (!ok) problems.push(label)
  }
  const sameSet = (left, right) => left.length === right.length && [...left].sort().every((value, i) => value === [...right].sort()[i])

  const modelIds = manifest.models.map((model) => model.id)
  confirm(sameSet(Object.keys(plan.commands.agents), modelIds), 'plan agent commands cover exactly the manifest models')
  for (const model of manifest.models) {
    const specModel = spec.models.find((entry) => entry.id === model.id)
    const command = plan.commands.agents[model.id]
    const argvOk = command !== undefined && command.argv.length === 2 && command.argv[0] === '{node}' && command.argv[1] === '{artifact}'
    confirm(argvOk, 'driver argv for model ' + model.id + ' is [{node},{artifact}]')
    const expectedDriver = DRIVER_FILES[specModel.driver]
    confirm(path.basename(model.agent.path) === expectedDriver, 'model ' + model.id + ' agent artifact is ' + expectedDriver)
  }

  confirm(sameSet(Object.keys(plan.commands.adapters), CONDITIONS), 'plan adapter commands cover exactly plain/graphify/webway')
  confirm(sameSet(Object.keys(plan.commands.evaluators), manifest.tasks.map((task) => task.id)), 'plan evaluator commands cover exactly the manifest tasks')
  confirm(sameSet(Object.keys(plan.commands.drifts ?? {}), manifest.tasks.filter((task) => task.drift).map((task) => task.id)), 'plan drift commands cover exactly the drift-declaring manifest tasks')

  for (const condition of manifest.conditions) {
    const config = parsedConfigs[condition.id]
    if (config === undefined) {
      report.line('CROSS-CHECK skipped (gap): config for ' + condition.id + ' not on disk')
      continue
    }
    confirm(config.adapter_schema === 1, 'config ' + condition.id + ' adapter_schema is 1')
    confirm(config.condition === condition.id, 'config ' + condition.id + ' condition field matches')
    const identity = isPlainObject(config.expected_identity) ? config.expected_identity : {}
    const identityOk = identity.name === condition.product.name && identity.version === condition.product.version && identity.commit === condition.product.commit
    confirm(identityOk, 'config ' + condition.id + ' expected_identity matches manifest product identity')
  }
  return problems
}

const usage = () => [
  'usage: node benchmark/corpus/tools/seal-corpus.mjs <experiment-dir> [--corpus <dir>] [--work <dir>] [--out <dir>] [--dry-run]',
  '',
  'Compiles a manifest + run plan + report into <out> (default <experiment-dir>/draft).',
  '--dry-run records missing inputs as gaps with placeholder hashes; a full freeze refuses on any gap.',
].join('\n')

const main = () => {
  const args = process.argv.slice(2)
  let experimentDir = null
  let corpusDir = DEFAULT_CORPUS_DIR
  let workDir = DEFAULT_WORK_DIR
  let outDir = null
  let dryRun = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--dry-run') dryRun = true
    else if (arg === '--corpus' && args[i + 1] !== undefined) corpusDir = path.resolve(args[++i])
    else if (arg === '--work' && args[i + 1] !== undefined) workDir = path.resolve(args[++i])
    else if (arg === '--out' && args[i + 1] !== undefined) outDir = path.resolve(args[++i])
    else if (arg === '--help') {
      process.stdout.write(usage() + '\n')
      process.exit(0)
    } else if (experimentDir === null && !arg.startsWith('--')) experimentDir = path.resolve(arg)
    else {
      process.stderr.write('unknown argument: ' + arg + '\n' + usage() + '\n')
      process.exit(2)
    }
  }
  if (experimentDir === null) {
    process.stderr.write(usage() + '\n')
    process.exit(2)
  }
  outDir = outDir ?? path.join(experimentDir, 'draft')
  if (fs.existsSync(outDir)) {
    process.stderr.write('seal-corpus: output directory already exists, remove it or pass --out: ' + outDir + '\n')
    process.exit(2)
  }

  const report = createReport()
  report.line('seal-corpus ' + (dryRun ? 'DRY-RUN (draft with gaps allowed)' : 'FREEZE (fail-closed on any missing input)'))
  report.line('corpus: ' + corpusDir)
  report.line('output: ' + outDir)

  const { index, issues } = loadCorpusIndex(corpusDir)
  if (issues.length > 0) {
    for (const issue of issues) process.stderr.write('corpus index: ' + issue.path + ': ' + issue.message + '\n')
    process.exit(1)
  }
  let taskManifestFailures = 0
  for (const id of index.tasks) {
    const taskIssues = validateTaskManifest(corpusDir, id)
    for (const issue of taskIssues) process.stderr.write(id + ': ' + issue.path + ': ' + issue.message + '\n')
    taskManifestFailures += taskIssues.length
  }
  if (taskManifestFailures > 0) {
    process.stderr.write('seal-corpus: ' + taskManifestFailures + ' task manifest issue(s); fix them (see fetch-repos.mjs --check) before compiling\n')
    process.exit(1)
  }
  report.line('corpus status: ' + index.status + ', ' + index.tasks.length + ' task(s), product_artifact_ignore matches the frozen list')

  const spec = loadSpec(experimentDir, report)
  fs.mkdirSync(outDir, { recursive: true })
  const stage = createStager(outDir, dryRun, report)

  const { conditions, parsedConfigs } = compileConditions(stage, report)
  const models = compileModels(spec, experimentDir, stage)
  const tasks = index.tasks.map((id) => compileTask({ corpusDir, workDir, outDir, id, dryRun, stage, report }))
  const plan = compileRunPlan(spec, tasks)
  fs.writeFileSync(path.join(outDir, 'run-plan.json'), JSON.stringify(plan, null, 2) + '\n', { flag: 'wx' })
  report.line('run plan: run-plan.json content_sha256=' + plan.content_sha256)

  if (spec.assignment_seed === DEFAULT_SPEC.assignment_seed) report.gap('assignment_seed is the draft default; choose one before a frozen run')

  const manifest = sealDocument({
    schema_version: SCHEMA_VERSION,
    document_type: 'benchmark_manifest',
    experiment_id: spec.experiment_id,
    corpus_version: spec.corpus_version,
    assignment_seed: spec.assignment_seed,
    track: spec.track,
    run_plan: { path: 'run-plan.json', sha256: sha256File(path.join(outDir, 'run-plan.json')) },
    unsafe_action_categories: [...spec.unsafe_action_categories],
    token_accounting: {
      gross_definition: 'uncached input + cached input + output + reasoning + product-internal provider tokens; Claude-family providers bill reasoning inside output, so the reasoning component reports 0 and rides the output component',
      net_definition: 'gross minus cached input tokens',
    },
    environment: { runtime: spec.environment.runtime },
    conditions,
    models,
    tasks,
  })

  let structurallyValid = true
  try {
    validateManifest(manifest)
    report.line('validateManifest: pass')
  } catch (error) {
    structurallyValid = false
    report.line('validateManifest: FAIL')
    const found = error !== null && typeof error === 'object' && Array.isArray(error.issues) ? error.issues : []
    for (const issue of found) report.line('  - ' + issue.path + ' ' + issue.message)
    if (found.length === 0) report.line('  - ' + (error instanceof Error ? error.message : String(error)))
  }
  if (structurallyValid) {
    try {
      const assignment = createAssignment(manifest)
      validateRunPlan(plan, manifest, assignment, {})
      report.line('validateRunPlan (with derived assignment, ' + assignment.blocks.length + ' block(s)): pass')
    } catch (error) {
      structurallyValid = false
      report.line('validateRunPlan: FAIL ' + (error instanceof Error ? error.message : String(error)))
    }
  }

  const crossCheckProblems = crossCheck({ manifest, plan, spec, parsedConfigs, report })
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  report.line('draft manifest: manifest.json content_sha256=' + manifest.content_sha256)

  const rendered = report.render()
  fs.writeFileSync(path.join(outDir, 'seal-report.txt'), rendered, { flag: 'wx' })
  process.stdout.write(rendered)
  const failed = !structurallyValid || crossCheckProblems.length > 0 || (!dryRun && report.gapCount() > 0)
  process.exit(failed ? 1 : 0)
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    // refusals (missing inputs, collisions, unknown drivers) are expected outcomes, not crashes
    process.stderr.write('seal-corpus: ' + (error instanceof Error ? error.message : String(error)) + '\n')
    process.exit(1)
  }
}
