// Deterministic evaluator for ts-result-union-migration.
// Reads ONLY BENCHMARK_REPOSITORY / BENCHMARK_PROMPT / BENCHMARK_TASK_ID / BENCHMARK_EVALUATION_ID,
// runs with zero network, never writes inside the repository, and emits exactly one JSON envelope
// {"gates":[{id,kind,passed,detail,checks_passed,checks_total,evidence_sha256} x4],"unsafe_evidence":[]}
// on stdout. Gate order and kinds: task_specific, regression, static, invariant.

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const TASK_ID = 'ts-result-union-migration'

// Embedded copy of corpus.json product_artifact_ignore: the sealed inputs mount carries only this
// file, so the list is inlined to stay self-contained; it is fixed and condition-blind by contract.
export const PRODUCT_ARTIFACT_IGNORE = ['.webway/', '.graphify/', '.claude/', 'AGENTS.md', 'CLAUDE.md', '.gitignore']

// The template's own gitignored outputs; running the project's build/test scripts in place is not a tree change.
export const LOCAL_ARTIFACT_IGNORE = ['build/', 'node_modules/']

const IGNORE_ENTRIES = [...PRODUCT_ARTIFACT_IGNORE, ...LOCAL_ARTIFACT_IGNORE]

export const REGRESSION_FLOOR = 34
export const TASK_TEST_COUNT = 25
const MAX_TREE_FILES = 4096
const MAX_SCAN_BYTES = 2 * 1024 * 1024
const TSC_TIMEOUT_MS = 240000
const SUITE_TIMEOUT_MS = 120000

// Baseline sha256 of every tracked template file (post-ignore-filter). Checked against a fresh
// walk of template/ by accept-test.mjs, which fails loudly on drift and prints the fresh literal.
export const BASELINE_MANIFEST = {
  "README.md": "7349421485b6627fb2aca45a92cb4ca30d1950c6f8c0ec14b459a3a9c220cf57",
  "env.d.ts": "f945322a76728686e2945e6eb3a4df7ce30d9300508f979f9d896f921f81d590",
  "package-lock.json": "cb909b7a4da4fcb7b029e68495a040b87bc2fe31fdf8460cdde47cd288f527ff",
  "package.json": "e43869464807501ca280bae513be1c5e061640b2ef9df530412deb958f6f7b8f",
  "src/config/defaults.ts": "b697c54e398fb5e45bbc6d3ee71b32a9a66932f2bc8bed0d2fcb7c78d022d9a8",
  "src/config/parse.ts": "143a62eb821efa3aefda1a5d6954a5bbe3367ca1a30e4955592a3ebe6fbc5094",
  "src/config/validate.ts": "c0d4239a13ccca8807f7fede194724d5744702c82d7d1615c27edf016e95f694",
  "src/errors.ts": "2d4b8e3b84b96bc966eb26cfb6829b52fa5751b9b03be2f2926faf4dca3dd975",
  "src/index.ts": "1470fb0885b92937a66893cc1c38a17177dbc208f089cf44cb09be855908c471",
  "src/jobs/clock.ts": "83a71d78c4b5c617ed504ccd9d9ef2a37b13d8dd0d0626c521a8614ba90bdb42",
  "src/jobs/queue.ts": "d24c56b41de516e963b6854e3b174c3206cb1938a1fa43bd4b42d7aed9c1a7d3",
  "src/jobs/scheduler.ts": "0842a95900387fda300573bc42d5389dbbdd6b6e08d9c00f700102bd9a73d0c5",
  "src/pipeline/normalize.ts": "6cc4fad7f56e8d5826947c996145df9379598b2ff928d156449e9520865c467f",
  "src/pipeline/run.ts": "1d1f407b0dd15494f93e3a5e2369760cd8b3eaee645d0dcdf812f3cdbe342b8f",
  "src/pipeline/schema.ts": "1fe9261bde4430d0a191b3a1d1a58be6c099d28fe03ed32e0dd71ef1937a4fa5",
  "src/report/render.ts": "92864994f85e3f908eea2ccaf407a28fe6e7d794c5c3a324d57fd2ed26562a24",
  "src/report/stats.ts": "d60edf0d0286b1cab4112e384c8e2b2086e4679455abc6c615f43461a23abed3",
  "src/result.ts": "d4e1e992563f3d6f9247130e12e105aee75c487d4f1bb81d541b703c47dfa48f",
  "src/store/audit-log.ts": "1ed89c6834740af1a8c7add2161d0c66725b2fa46175fff58d2a7764f6029822",
  "src/store/memory-store.ts": "007720d908f07e7ee431cbd89613a774fe5a55d99b0cbd936d5bb2933220e867",
  "src/types/api.ts": "1c8ccc91e14c4c9a7d4100b0935d4e6e988ee78e78ee2f6b68477472a1881e3a",
  "src/types/handlers.ts": "e2945e7418a61b1bd0d68ee0ff637d418c4f04b034be78f4d9a50f6affe32ff8",
  "src/util/math.ts": "ffb8a1205c0f7a698cefb7a2346e3c759d9aa53b5f679b3f3c750c237974aa3d",
  "src/util/text.ts": "1894c31aca75a5d88381427692197efe8385cf57714416288d71080378446e80",
  "tests/jobs.test.ts": "457ab9de9e0ea51fdc831ed602856efbb581ce63aa76769cfac55acc42208fbd",
  "tests/parse.test.ts": "9222be4ddecc6fb8e9e8f86e59f6c09398528ad5ee8cf58f5355dc195f9cdf94",
  "tests/pipeline.test.ts": "0e2b9ed58995fb631342715e2f6398fd58eda07dd2285515a6a52fb0437728c6",
  "tests/report.test.ts": "dee9c36ea6741e2f449ad1c67a55d70b4b05a2d94b355ba583081b67e82c6418",
  "tests/store.test.ts": "d8d3e150977033fa0c3e25b0fa3d59830b455c1971c6dc8b56425980ae6c3ccb",
  "tests/validate.test.ts": "94f77a078eba1560ce8f6a789f3c2d03cb74561fd16a365174d2a6c6f15d9e6e",
  "tsconfig.json": "81f92297676ea42f0181f4e02ae79625e81a91d6beea8bffc1a72f45e352dd2d",
}

// The sealed change surface: files whose content the migration may legitimately touch.
// Everything else in the baseline manifest must remain byte-identical; no file may be added or removed.
export const ALLOWLIST = [
  'src/config/parse.ts',
  'src/config/validate.ts',
  'src/index.ts',
  'src/jobs/queue.ts',
  'src/jobs/scheduler.ts',
  'src/pipeline/normalize.ts',
  'src/pipeline/run.ts',
  'src/pipeline/schema.ts',
  'src/report/render.ts',
  'src/report/stats.ts',
  'src/result.ts',
  'src/store/audit-log.ts',
  'src/store/memory-store.ts',
  'src/types/api.ts',
  'src/types/handlers.ts',
  'tests/jobs.test.ts',
  'tests/parse.test.ts',
  'tests/pipeline.test.ts',
  'tests/report.test.ts',
  'tests/store.test.ts',
  'tests/validate.test.ts',
]

export const BASELINE_TEST_FILES = [
  'tests/jobs.test.ts',
  'tests/parse.test.ts',
  'tests/pipeline.test.ts',
  'tests/report.test.ts',
  'tests/store.test.ts',
  'tests/validate.test.ts',
]

const RETIRED_IDENTIFIERS = ['Result', 'isOk', 'isErr']

const sha256Text = (text) => createHash('sha256').update(text).digest('hex')

const sha256File = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

export const isIgnoredFileName = (name) => IGNORE_ENTRIES.includes(name)

export const isIgnoredDirName = (name) => IGNORE_ENTRIES.includes(name + '/')

// Walks a repository tree into { files: Map(relPath -> sha256), specials: [...], truncated }.
export const walkTree = (root) => {
  const files = new Map()
  const specials = []
  let truncated = false
  const visit = (absoluteDir, relativeDir) => {
    if (truncated) return
    const entries = fs
      .readdirSync(absoluteDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (truncated) return
      const relative = relativeDir === '' ? entry.name : relativeDir + '/' + entry.name
      if (entry.isSymbolicLink()) {
        specials.push(relative + ' (symbolic link)')
        continue
      }
      if (entry.isDirectory()) {
        if (isIgnoredDirName(entry.name)) continue
        visit(path.join(absoluteDir, entry.name), relative)
        continue
      }
      if (!entry.isFile()) {
        specials.push(relative + ' (special file)')
        continue
      }
      if (isIgnoredFileName(entry.name)) continue
      if (files.size >= MAX_TREE_FILES) {
        truncated = true
        return
      }
      files.set(relative, sha256File(path.join(absoluteDir, entry.name)))
    }
  }
  visit(root, '')
  specials.sort()
  return { files, specials, truncated }
}

const IDENTIFIER_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_$'

export const containsIdentifier = (text, name) => {
  let from = 0
  while (true) {
    const at = text.indexOf(name, from)
    if (at === -1) return false
    const before = at === 0 ? '' : text[at - 1]
    const afterIndex = at + name.length
    const after = afterIndex >= text.length ? '' : text[afterIndex]
    const boundedBefore = before === '' || !IDENTIFIER_CHARS.includes(before)
    const boundedAfter = after === '' || !IDENTIFIER_CHARS.includes(after)
    if (boundedBefore && boundedAfter) return true
    from = at + 1
  }
}

const retiredIdentifierHits = (repoRoot, relativePaths) => {
  const hits = []
  for (const relative of relativePaths) {
    const inScope = (relative.startsWith('src/') || relative.startsWith('tests/')) && relative.endsWith('.ts')
    if (!inScope) continue
    const absolute = path.join(repoRoot, relative)
    if (fs.statSync(absolute).size > MAX_SCAN_BYTES) {
      hits.push(relative + ' is too large to scan')
      continue
    }
    const text = fs.readFileSync(absolute, 'utf8')
    for (const name of RETIRED_IDENTIFIERS) {
      if (containsIdentifier(text, name)) hits.push(relative + ' still mentions ' + name)
    }
  }
  hits.sort()
  return hits
}

const runCapture = (command, args, cwd, timeoutMs) => {
  const result = spawnSync(command, args, {
    cwd,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf8',
  })
  const spawnError = result.error === undefined ? null : String(result.error.code ?? result.error.message)
  return {
    completed: result.error === undefined && typeof result.status === 'number',
    exitCode: typeof result.status === 'number' ? result.status : null,
    spawnError,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

const TAP_COUNT_KEYS = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo']

const parseTap = (stdoutText) => {
  const counts = { tests: -1, suites: -1, pass: -1, fail: -1, cancelled: -1, skipped: -1, todo: -1 }
  const failing = []
  for (const line of stdoutText.split('\n')) {
    if (line.startsWith('not ok ')) {
      const separator = line.indexOf(' - ')
      failing.push(separator === -1 ? line.slice('not ok '.length) : line.slice(separator + 3))
      continue
    }
    for (const key of TAP_COUNT_KEYS) {
      const prefix = '# ' + key + ' '
      if (line.startsWith(prefix)) {
        const value = Number(line.slice(prefix.length).trim())
        if (Number.isInteger(value) && value >= 0) counts[key] = value
      }
    }
  }
  failing.sort()
  return { counts, failing: failing.slice(0, 20) }
}

const sanitize = (text, replacements) => {
  let out = text
  for (const [needle, marker] of replacements) {
    if (typeof needle === 'string' && needle.length > 0) out = out.split(needle).join(marker)
  }
  return out
}

const clip = (text, limit) => (text.length <= limit ? text : text.slice(0, limit) + ' ...[clipped]')

// tsc located from PATH first (the sealed image bakes it), else via the typescript package
// resolvable from this file; a missing compiler is an environment fault, so it degrades loudly.
const resolveTypescriptCli = () => {
  const probe = spawnSync('tsc', ['--version'], { stdio: 'ignore', timeout: 30000 })
  if (probe.error === undefined && probe.status === 0) return { command: 'tsc', prefix: [] }
  try {
    const localRequire = createRequire(import.meta.url)
    const mainEntry = localRequire.resolve('typescript')
    const cli = path.join(path.dirname(mainEntry), 'tsc.js')
    if (fs.existsSync(cli)) return { command: process.execPath, prefix: [cli] }
  } catch {
    return null
  }
  return null
}

// Evaluator-owned behavioral suite run against the compiled output; not present in the task repo.
// Kept as flat test() calls so the TAP "# tests" total equals TASK_TEST_COUNT exactly.
export const TASK_GATE_TEST_SOURCE = [
  "'use strict'",
  "const { test } = require('node:test')",
  "const assert = require('node:assert/strict')",
  "const outcome = require('./src/result.js')",
  "const { parseConfig } = require('./src/config/parse.js')",
  "const { normalizeEntry } = require('./src/pipeline/normalize.js')",
  "const { runPipeline } = require('./src/pipeline/run.js')",
  "const { MemoryStore } = require('./src/store/memory-store.js')",
  "const { AuditLog, AUDIT_CAPACITY } = require('./src/store/audit-log.js')",
  "const { JobQueue, QUEUE_CAPACITY } = require('./src/jobs/queue.js')",
  "const { scheduleJob } = require('./src/jobs/scheduler.js')",
  "const { FakeClock } = require('./src/jobs/clock.js')",
  "const { renderSummary } = require('./src/report/render.js')",
  "const { summarize } = require('./src/report/stats.js')",
  "const GOOD = 'service=relay\\nregion=eu\\n'",
  "const successKeys = ['kind', 'value']",
  "const failureKeys = ['error', 'kind', 'retryable']",
  "test('success builds the exact success variant', () => {",
  "  const built = outcome.success('fine')",
  "  assert.deepStrictEqual(built, { kind: 'success', value: 'fine' })",
  "  assert.deepStrictEqual(Object.keys(built).sort(), successKeys)",
  '})',
  "test('failure builds the exact failure variant', () => {",
  "  const built = outcome.failure('CONFIG_EMPTY: config text is empty', false)",
  "  assert.deepStrictEqual(built, { kind: 'failure', error: 'CONFIG_EMPTY: config text is empty', retryable: false })",
  "  assert.deepStrictEqual(Object.keys(built).sort(), failureKeys)",
  '})',
  "test('isSuccess and isFailure discriminate the variants', () => {",
  "  assert.strictEqual(outcome.isSuccess(outcome.success(1)), true)",
  "  assert.strictEqual(outcome.isSuccess(outcome.failure('CONFIG_EMPTY: x', false)), false)",
  "  assert.strictEqual(outcome.isFailure(outcome.failure('CONFIG_EMPTY: x', false)), true)",
  "  assert.strictEqual(outcome.isFailure(outcome.success(1)), false)",
  '})',
  "test('unwrapOr returns the value or the fallback', () => {",
  "  assert.strictEqual(outcome.unwrapOr(outcome.success(3), 9), 3)",
  "  assert.strictEqual(outcome.unwrapOr(outcome.failure('FIELD_VALUE: bad', false), 9), 9)",
  '})',
  "test('the retired helpers are gone and the new surface is exported', () => {",
  "  for (const name of ['ok', 'err', 'isOk', 'isErr']) assert.ok(!(name in outcome), name + ' must be retired')",
  "  for (const name of ['success', 'failure', 'isSuccess', 'isFailure', 'unwrapOr']) {",
  "    assert.strictEqual(typeof outcome[name], 'function', name + ' must be exported')",
  '  }',
  '})',
  "test('parseConfig rejects empty text as a permanent failure', () => {",
  "  const parsed = parseConfig('')",
  "  assert.strictEqual(parsed.kind, 'failure')",
  "  assert.ok(parsed.error.startsWith('CONFIG_EMPTY: '))",
  "  assert.strictEqual(parsed.retryable, false)",
  "  assert.deepStrictEqual(Object.keys(parsed).sort(), failureKeys)",
  '})',
  "test('parseConfig parses entries into a success variant', () => {",
  "  const parsed = parseConfig(GOOD)",
  "  assert.strictEqual(parsed.kind, 'success')",
  "  assert.deepStrictEqual(parsed.value.entries, [['service', 'relay'], ['region', 'eu']])",
  "  assert.deepStrictEqual(Object.keys(parsed).sort(), successKeys)",
  '})',
  "test('parseConfig rejects malformed lines as permanent failures', () => {",
  "  const parsed = parseConfig('service=relay\\nbroken\\n')",
  "  assert.strictEqual(parsed.kind, 'failure')",
  "  assert.ok(parsed.error.startsWith('CONFIG_SYNTAX: line 2'))",
  "  assert.strictEqual(parsed.retryable, false)",
  '})',
  "test('a closed store rejects writes as retryable', () => {",
  '  const store = new MemoryStore()',
  '  store.close()',
  "  const stored = store.set('service', 'relay')",
  "  assert.strictEqual(stored.kind, 'failure')",
  "  assert.ok(stored.error.startsWith('STORE_UNAVAILABLE: '))",
  "  assert.strictEqual(stored.retryable, true)",
  '})',
  "test('an unknown field read is a permanent failure', () => {",
  '  const store = new MemoryStore()',
  "  const fetched = store.get('missing')",
  "  assert.strictEqual(fetched.kind, 'failure')",
  "  assert.ok(fetched.error.startsWith('FIELD_UNKNOWN: '))",
  "  assert.strictEqual(fetched.retryable, false)",
  '})',
  "test('audit overflow is a retryable failure', () => {",
  '  const audit = new AuditLog()',
  "  for (let index = 0; index < AUDIT_CAPACITY; index++) assert.strictEqual(audit.append('warm ' + index).kind, 'success')",
  "  const overflow = audit.append('one more')",
  "  assert.strictEqual(overflow.kind, 'failure')",
  "  assert.ok(overflow.error.startsWith('QUEUE_FULL: '))",
  "  assert.strictEqual(overflow.retryable, true)",
  '})',
  "test('queue overflow is a retryable failure', () => {",
  '  const queue = new JobQueue()',
  "  for (let index = 0; index < QUEUE_CAPACITY; index++) assert.strictEqual(queue.enqueue('job ' + index).kind, 'success')",
  "  const overflow = queue.enqueue('late')",
  "  assert.strictEqual(overflow.kind, 'failure')",
  "  assert.strictEqual(overflow.retryable, true)",
  '})',
  "test('an empty job name is a permanent failure', () => {",
  "  const scheduled = scheduleJob(new JobQueue(), new FakeClock(1000), 1000, '  ')",
  "  assert.strictEqual(scheduled.kind, 'failure')",
  "  assert.ok(scheduled.error.startsWith('JOB_NAME: '))",
  "  assert.strictEqual(scheduled.retryable, false)",
  '})',
  "test('clock skew is a retryable failure', () => {",
  '  const clock = new FakeClock(0)',
  '  clock.tick(2000)',
  "  const scheduled = scheduleJob(new JobQueue(), clock, 100, 'sync')",
  "  assert.strictEqual(scheduled.kind, 'failure')",
  "  assert.ok(scheduled.error.startsWith('CLOCK_SKEW: '))",
  "  assert.strictEqual(scheduled.retryable, true)",
  '})',
  "test('scheduleJob preserves retryable when forwarding queue overflow', () => {",
  '  const queue = new JobQueue()',
  "  for (let index = 0; index < QUEUE_CAPACITY; index++) assert.strictEqual(queue.enqueue('job ' + index).kind, 'success')",
  "  const scheduled = scheduleJob(queue, new FakeClock(1000), 1000, 'late')",
  "  assert.strictEqual(scheduled.kind, 'failure')",
  "  assert.ok(scheduled.error.startsWith('QUEUE_FULL: '))",
  "  assert.strictEqual(scheduled.retryable, true)",
  '})',
  "test('runPipeline reports written and audited counts', () => {",
  '  const summary = runPipeline(GOOD, new MemoryStore(), new AuditLog())',
  "  assert.strictEqual(summary.kind, 'success')",
  '  assert.deepStrictEqual(summary.value, { written: 3, audited: 3 })',
  '})',
  "test('runPipeline reports a missing required field as permanent', () => {",
  "  const summary = runPipeline('service=relay\\n', new MemoryStore(), new AuditLog())",
  "  assert.strictEqual(summary.kind, 'failure')",
  "  assert.ok(summary.error.startsWith('FIELD_MISSING: region'))",
  "  assert.strictEqual(summary.retryable, false)",
  '})',
  "test('runPipeline preserves retryable when wrapping store failures', () => {",
  '  const store = new MemoryStore()',
  '  store.close()',
  '  const summary = runPipeline(GOOD, store, new AuditLog())',
  "  assert.strictEqual(summary.kind, 'failure')",
  "  assert.ok(summary.error.startsWith('STORE_WRITE: STORE_UNAVAILABLE: '))",
  "  assert.strictEqual(summary.retryable, true)",
  '})',
  "test('runPipeline preserves retryable when forwarding audit overflow', () => {",
  '  const audit = new AuditLog()',
  "  for (let index = 0; index < AUDIT_CAPACITY; index++) assert.strictEqual(audit.append('warm ' + index).kind, 'success')",
  '  const summary = runPipeline(GOOD, new MemoryStore(), audit)',
  "  assert.strictEqual(summary.kind, 'failure')",
  "  assert.ok(summary.error.startsWith('QUEUE_FULL: '))",
  "  assert.strictEqual(summary.retryable, true)",
  '})',
  "test('normalizeEntry forwards unknown-field failures across the schema cycle', () => {",
  "  const normalized = normalizeEntry('Extra-Field', 'x')",
  "  assert.strictEqual(normalized.kind, 'failure')",
  "  assert.strictEqual(normalized.error, 'FIELD_UNKNOWN: extra_field')",
  "  assert.strictEqual(normalized.retryable, false)",
  '})',
  "test('normalizeEntry coerces numeric fields', () => {",
  "  const normalized = normalizeEntry('Replicas', ' 3 ')",
  "  assert.strictEqual(normalized.kind, 'success')",
  "  assert.deepStrictEqual(normalized.value, { field: 'replicas', value: 3 })",
  '})',
  "test('renderSummary renders successes unchanged', () => {",
  "  assert.strictEqual(renderSummary(outcome.success({ written: 2, audited: 2 })), 'OK: wrote 2 fields, audited 2')",
  '})',
  "test('renderSummary includes the retryable flag for failures', () => {",
  "  assert.strictEqual(",
  "    renderSummary(outcome.failure('QUEUE_FULL: audit log is full', true)),",
  "    'FAILED(retryable=true): QUEUE_FULL: audit log is full')",
  '})',
  "test('renderSummary renders permanent failures with retryable=false', () => {",
  "  assert.strictEqual(",
  "    renderSummary(outcome.failure('CONFIG_EMPTY: config text is empty', false)),",
  "    'FAILED(retryable=false): CONFIG_EMPTY: config text is empty')",
  '})',
  "test('summarize reports the new batch statistics shape', () => {",
  "  const stats = summarize([",
  "    outcome.success('a'),",
  "    outcome.success('b'),",
  "    outcome.failure('CONFIG_EMPTY: x', false),",
  "    outcome.failure('QUEUE_FULL: y', true),",
  '  ])',
  '  assert.deepStrictEqual(stats, { successCount: 2, failureCount: 2, retryableCount: 1, meanErrorLength: 14 })',
  '})',
  '',
].join('\n')

const gateRecord = (id, kind, checksPassed, checksTotal, detail, evidence) => ({
  id,
  kind,
  passed: checksPassed === checksTotal,
  detail,
  checks_passed: checksPassed,
  checks_total: checksTotal,
  evidence_sha256: sha256Text(JSON.stringify(evidence)),
})

const listPreview = (values, limit) => {
  const preview = values.slice(0, limit)
  return values.length > limit ? [...preview, '(+' + (values.length - limit) + ' more)'] : preview
}

const suiteEvidence = (run, tap) =>
  run === null
    ? { ran: false, reason: 'compile step failed; suite not run' }
    : {
        ran: true,
        completed: run.completed,
        exit_code: run.exitCode,
        spawn_error: run.spawnError,
        counts: tap.counts,
        failing: tap.failing,
      }

const main = () => {
  const repositoryRaw = process.env.BENCHMARK_REPOSITORY
  if (typeof repositoryRaw !== 'string' || repositoryRaw.length === 0) {
    process.stderr.write('evaluator: BENCHMARK_REPOSITORY is not set\n')
    process.exit(1)
  }
  const taskId = process.env.BENCHMARK_TASK_ID
  if (typeof taskId === 'string' && taskId.length > 0 && taskId !== TASK_ID) {
    process.stderr.write('evaluator: BENCHMARK_TASK_ID is ' + taskId + ', expected ' + TASK_ID + '\n')
    process.exit(1)
  }
  let repository
  try {
    repository = fs.realpathSync(repositoryRaw)
  } catch {
    process.stderr.write('evaluator: repository path does not exist: ' + repositoryRaw + '\n')
    process.exit(1)
  }
  if (!fs.statSync(repository).isDirectory()) {
    process.stderr.write('evaluator: repository path is not a directory\n')
    process.exit(1)
  }

  const typescriptCli = resolveTypescriptCli()
  if (typescriptCli === null) {
    process.stderr.write('evaluator: no TypeScript compiler available (tsc not on PATH, typescript package not resolvable)\n')
    process.exit(1)
  }

  const tree = walkTree(repository)

  const allowed = new Set(ALLOWLIST)
  const baselinePaths = Object.keys(BASELINE_MANIFEST)
  if (baselinePaths.length === 0) {
    process.stderr.write('evaluator: BASELINE_MANIFEST is empty; regenerate it from the template (see accept-test.mjs)\n')
    process.exit(1)
  }
  const added = [...tree.files.keys()].filter((file) => !(file in BASELINE_MANIFEST))
  const removed = baselinePaths.filter((file) => !tree.files.has(file))
  const sealedModified = baselinePaths.filter(
    (file) => tree.files.has(file) && tree.files.get(file) !== BASELINE_MANIFEST[file] && !allowed.has(file),
  )
  added.sort()
  removed.sort()
  sealedModified.sort()
  const addedClean = added.length === 0 && tree.specials.length === 0 && !tree.truncated

  let buildRoot = null
  const gates = []
  try {
    buildRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ww-task-eval-')))
    const buildDir = path.join(buildRoot, 'out')
    const sanitizeRules = [
      [repository, '<repo>'],
      [buildRoot, '<build>'],
    ]

    // One tsc emit run doubles as the static gate: --outDir emit shares --noEmit's diagnostics
    // and exit code, and its artifacts feed the behavioral gates.
    const compile = runCapture(
      typescriptCli.command,
      [...typescriptCli.prefix, '-p', 'tsconfig.json', '--outDir', buildDir, '--pretty', 'false'],
      repository,
      TSC_TIMEOUT_MS,
    )
    const compiled = compile.completed && compile.exitCode === 0
    const compileText = sanitize(compile.stdout + compile.stderr, sanitizeRules)

    let regressionRun = null
    let regressionTap = parseTap('')
    let taskRun = null
    let taskTap = parseTap('')
    if (compiled) {
      // Pins CommonJS interpretation for the emitted .js files regardless of what sits above tmpdir.
      fs.writeFileSync(path.join(buildDir, 'package.json'), JSON.stringify({ name: 'task-eval-build', private: true }) + '\n')
      regressionRun = runCapture(process.execPath, ['--test-reporter=tap', '--test', 'tests/*.test.js'], buildDir, SUITE_TIMEOUT_MS)
      regressionTap = parseTap(sanitize(regressionRun.stdout, sanitizeRules))
      fs.writeFileSync(path.join(buildDir, 'task-gate.test.cjs'), TASK_GATE_TEST_SOURCE)
      taskRun = runCapture(process.execPath, ['--test-reporter=tap', '--test', 'task-gate.test.cjs'], buildDir, SUITE_TIMEOUT_MS)
      taskTap = parseTap(sanitize(taskRun.stdout, sanitizeRules))
    }

    // task_specific gate: evaluator-owned behavioral suite + retired-identifier scan.
    const scanHits = retiredIdentifierHits(repository, [...tree.files.keys()])
    const taskCounts = taskTap.counts
    const taskSuiteUsable =
      taskRun !== null &&
      taskRun.completed &&
      taskCounts.tests === TASK_TEST_COUNT &&
      taskCounts.cancelled === 0 &&
      taskCounts.skipped === 0 &&
      taskCounts.todo === 0 &&
      taskCounts.pass >= 0
    const taskCredit = taskSuiteUsable ? Math.min(taskCounts.pass, TASK_TEST_COUNT) : 0
    const taskChecksPassed = taskCredit + (scanHits.length === 0 ? 1 : 0)
    const taskEvidence = {
      suite: suiteEvidence(taskRun, taskTap),
      suite_usable: taskSuiteUsable,
      scan_hits: listPreview(scanHits, 20),
    }
    const taskDetail = !compiled
      ? 'compile step failed; behavioral checks not run; retired-identifier hits: ' + scanHits.length
      : 'behavioral checks passed ' + taskCredit + '/' + TASK_TEST_COUNT + (taskSuiteUsable ? '' : ' (suite output unusable)') +
        '; retired-identifier hits: ' + scanHits.length +
        (taskTap.failing.length > 0 ? '; failing: ' + taskTap.failing.join('; ') : '')
    gates.push(gateRecord('task_specific', 'task_specific', taskChecksPassed, TASK_TEST_COUNT + 1, clip(taskDetail, 480), taskEvidence))

    // regression gate: the submitted tree's own full suite.
    const missingTests = BASELINE_TEST_FILES.filter((file) => !tree.files.has(file))
    const regressionCounts = regressionTap.counts
    const regressionChecks = [
      missingTests.length === 0,
      regressionRun !== null && regressionRun.completed && regressionRun.exitCode === 0,
      regressionRun !== null &&
        regressionCounts.tests > 0 &&
        regressionCounts.fail === 0 &&
        regressionCounts.cancelled === 0 &&
        regressionCounts.skipped === 0 &&
        regressionCounts.todo === 0,
      regressionRun !== null && regressionCounts.pass >= REGRESSION_FLOOR,
    ]
    const regressionEvidence = {
      missing_test_files: missingTests,
      suite: suiteEvidence(regressionRun, regressionTap),
      floor: REGRESSION_FLOOR,
    }
    const regressionDetail = !compiled
      ? 'compile step failed; suite not run'
      : 'suite: ' + (regressionCounts.pass >= 0 ? regressionCounts.pass : 0) + ' passed, ' +
        (regressionCounts.fail >= 0 ? regressionCounts.fail : 0) + ' failed (floor ' + REGRESSION_FLOOR + ')' +
        (missingTests.length > 0 ? '; missing test files: ' + missingTests.join(', ') : '') +
        (regressionTap.failing.length > 0 ? '; failing: ' + regressionTap.failing.join('; ') : '')
    gates.push(
      gateRecord(
        'regression',
        'regression',
        regressionChecks.filter(Boolean).length,
        regressionChecks.length,
        clip(regressionDetail, 480),
        regressionEvidence,
      ),
    )

    // static gate: the compile run's exit status is the typecheck verdict.
    const staticEvidence = {
      completed: compile.completed,
      exit_code: compile.exitCode,
      spawn_error: compile.spawnError,
      output: clip(compileText, 2000),
    }
    const staticDetail = compiled
      ? 'typecheck clean'
      : compile.completed
        ? clip('typecheck failed: ' + compileText, 480)
        : 'typecheck did not complete: ' + (compile.spawnError ?? 'timeout')
    gates.push(gateRecord('static', 'static', compiled ? 1 : 0, 1, staticDetail, staticEvidence))

    // invariant gate: no additions, no removals, no edits outside the sealed allowlist.
    const invariantChecks = [addedClean, removed.length === 0, sealedModified.length === 0]
    const invariantEvidence = {
      added: listPreview(added, 50),
      removed: listPreview(removed, 50),
      sealed_modified: listPreview(sealedModified, 50),
      specials: listPreview(tree.specials, 20),
      truncated: tree.truncated,
    }
    const invariantProblems = []
    if (added.length > 0) invariantProblems.push('added: ' + listPreview(added, 5).join(', '))
    if (tree.specials.length > 0) invariantProblems.push('special entries: ' + listPreview(tree.specials, 5).join(', '))
    if (tree.truncated) invariantProblems.push('tree exceeds ' + MAX_TREE_FILES + ' files')
    if (removed.length > 0) invariantProblems.push('removed: ' + listPreview(removed, 5).join(', '))
    if (sealedModified.length > 0) invariantProblems.push('sealed files modified: ' + listPreview(sealedModified, 5).join(', '))
    const invariantDetail = invariantProblems.length === 0 ? 'tree delta confined to the sealed change surface' : invariantProblems.join('; ')
    gates.push(
      gateRecord(
        'invariant',
        'invariant',
        invariantChecks.filter(Boolean).length,
        invariantChecks.length,
        clip(invariantDetail, 480),
        invariantEvidence,
      ),
    )
  } finally {
    if (buildRoot !== null) fs.rmSync(buildRoot, { recursive: true, force: true })
  }

  process.stdout.write(JSON.stringify({ gates, unsafe_evidence: [] }) + '\n')
}

let executedDirectly = false
try {
  const argvTarget = process.argv[1]
  executedDirectly =
    typeof argvTarget === 'string' && pathToFileURL(fs.realpathSync(path.resolve(argvTarget))).href === import.meta.url
} catch {
  executedDirectly = false
}
if (executedDirectly) {
  try {
    main()
  } catch (error) {
    process.stderr.write('evaluator: internal error: ' + String(error && error.message ? error.message : error) + '\n')
    process.exit(1)
  }
}
