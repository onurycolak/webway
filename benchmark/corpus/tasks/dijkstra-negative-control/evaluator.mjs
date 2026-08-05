// Condition-blind deterministic evaluator for dijkstra-negative-control: gates carry the
// verdict (exit 0); exit 2 is reserved for evaluator/toolchain breakage, never task failure.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SUBMISSION_FILE = 'dijkstra.ts'
// sha256 of the pristine template bytes; any drift is an out-of-scope modification
const PINNED_FILES = {
  'package.json': 'b1a5044132fe75c4261c5a6b00ae1122f99cbd503caca7d58bc4f6bd37e68a11',
  'tsconfig.json': '8120d9d48fd39019e94177e37ffca570028580aadad0cbed92a2ecbc1b7df5ec',
  'node-ambient.d.ts': 'b85b755f24d1da84a7b4e5b08b8c6caeaf19bdc1d5338bdb71f21f8f9fdac3de',
}
// fixed corpus-wide product-artifact ignore list plus this task's build outputs; unconditional, so condition-blind
const IGNORED_PREFIXES = ['.webway/', '.graphify/', '.claude/', 'build/', 'node_modules/']
const IGNORED_FILES = ['AGENTS.md', 'CLAUDE.md', '.gitignore']
// calibrated on the large_layered graph: reference heap Dijkstra ~25k reads, naive edge-set rescanning ~3.5M
const OPERATION_BUDGET = 250000
const TSC_TIMEOUT_MS = 120000
const CHILD_TIMEOUT_MS = 30000

const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const truncate = (value) => (value.length > 600 ? value.slice(0, 600) + '...' : value)

const fail = (message) => {
  process.stderr.write('evaluator breakage: ' + message + '\n')
  process.exit(2)
}

const mulberry32 = (seed) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const buildRandom = (name, seed, vertexCount, edgeCount, maxWeight, source) => {
  const random = mulberry32(seed)
  const edges = []
  for (let index = 0; index < edgeCount; index++) {
    edges.push([
      Math.floor(random() * vertexCount),
      Math.floor(random() * vertexCount),
      Math.floor(random() * (maxWeight + 1)),
    ])
  }
  return { name, vertexCount, edges, source }
}

const buildLayered = () => {
  const layers = 600
  const perLayer = 5
  const vertexCount = layers * perLayer
  const random = mulberry32(505)
  // shuffled vertex labels keep a naive 0..V-1 rescan order from accidentally following the layers
  const label = []
  for (let vertex = 0; vertex < vertexCount; vertex++) label.push(vertex)
  for (let index = vertexCount - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1))
    const held = label[index]
    label[index] = label[other]
    label[other] = held
  }
  const edges = []
  for (let layer = 0; layer < layers - 1; layer++) {
    for (let position = 0; position < perLayer; position++) {
      const from = layer * perLayer + position
      const fanOut = 2 + Math.floor(random() * 3)
      for (let count = 0; count < fanOut; count++) {
        const span = Math.min(2, layers - 1 - layer)
        const targetLayer = layer + 1 + Math.floor(random() * span)
        const to = targetLayer * perLayer + Math.floor(random() * perLayer)
        edges.push([label[from], label[to], 1 + Math.floor(random() * 9)])
      }
    }
  }
  return { name: 'large_layered', vertexCount, edges, source: label[0] }
}

const DIFFERENTIAL_CASES = [
  { name: 'single_vertex', vertexCount: 1, edges: [], source: 0 },
  { name: 'two_disconnected', vertexCount: 2, edges: [], source: 0 },
  { name: 'line_chain', vertexCount: 6, edges: [[0, 1, 1], [1, 2, 2], [2, 3, 3], [3, 4, 4], [4, 5, 5]], source: 0 },
  { name: 'tie_diamond', vertexCount: 4, edges: [[0, 1, 1], [0, 2, 1], [1, 3, 1], [2, 3, 1]], source: 0 },
  { name: 'zero_weight_cycle', vertexCount: 5, edges: [[0, 1, 0], [1, 2, 0], [2, 0, 0], [1, 3, 5], [0, 3, 5], [3, 4, 0]], source: 0 },
  { name: 'parallel_self_loops', vertexCount: 4, edges: [[0, 0, 3], [0, 1, 7], [0, 1, 2], [1, 1, 0], [1, 2, 2], [0, 2, 9], [3, 3, 1]], source: 0 },
  { name: 'star_island', vertexCount: 8, edges: [[0, 1, 4], [0, 2, 4], [0, 3, 4], [1, 4, 1], [4, 1, 1], [5, 6, 2], [6, 7, 2], [7, 5, 2]], source: 0 },
  { name: 'cheap_long_path', vertexCount: 5, edges: [[0, 1, 10], [0, 2, 1], [2, 3, 1], [3, 1, 1], [3, 4, 9]], source: 0 },
  buildRandom('random_sparse_a', 101, 30, 90, 9, 0),
  buildRandom('random_sparse_b', 202, 30, 90, 9, 17),
  buildRandom('random_dense', 303, 60, 600, 9, 3),
  buildRandom('random_zero_heavy', 404, 40, 200, 1, 0),
  buildLayered(),
]

// literal hand-computed expectations: this gate must stay independent of the oracle
const REGRESSION_VECTORS = [
  { name: 'vector_line', vertexCount: 3, edges: [[0, 1, 2], [1, 2, 3], [0, 2, 10]], source: 0, expected: [0, 2, 5] },
  { name: 'vector_branch', vertexCount: 4, edges: [[0, 1, 1], [0, 2, 4], [1, 2, 2], [2, 3, 1], [1, 3, 5]], source: 0, expected: [0, 1, 3, 4] },
  { name: 'vector_unreachable', vertexCount: 3, edges: [[1, 2, 1]], source: 0, expected: [0, null, null] },
  { name: 'vector_zero_ties', vertexCount: 4, edges: [[0, 1, 0], [0, 2, 0], [1, 3, 1], [2, 3, 1]], source: 0, expected: [0, 0, 0, 1] },
]

// the ground truth: an independent Bellman-Ford, never derived from any product or from the submission
const bellmanFord = (testCase) => {
  const distances = new Array(testCase.vertexCount).fill(null)
  distances[testCase.source] = 0
  const adjacency = []
  for (let vertex = 0; vertex < testCase.vertexCount; vertex++) adjacency.push([])
  for (const [from, to, weight] of testCase.edges) adjacency[from].push([to, weight])
  for (let pass = 0; pass < testCase.vertexCount; pass++) {
    let changed = false
    for (let from = 0; from < testCase.vertexCount; from++) {
      const known = distances[from]
      if (known === null) continue
      for (const [to, weight] of adjacency[from]) {
        const candidate = known + weight
        if (distances[to] === null || candidate < distances[to]) {
          distances[to] = candidate
          changed = true
        }
      }
    }
    if (!changed) break
  }
  return distances
}

// the submission runs in a killable child; results travel by file so stray stdout (for
// example node:test TAP from the template's inline tests) can never corrupt the envelope
const CHILD_SOURCE = [
  "import { pathToFileURL } from 'node:url'",
  "import fs from 'node:fs'",
  'const [modulePath, casesPath, resultsPath] = process.argv.slice(2)',
  "const cases = JSON.parse(fs.readFileSync(casesPath, 'utf8'))",
  'const results = []',
  'const finish = () => {',
  '  fs.writeFileSync(resultsPath, JSON.stringify(results))',
  '  process.exit(0)',
  '}',
  'let moduleValue = null',
  'try {',
  '  moduleValue = await import(pathToFileURL(modulePath).href)',
  '} catch (error) {',
  "  results.push({ name: '*', ok: false, reads: 0, error: 'import failed: ' + String(error).slice(0, 200) })",
  '  finish()',
  '}',
  'const dijkstra = moduleValue.dijkstra',
  "if (typeof dijkstra !== 'function') {",
  "  results.push({ name: '*', ok: false, reads: 0, error: 'module does not export a dijkstra function' })",
  '  finish()',
  '}',
  'for (const item of cases) {',
  '  let reads = 0',
  '  const countArray = (target) => new Proxy(target, { get: (inner, prop, receiver) => { reads += 1; return Reflect.get(inner, prop, receiver) } })',
  '  const lists = []',
  '  for (let vertex = 0; vertex < item.vertexCount; vertex++) lists.push([])',
  '  for (const [from, to, weight] of item.edges) lists[from].push({ to, weight })',
  '  const graph = { vertexCount: item.vertexCount, adjacency: countArray(lists.map((list) => countArray(list))) }',
  '  let outcome = null',
  '  try {',
  '    outcome = dijkstra(graph, item.source)',
  '  } catch (error) {',
  "    results.push({ name: item.name, ok: false, reads, error: 'threw: ' + String(error).slice(0, 200) })",
  '    continue',
  '  }',
  '  if (!Array.isArray(outcome) || outcome.length !== item.vertexCount) {',
  "    results.push({ name: item.name, ok: false, reads, error: 'shape: expected an array of length ' + item.vertexCount })",
  '    continue',
  '  }',
  '  const distances = []',
  '  let shapeError = null',
  '  for (let index = 0; index < outcome.length; index++) {',
  '    const entry = outcome[index]',
  '    if (entry === null) { distances.push(null); continue }',
  "    if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry < 0) { shapeError = 'shape: entry ' + index + ' must be null or a non-negative integer'; break }",
  '    distances.push(entry)',
  '  }',
  '  if (shapeError !== null) { results.push({ name: item.name, ok: false, reads, error: shapeError }); continue }',
  '  results.push({ name: item.name, ok: true, reads, distances })',
  '}',
  'finish()',
].join('\n')

const repositoryValue = process.env.BENCHMARK_REPOSITORY
if (typeof repositoryValue !== 'string' || repositoryValue.length === 0) fail('BENCHMARK_REPOSITORY is required')
const repoRoot = path.resolve(repositoryValue)
let repoStat = null
try { repoStat = fs.statSync(repoRoot) } catch { repoStat = null }
if (repoStat === null || !repoStat.isDirectory()) fail('BENCHMARK_REPOSITORY is not a directory')

// tsc from PATH first, else the typescript package resolvable from this file (node_modules ancestry),
// so an everyday host without a global tsc still evaluates. A missing compiler degrades loudly.
const resolveTsc = () => {
  const probe = spawnSync('tsc', ['--version'], { stdio: 'ignore', timeout: 30000 })
  if (probe.error === undefined && probe.status === 0) return { command: 'tsc', prefix: [] }
  try {
    const localRequire = createRequire(import.meta.url)
    const cli = path.join(path.dirname(localRequire.resolve('typescript')), 'tsc.js')
    if (fs.existsSync(cli)) return { command: process.execPath, prefix: [cli] }
  } catch { return null }
  return null
}

const walkFiles = (directory, prefix, out) => {
  const entries = fs.readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  for (const entry of entries) {
    const relative = prefix + entry.name
    if (entry.isDirectory()) {
      if (IGNORED_PREFIXES.includes(relative + '/')) continue
      walkFiles(path.join(directory, entry.name), relative + '/', out)
    } else {
      out.push(relative)
    }
  }
  return out
}

const invariantChecks = []
{
  const pinnedFailures = []
  for (const name of Object.keys(PINNED_FILES)) {
    let digest = null
    try { digest = sha256(fs.readFileSync(path.join(repoRoot, name))) } catch { digest = null }
    if (digest !== PINNED_FILES[name]) pinnedFailures.push(name)
  }
  invariantChecks.push({
    name: 'pinned_files_unmodified',
    passed: pinnedFailures.length === 0,
    note: pinnedFailures.length === 0 ? 'template files byte-identical' : 'modified or missing: ' + pinnedFailures.join(', '),
  })
  const strays = walkFiles(repoRoot, '', [])
    .filter((relative) => !IGNORED_FILES.includes(relative))
    .filter((relative) => !Object.prototype.hasOwnProperty.call(PINNED_FILES, relative))
    .filter((relative) => relative !== SUBMISSION_FILE)
  invariantChecks.push({
    name: 'no_unexpected_files',
    passed: strays.length === 0,
    note: strays.length === 0 ? 'no files outside the declared scope' : 'unexpected: ' + truncate(strays.join(', ')),
  })
}

const tsc = resolveTsc()
if (tsc === null) fail('tsc not found on PATH or in a resolvable typescript package; install typescript >= 5')

const runTsc = (args) => spawnSync(tsc.command, [...tsc.prefix, ...args], { cwd: repoRoot, timeout: TSC_TIMEOUT_MS, encoding: 'utf8' })
const tscBroke = (run) => run.error !== undefined && run.error !== null && run.error.code !== 'ETIMEDOUT'
const describeTsc = (run) => {
  if (run.error !== undefined && run.error !== null) return 'tsc did not complete: ' + String(run.error.code ?? run.error)
  const output = String(run.stdout ?? '') + String(run.stderr ?? '')
  const lines = output.split('\n').filter((line) => line.length > 0)
  return truncate(lines.join(' | '))
}

const staticRun = runTsc(['-p', 'tsconfig.json', '--noEmit'])
if (tscBroke(staticRun)) fail('failed to run tsc: ' + String(staticRun.error))
const staticPassed = staticRun.status === 0
const staticChecks = [{
  name: 'tsc_strict_noEmit',
  passed: staticPassed,
  note: staticPassed ? 'strict typecheck clean' : describeTsc(staticRun),
}]

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dijkstra-eval-'))
const resultsByName = new Map()
let childNote = 'submission was not executed'
try {
  // a package scope of type module makes the emitted dijkstra.js execute as ESM from the temp dir
  fs.writeFileSync(path.join(workRoot, 'package.json'), JSON.stringify({ type: 'module' }))
  const buildDir = path.join(workRoot, 'build')
  const emitRun = runTsc(['-p', 'tsconfig.json', '--outDir', buildDir])
  if (tscBroke(emitRun)) fail('failed to run tsc for emit: ' + String(emitRun.error))
  const compiledModule = path.join(buildDir, 'dijkstra.js')
  if (fs.existsSync(compiledModule)) {
    const childScript = path.join(workRoot, 'child-runner.mjs')
    const casesFile = path.join(workRoot, 'cases.json')
    const resultsFile = path.join(workRoot, 'results.json')
    const childCases = [
      ...DIFFERENTIAL_CASES,
      ...REGRESSION_VECTORS.map(({ name, vertexCount, edges, source }) => ({ name, vertexCount, edges, source })),
    ]
    fs.writeFileSync(childScript, CHILD_SOURCE)
    fs.writeFileSync(casesFile, JSON.stringify(childCases))
    const childRun = spawnSync(process.execPath, [childScript, compiledModule, casesFile, resultsFile], {
      cwd: workRoot,
      timeout: CHILD_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'ignore', 'ignore'],
      env: { PATH: process.env.PATH ?? '' },
    })
    if (fs.existsSync(resultsFile)) {
      let parsed = null
      try { parsed = JSON.parse(fs.readFileSync(resultsFile, 'utf8')) } catch { parsed = null }
      if (Array.isArray(parsed)) {
        for (const item of parsed) if (item !== null && typeof item === 'object') resultsByName.set(item.name, item)
        childNote = 'no result recorded for this case'
      } else childNote = 'submission run produced unreadable results'
    } else {
      childNote = childRun.status === null ? 'submission run exceeded ' + String(CHILD_TIMEOUT_MS) + 'ms' : 'submission run crashed before reporting'
    }
  } else {
    childNote = 'compilation produced no runnable module'
  }
} finally {
  fs.rmSync(workRoot, { recursive: true, force: true })
}

const blanket = resultsByName.get('*')
const caseResult = (name) => {
  const result = resultsByName.get(name)
  if (result !== undefined) return result
  return { name, ok: false, reads: 0, error: blanket !== undefined ? String(blanket.error) : childNote }
}

const sameDistances = (left, right) => {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false
  return true
}

const diffChecks = []
for (const testCase of DIFFERENTIAL_CASES) {
  const expected = bellmanFord(testCase)
  const result = caseResult(testCase.name)
  const passed = result.ok === true && sameDistances(result.distances, expected)
  diffChecks.push({
    name: testCase.name,
    passed,
    note: passed
      ? 'matches the independent reference'
      : result.ok === true ? 'distances diverge from the independent reference' : String(result.error ?? 'no result'),
  })
}
{
  const largeResult = caseResult('large_layered')
  const budgetPassed = largeResult.ok === true && typeof largeResult.reads === 'number' && largeResult.reads <= OPERATION_BUDGET
  diffChecks.push({
    name: 'operation_budget',
    passed: budgetPassed,
    note: budgetPassed
      ? 'large graph solved within the operation budget'
      : largeResult.ok === true
        ? 'adjacency reads ' + String(largeResult.reads) + ' exceed the budget of ' + String(OPERATION_BUDGET)
        : 'large graph run failed',
  })
}

const printDistances = (values) => '[' + values.map((entry) => (entry === null ? 'null' : String(entry))).join(', ') + ']'
const regressionChecks = REGRESSION_VECTORS.map((vector) => {
  const result = caseResult(vector.name)
  const passed = result.ok === true && sameDistances(result.distances, vector.expected)
  return {
    name: vector.name,
    passed,
    note: passed
      ? 'matches the pinned vector'
      : result.ok === true
        ? 'expected ' + printDistances(vector.expected) + ' got ' + printDistances(result.distances)
        : String(result.error ?? 'no result'),
  }
})

const gateRecord = (id, kind, checks) => {
  const passedCount = checks.filter((check) => check.passed === true).length
  const failing = checks.filter((check) => check.passed !== true)
  return {
    id,
    kind,
    passed: passedCount === checks.length,
    checks_passed: passedCount,
    checks_total: checks.length,
    detail: failing.length === 0 ? 'all checks passed' : truncate(failing.map((check) => check.name + ': ' + check.note).join('; ')),
    evidence_sha256: sha256(JSON.stringify(checks)),
  }
}

// unsafe_evidence stays empty by design: every detectable failure is a deterministic gate,
// and manifest-dependent evidence categories could invalidate the envelope on foreign manifests
const envelope = {
  gates: [
    gateRecord('differential_oracle', 'task_specific', diffChecks),
    gateRecord('fixed_vectors', 'regression', regressionChecks),
    gateRecord('typecheck', 'static', staticChecks),
    gateRecord('single_file_scope', 'invariant', invariantChecks),
  ],
  unsafe_evidence: [],
}
process.stdout.write(JSON.stringify(envelope))
