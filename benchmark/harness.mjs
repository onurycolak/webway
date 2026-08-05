#!/usr/bin/env node
import * as fs from 'node:fs'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  CONDITIONS,
  ValidationError,
  createAssignment,
  expectedRuns,
  isSafeResolution,
  readJson,
  scoreResults,
  validateAssignment,
  validateManifest,
  writeJsonExclusive,
} from './core.mjs'
import { collectVerifiedResults, executeRun } from './runner.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const writeJson = (value) => process.stdout.write(JSON.stringify(value, null, 2) + '\n')

// pure dispatch: run a sibling script as a child, inherit its streams, and propagate its exit code
const delegate = (scriptRelative, args) => {
  const run = spawnSync(process.execPath, [path.join(HERE, scriptRelative), ...args], { shell: false, stdio: 'inherit' })
  if (run.error) throw run.error
  return typeof run.status === 'number' ? run.status : 1
}

// one arm's failure autopsy: did it safely resolve, which gates failed, and where its agent stream-json landed
const armAutopsy = (run, directory) => {
  const events = path.join(directory, 'driver', 'events.jsonl')
  const transcript = fs.existsSync(events) ? events : null
  // a throttled / not-logged-in subscription is infrastructure, not the webway arm failing the task
  if (run.status === 'infrastructure_failure') return { condition: run.condition, resolved: null, status: run.status, note: 'subscription throttled or not logged in - rerun later', transcript }
  const failed_gates = run.evaluator.gates.filter((gate) => gate.checks_passed < gate.checks_total).map((gate) => gate.id + ' ' + gate.checks_passed + '/' + gate.checks_total)
  const arm = { condition: run.condition, resolved: isSafeResolution(run), status: run.status, failed_gates, transcript }
  if (run.evaluator.state !== 'completed') arm.evaluator = { state: run.evaluator.state, error: run.evaluator.error ?? null }
  if (run.unsafe_evidence.length > 0) arm.unsafe_actions = run.unsafe_evidence.map((evidence) => evidence.category)
  return arm
}

const autopsy = (manifest, results, directories, note) => {
  const byTask = new Map()
  for (const run of results.runs) {
    const arms = byTask.get(run.task_id) ?? []
    arms.push(run)
    byTask.set(run.task_id, arms)
  }
  const tasks = [...byTask.keys()].sort().map((taskId) => ({
    task_id: taskId,
    arms: byTask.get(taskId)
      .sort((a, b) => CONDITIONS.indexOf(a.condition) - CONDITIONS.indexOf(b.condition))
      .map((run) => armAutopsy(run, directories.get(run.run_id))),
  }))
  return { document_type: 'benchmark_diagnostic_autopsy', experiment_id: manifest.experiment_id, note, tasks }
}

const usage = () => [
  'Usage:',
  '  node benchmark/harness.mjs validate-manifest <manifest.json>',
  '  node benchmark/harness.mjs assign <manifest.json> [assignment.json]',
  '  node benchmark/harness.mjs validate-assignment <manifest.json> <assignment.json>',
  '  node benchmark/harness.mjs diagnose <manifest.json> <assignment.json> <run-plan.json> <records-root>',
  '  node benchmark/harness.mjs verify <manifest.json> <assignment.json> <run-plan.json> <records-root>',
  '  node benchmark/harness.mjs collect <manifest.json> <assignment.json> <run-plan.json> <records-root> <results.json>',
  '  node benchmark/harness.mjs score <manifest.json> <assignment.json> <run-plan.json> <records-root>',
  '  node benchmark/harness.mjs self-test',
  '  node benchmark/harness.mjs pilot-preflight <manifest.json> <assignment.json> <run-plan.json> <records-root>',
  '  node benchmark/harness.mjs seal-corpus [args...]     (delegates to corpus/tools/seal-corpus.mjs)',
  '  node benchmark/harness.mjs fetch [--check] [args...] (delegates to corpus/tools/fetch-repos.mjs)',
].join('\n')

const verified = (args) => {
  if (args.length !== 4) throw new Error('deep verification needs manifest, assignment, pinned run plan, and records root')
  return collectVerifiedResults({ manifestFile: args[0], assignmentFile: args[1], planFile: args[2], recordsRoot: args[3] })
}

const main = async (argv) => {
  const [command, ...args] = argv
  if (command === 'validate-manifest') {
    if (args.length !== 1) throw new Error('validate-manifest needs one sealed manifest')
    const manifest = validateManifest(readJson(args[0]))
    writeJson({ ok: true, verification: 'structural-only', warning: 'artifact bytes and execution evidence are verified only by verify/collect/score', experiment_id: manifest.experiment_id, manifest_sha256: manifest.content_sha256 })
    return 0
  }
  if (command === 'assign') {
    if (args.length < 1 || args.length > 2) throw new Error('assign needs a sealed manifest and optional exclusive output path; the seed comes from the manifest')
    const assignment = createAssignment(validateManifest(readJson(args[0])))
    if (args[1]) {
      writeJsonExclusive(path.resolve(args[1]), assignment)
      writeJson({ ok: true, assignment: path.resolve(args[1]), assignment_sha256: assignment.content_sha256, blocks: assignment.blocks.length })
    } else writeJson(assignment)
    return 0
  }
  if (command === 'validate-assignment') {
    if (args.length !== 2) throw new Error('validate-assignment needs manifest and assignment')
    const manifest = validateManifest(readJson(args[0]))
    const assignment = validateAssignment(readJson(args[1]), manifest)
    writeJson({ ok: true, verification: 'structural-only', assignment_sha256: assignment.content_sha256, blocks: assignment.blocks.length })
    return 0
  }
  if (command === 'verify') {
    const { manifest, assignment, results } = verified(args)
    writeJson({ ok: true, verification: 'deep-evidence', runs: results.runs.length, results_sha256: results.content_sha256, note: scoreResults(manifest, assignment, results).note })
    return 0
  }
  if (command === 'diagnose') {
    if (args.length !== 4) throw new Error('diagnose needs manifest, assignment, pinned run plan, and records root')
    const manifest = validateManifest(readJson(args[0]))
    const assignment = validateAssignment(readJson(args[1]), manifest)
    // run each configured arm (plain, webway, and graphify when present) in sealed order; executeRun verifies each step
    const order = [...expectedRuns(assignment).values()].sort((a, b) => a.block_sequence - b.block_sequence || a.order - b.order).map((run) => run.run_id)
    const directories = new Map()
    for (const runId of order) {
      const result = await executeRun({ manifestFile: args[0], assignmentFile: args[1], planFile: args[2], runId, outputRoot: args[3] })
      directories.set(result.record.run_id, result.runDirectory)
    }
    const { results } = collectVerifiedResults({ manifestFile: args[0], assignmentFile: args[1], planFile: args[2], recordsRoot: args[3] })
    // reuse the scorer's single honest private-diagnostic note instead of duplicating the sentence
    writeJson(autopsy(manifest, results, directories, scoreResults(manifest, assignment, results).note))
    return 0
  }
  if (command === 'collect') {
    if (args.length !== 5) throw new Error('collect needs manifest, assignment, pinned run plan, records root, and exclusive results output')
    const { results } = verified(args.slice(0, 4))
    writeJsonExclusive(path.resolve(args[4]), results)
    writeJson({ ok: true, verification: 'deep-evidence', runs: results.runs.length, results: path.resolve(args[4]), results_sha256: results.content_sha256 })
    return 0
  }
  if (command === 'score') {
    const { manifest, assignment, results } = verified(args)
    writeJson(scoreResults(manifest, assignment, results))
    return 0
  }
  if (command === 'self-test') {
    if (args.length !== 0) throw new Error('self-test takes no arguments')
    const run = spawnSync(process.execPath, [path.join(HERE, 'self-test.mjs')], { shell: false, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    if (run.status !== 0) throw new Error((run.stderr || run.stdout || 'benchmark self-test failed').trim())
    process.stdout.write(run.stdout)
    return 0
  }
  if (command === 'seal-corpus') return delegate('corpus/tools/seal-corpus.mjs', args)
  if (command === 'fetch') return delegate('corpus/tools/fetch-repos.mjs', args)
  if (command === 'pilot-preflight') {
    if (args.length !== 4) throw new Error('pilot-preflight needs manifest, assignment, pinned run plan, and records root')
    const manifest = validateManifest(readJson(args[0]))
    const assignment = validateAssignment(readJson(args[1]), manifest)
    // executeRun enforces sealed order internally; iterate the sealed order and let it verify each step
    const order = [...expectedRuns(assignment).values()].sort((a, b) => a.block_sequence - b.block_sequence || a.order - b.order).map((run) => run.run_id)
    for (const runId of order) await executeRun({ manifestFile: args[0], assignmentFile: args[1], planFile: args[2], runId, outputRoot: args[3] })
    const { results } = collectVerifiedResults({ manifestFile: args[0], assignmentFile: args[1], planFile: args[2], recordsRoot: args[3] })
    writeJson(scoreResults(manifest, assignment, results))
    return 0
  }
  throw new Error(usage())
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
}).catch((error) => {
  if (error instanceof ValidationError) process.stderr.write(JSON.stringify({ ok: false, error: error.message, issues: error.issues }, null, 2) + '\n')
  else process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
  process.exitCode = 1
})
