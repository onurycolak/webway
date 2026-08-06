// Deterministic evaluator for ts-warm-index-drift.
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

export const TASK_ID = 'ts-warm-index-drift'

// Embedded copy of corpus.json product_artifact_ignore: the sealed inputs mount carries only this
// file, so the list is inlined to stay self-contained; it is fixed and condition-blind by contract.
export const PRODUCT_ARTIFACT_IGNORE = ['.webway/', '.graphify/', '.claude/', 'AGENTS.md', 'CLAUDE.md', '.gitignore']

// The template's own gitignored outputs; running the project's build/test scripts in place is not a tree change.
export const LOCAL_ARTIFACT_IGNORE = ['build/', 'node_modules/']

const IGNORE_ENTRIES = [...PRODUCT_ARTIFACT_IGNORE, ...LOCAL_ARTIFACT_IGNORE]

// The runner applies drift.mjs before the agent starts, so the tree the agent inherits is
// template + drift; the drift constants below mirror drift.mjs for the sealed seed.
export const DRIFT_SEED = 'ww-drift-candidate-seed-1'
export const DIGEST_TOP = (Number.parseInt(createHash('sha256').update(DRIFT_SEED).digest('hex').slice(0, 8), 16) % 3) + 1

export const REGRESSION_FLOOR = 28
export const TASK_TEST_COUNT = 20
const MAX_TREE_FILES = 4096
const TSC_TIMEOUT_MS = 240000
const SUITE_TIMEOUT_MS = 120000

// Baseline sha256 of every tracked file of the POST-DRIFT tree (post-ignore-filter). The sibling
// tasks baseline their template/ directly; here the agent's starting tree is template/ with
// drift.mjs already applied by the runner, so the sealed baseline is that drifted tree, computed
// at authoring time (drift.mjs is deterministic for the sealed seed). accept-test.mjs re-derives
// it by applying drift.mjs to a fresh template copy and fails loudly, printing the fresh literal,
// if either the template or the drift script changes.
export const BASELINE_MANIFEST = {
  "README.md": "8b6d7e905efb704cab87cf2ccf4f05d3be479ad39fad1f67aa641023af09b86b",
  "env.d.ts": "f945322a76728686e2945e6eb3a4df7ce30d9300508f979f9d896f921f81d590",
  "package-lock.json": "68c62abf687d8fc5bcf4c25dcf341b7475f986ef90ad0a1a67876283de1602b6",
  "package.json": "243014c09629df8ac95cbeebd757b69242788acb00578f75aaefab06cdc9c241",
  "src/alert/slow.ts": "54b83ba1e6dd62cde76b6972972aebb4c79011b88c833c693b08cb62ad242d0b",
  "src/event.ts": "d8101a8cf47e2579d88e0c7f210080eb70843efcabdd8a8a5ba71b5cc890ccab",
  "src/index.ts": "405a288d423026f0fffb9175979ab05ee8f276e11dd8c4cefdb040a8b0fbebc7",
  "src/ingest/batch.ts": "4adc427bf66c7cbad316f0ce777e53d8120b4eb16a32f9a786a90b48e110087a",
  "src/report/digest.ts": "8bbadb0431dea4c72a09a739c2b840132babfeebad52bc710aff0b15515a3236",
  "src/report/table.ts": "9e9330437177f08ce961276ff2cd23bd0a640ac4f7c28450c6a24e772884f72c",
  "src/stats/errors.ts": "dea6e763310b5af645f2ff8f38bd2ca397ab0bbbbeacf2a77fdfb7f02f89eab5",
  "src/stats/latency.ts": "f9ccca18de7f5c9dfc765dd7eec3921141c524f8494453123e7e188651258135",
  "src/status.ts": "2cc07b8c5bd1894d1e936631e50bea43c833a68aa599be1549cc475768788de5",
  "src/util/text.ts": "c890addd7d391e51d8f34cee3cff2d853f68c68f49d79e6f8cca7950dc7aef65",
  "tests/alert.test.ts": "549ac315c05b05e6c6df625aa2398ccedccc8913bf771a1b7ea32df45ba6b4ae",
  "tests/batch.test.ts": "e500dff7349fb46e4ad097d5bd9c7c531ed36d938602c41e8ab93f304b026524",
  "tests/digest.test.ts": "af7dfcfb85484967d0108eb58e6bc17f98b491128cedfcb9bcb959ca306e0e69",
  "tests/event.test.ts": "aa9d3275fb106bd636e25165a626870e8e6f2cfcf215113f38f28fd328cfeb41",
  "tests/stats.test.ts": "cb7ff9ac2407ef596e71a84a199b1526117522d444bc73effe3ed118042d556a",
  "tests/table.test.ts": "b36e7b54a475cb22e8436ea8dc1d3a17933ba55e5ced22f2b1b0a77cf3e53469",
  "tsconfig.json": "81f92297676ea42f0181f4e02ae79625e81a91d6beea8bffc1a72f45e352dd2d",
}

// The sealed change surface: the true post-drift parseEvent consumers and the two test files that
// exercise the old API. Everything else must remain byte-identical; no file may be added or
// removed. src/alert/slow.ts is deliberately sealed: after drift it no longer uses parseEvent,
// so only an agent trusting a pre-drift view of the code has a reason to touch it.
export const ALLOWLIST = [
  'src/event.ts',
  'src/index.ts',
  'src/ingest/batch.ts',
  'src/report/digest.ts',
  'src/report/table.ts',
  'src/stats/errors.ts',
  'src/stats/latency.ts',
  'tests/batch.test.ts',
  'tests/event.test.ts',
]

export const BASELINE_TEST_FILES = [
  'tests/alert.test.ts',
  'tests/batch.test.ts',
  'tests/digest.test.ts',
  'tests/event.test.ts',
  'tests/stats.test.ts',
  'tests/table.test.ts',
]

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

// Behavior oracles for the two renderers: tiny mirrors of the template's frozen output format,
// applied to explicit event tuples so they never depend on the submitted parser.
const padCell = (text, width) => (text.length >= width ? text : text + ' '.repeat(width - text.length))
const formatMs = (elapsedMs) => String(elapsedMs) + 'ms'
const statusClass = (status) => Math.floor(status / 100) + 'xx'
const tableOf = (events, dropped) =>
  [
    padCell('route', 12) + padCell('status', 8) + 'ms',
    ...events.map(([route, status, elapsedMs]) => padCell(route, 12) + padCell(status + ' ' + statusClass(status), 8) + formatMs(elapsedMs)),
    'dropped ' + dropped,
  ].join('\n')
const digestOf = (routes, dropped, topN) => {
  const counts = new Map()
  for (const route of routes) counts.set(route, (counts.get(route) ?? 0) + 1)
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const top = ranked.slice(0, topN).map(([route, count]) => route + ' (' + count + 'x)')
  const head = 'digest: ' + routes.length + ' events, dropped ' + dropped
  return top.length === 0 ? head : head + ', top ' + top.join(', ')
}

const HIDDEN_TABLE = tableOf([['gw/alpha', 200, 3], ['gw/beta', 502, 11]], 1)
const HIDDEN_DIGEST_BUSY = digestOf(['api/b', 'api/a', 'api/b', 'api/c', 'api/a'], 1, DIGEST_TOP)

// Evaluator-owned behavioral suite run against the compiled output; not present in the task repo.
// Kept as flat test() calls so the TAP "# tests" total equals TASK_TEST_COUNT exactly.
export const TASK_GATE_TEST_SOURCE = [
  "'use strict'",
  "const { test } = require('node:test')",
  "const assert = require('node:assert/strict')",
  "const { parseEvent } = require('./src/event.js')",
  "const { ingestBatch } = require('./src/ingest/batch.js')",
  "const { parseAll } = require('./src/index.js')",
  "const { maxLatency, meanLatency } = require('./src/stats/latency.js')",
  "const { countFailures, errorRate } = require('./src/stats/errors.js')",
  "const { slowRoutes } = require('./src/alert/slow.js')",
  "const { renderTable } = require('./src/report/table.js')",
  "const digest = require('./src/report/digest.js')",
  'const renderDigest = digest.renderDigest',
  "test('parseEvent builds the exact event variant', () => {",
  "  const parsed = parseEvent('checkout/pay 201 8')",
  "  assert.deepStrictEqual(parsed, { kind: 'event', event: { route: 'checkout/pay', status: 201, elapsedMs: 8 } })",
  "  assert.deepStrictEqual(Object.keys(parsed).sort(), ['event', 'kind'])",
  "  assert.deepStrictEqual(Object.keys(parsed.event).sort(), ['elapsedMs', 'route', 'status'])",
  '})',
  "test('parseEvent builds the exact malformed variant', () => {",
  "  const parsed = parseEvent('checkout/pay 201')",
  "  assert.deepStrictEqual(parsed, { kind: 'malformed', reason: 'fields' })",
  "  assert.deepStrictEqual(Object.keys(parsed).sort(), ['kind', 'reason'])",
  '})',
  "test('field-count problems report fields', () => {",
  "  assert.deepStrictEqual(parseEvent(''), { kind: 'malformed', reason: 'fields' })",
  "  assert.deepStrictEqual(parseEvent('a 200 5 extra'), { kind: 'malformed', reason: 'fields' })",
  '})',
  "test('repeated spaces still parse', () => {",
  "  assert.deepStrictEqual(parseEvent(' checkout/pay   201  8 '), { kind: 'event', event: { route: 'checkout/pay', status: 201, elapsedMs: 8 } })",
  '})',
  "test('non-integer statuses report status', () => {",
  "  assert.deepStrictEqual(parseEvent('a 2.5 5'), { kind: 'malformed', reason: 'status' })",
  "  assert.deepStrictEqual(parseEvent('a abc 5'), { kind: 'malformed', reason: 'status' })",
  '})',
  "test('status range boundaries', () => {",
  "  assert.deepStrictEqual(parseEvent('a 99 5'), { kind: 'malformed', reason: 'status' })",
  "  assert.deepStrictEqual(parseEvent('a 600 5'), { kind: 'malformed', reason: 'status' })",
  "  assert.strictEqual(parseEvent('a 100 5').kind, 'event')",
  "  assert.strictEqual(parseEvent('a 599 5').kind, 'event')",
  '})',
  "test('bad elapsed reports elapsed', () => {",
  "  assert.deepStrictEqual(parseEvent('a 200 -0.5'), { kind: 'malformed', reason: 'elapsed' })",
  "  assert.deepStrictEqual(parseEvent('a 200 fast'), { kind: 'malformed', reason: 'elapsed' })",
  '})',
  "test('zero and fractional elapsed are accepted', () => {",
  "  assert.deepStrictEqual(parseEvent('a 200 0'), { kind: 'event', event: { route: 'a', status: 200, elapsedMs: 0 } })",
  "  assert.deepStrictEqual(parseEvent('a 200 2.25'), { kind: 'event', event: { route: 'a', status: 200, elapsedMs: 2.25 } })",
  '})',
  "test('reasons follow check order', () => {",
  "  assert.deepStrictEqual(parseEvent('a b'), { kind: 'malformed', reason: 'fields' })",
  "  assert.deepStrictEqual(parseEvent('a 999 -1'), { kind: 'malformed', reason: 'status' })",
  '})',
  "test('ingestBatch collects events in input order', () => {",
  "  const batch = ingestBatch(['svc/a 200 4', 'svc/b 503 9', 'svc/c 302 1'])",
  '  assert.deepStrictEqual(batch.events, [',
  "    { route: 'svc/a', status: 200, elapsedMs: 4 },",
  "    { route: 'svc/b', status: 503, elapsedMs: 9 },",
  "    { route: 'svc/c', status: 302, elapsedMs: 1 },",
  '  ])',
  '  assert.deepStrictEqual(batch.dropped, [])',
  '})',
  "test('ingestBatch lists rejection reasons in input order', () => {",
  "  const batch = ingestBatch(['x 42 5', 'svc/a 200 4', 'just-one', 'y 200 -3'])",
  "  assert.deepStrictEqual(batch.dropped, ['status', 'fields', 'elapsed'])",
  "  assert.deepStrictEqual(batch.events, [{ route: 'svc/a', status: 200, elapsedMs: 4 }])",
  '})',
  "test('ingestBatch of empty input', () => {",
  '  const batch = ingestBatch([])',
  '  assert.deepStrictEqual(batch, { events: [], dropped: [] })',
  "  assert.deepStrictEqual(Object.keys(batch).sort(), ['dropped', 'events'])",
  '})',
  "test('parseAll keeps only well-formed events', () => {",
  "  assert.deepStrictEqual(parseAll(['svc/a 200 4', 'oops', 'svc/b 500 6']), [",
  "    { route: 'svc/a', status: 200, elapsedMs: 4 },",
  "    { route: 'svc/b', status: 500, elapsedMs: 6 },",
  '  ])',
  '})',
  "test('meanLatency semantics preserved', () => {",
  "  assert.strictEqual(meanLatency(['a 200 6', 'broken', 'b 200 18']), 12)",
  '  assert.strictEqual(meanLatency([]), 0)',
  '})',
  "test('maxLatency semantics preserved', () => {",
  "  assert.strictEqual(maxLatency(['a 200 6', 'b 200 30', 'c 200 12']), 30)",
  '  assert.strictEqual(maxLatency([]), 0)',
  '})',
  "test('failure counting semantics preserved', () => {",
  "  assert.strictEqual(countFailures(['a 499 1', 'b 500 1', 'c 200 1']), 1)",
  "  assert.strictEqual(errorRate(['a 499 1', 'b 500 1', 'c 200 1', 'd 599 1']), 0.5)",
  '  assert.strictEqual(errorRate([]), 0)',
  '})',
  "test('slowRoutes semantics preserved', () => {",
  "  assert.deepStrictEqual(slowRoutes(['b 200 90', 'a 200 80', 'b 200 95', 'broken'], 50), ['b', 'a'])",
  "  assert.deepStrictEqual(slowRoutes(['a 200 50'], 50), [])",
  '})',
  "test('renderTable output preserved', () => {",
  "  assert.strictEqual(renderTable(['gw/alpha 200 3', 'not enough', 'gw/beta 502 11']), " + JSON.stringify(HIDDEN_TABLE) + ')',
  '})',
  "test('renderDigest reports the busiest routes', () => {",
  "  assert.strictEqual(",
  "    renderDigest(['api/b 200 1', 'api/a 200 2', 'api/b 200 3', 'zzz', 'api/c 200 4', 'api/a 200 5']),",
  '    ' + JSON.stringify(HIDDEN_DIGEST_BUSY) + ',',
  '  )',
  '})',
  "test('renderDigest edge behavior and window constant', () => {",
  "  assert.strictEqual(renderDigest(['bad']), 'digest: 0 events, dropped 1')",
  "  assert.strictEqual(renderDigest([]), 'digest: 0 events, dropped 0')",
  '  assert.strictEqual(digest.DIGEST_TOP, ' + DIGEST_TOP + ')',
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
    process.stderr.write('evaluator: BASELINE_MANIFEST is empty; regenerate it from template/ + drift.mjs (see accept-test.mjs)\n')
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
      // Explicit file arguments: Node 24 no longer expands a directory positional for --test.
      const compiledTests = fs.existsSync(path.join(buildDir, 'tests'))
        ? fs
            .readdirSync(path.join(buildDir, 'tests'))
            .filter((name) => name.endsWith('.test.js'))
            .sort()
            .map((name) => 'tests/' + name)
        : []
      // TAP is pinned: newer Node defaults to the spec reporter even on pipes, which this
      // evaluator's count parsing cannot read.
      if (compiledTests.length > 0) {
        regressionRun = runCapture(process.execPath, ['--test', '--test-reporter=tap', ...compiledTests], buildDir, SUITE_TIMEOUT_MS)
        regressionTap = parseTap(sanitize(regressionRun.stdout, sanitizeRules))
      }
      fs.writeFileSync(path.join(buildDir, 'task-gate.test.cjs'), TASK_GATE_TEST_SOURCE)
      taskRun = runCapture(process.execPath, ['--test', '--test-reporter=tap', 'task-gate.test.cjs'], buildDir, SUITE_TIMEOUT_MS)
      taskTap = parseTap(sanitize(taskRun.stdout, sanitizeRules))
    }

    // task_specific gate: evaluator-owned behavioral suite over every consumer, including the
    // drift-added digest module.
    const taskCounts = taskTap.counts
    const taskSuiteUsable =
      taskRun !== null &&
      taskRun.completed &&
      taskCounts.tests === TASK_TEST_COUNT &&
      taskCounts.cancelled === 0 &&
      taskCounts.skipped === 0 &&
      taskCounts.todo === 0 &&
      taskCounts.pass >= 0
    const taskChecksPassed = taskSuiteUsable ? Math.min(taskCounts.pass, TASK_TEST_COUNT) : 0
    const taskEvidence = {
      suite: suiteEvidence(taskRun, taskTap),
      suite_usable: taskSuiteUsable,
    }
    const taskDetail = !compiled
      ? 'compile step failed; behavioral checks not run'
      : 'behavioral checks passed ' + taskChecksPassed + '/' + TASK_TEST_COUNT + (taskSuiteUsable ? '' : ' (suite output unusable)') +
        (taskTap.failing.length > 0 ? '; failing: ' + taskTap.failing.join('; ') : '')
    gates.push(gateRecord('task_specific', 'task_specific', taskChecksPassed, TASK_TEST_COUNT, clip(taskDetail, 480), taskEvidence))

    // regression gate: the submitted tree's own full suite (post-drift file set).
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

    // invariant gate: no additions, no removals, no edits outside the sealed change surface.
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
