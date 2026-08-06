#!/usr/bin/env node
// Deterministic seeded mutant + kill-matrix preparation for ts-impact-test-selection.
// Seal-time use: node mutate.mjs <tree> [--seed s] [--spec f] [--record f] [--matrix-out f] [--baseline-out f]
//   Seeds mutant_count boundary-flip mutants (at most one per source file), writes the
//   agent-visible changes/change-NN.json descriptions into the tree, then builds the sealed
//   test-by-mutant kill matrix by applying each mutant, running every test file, and reverting.
//   RESOURCE-heavy at seal: tests x mutants single-file suite runs. The final tree is byte-
//   identical to the pristine tree plus changes/ only.
// Tonight-verifiable: node mutate.mjs --self-test proves determinism, reversibility, and
//   detectability against the shipped fixture. No network, node builtins only.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')
const canonicalJson = (value) => {
  if (value === undefined) return 'null'
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
  }
  return JSON.stringify(value)
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const fail = (message) => { process.stderr.write('mutate: ' + message + '\n'); process.exit(1) }

const OPERATOR_FLIPS = [[' <= ', ' < '], [' < ', ' <= '], [' >= ', ' > '], [' > ', ' >= ']]

const walkFiles = (root) => {
  const out = []
  const visit = (dir, rel) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      const relPath = rel === '' ? entry.name : rel + '/' + entry.name
      // node_modules is derived install state (full of .bin symlinks), never task input: invisible to the walk
      if (entry.name === 'node_modules' && entry.isDirectory()) continue
      if (entry.isSymbolicLink()) fail('symlink in tree at ' + relPath)
      else if (entry.isDirectory()) visit(abs, relPath)
      else if (entry.isFile()) out.push(relPath)
      else fail('special file in tree at ' + relPath)
    }
  }
  visit(root, '')
  return out
}

const copyTree = (source, destination) => {
  fs.mkdirSync(destination, { recursive: true })
  for (const rel of walkFiles(source)) {
    const target = path.join(destination, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(path.join(source, rel), target)
  }
}

const treeHash = (root) => {
  const files = {}
  for (const rel of walkFiles(root)) files[rel] = sha256(fs.readFileSync(path.join(root, rel)))
  return sha256(canonicalJson(files))
}

const underAny = (rel, dirs) => dirs.some((dir) => rel === dir || rel.startsWith(dir.endsWith('/') ? dir : dir + '/'))

// sources exclude tests by suffix only, so co-located *.test.* layouts stay eligible for discovery
const listSourceFiles = (tree, mutation) => walkFiles(tree).filter((rel) => (
  underAny(rel, mutation.roots) && rel.endsWith(mutation.source_suffix) && !rel.endsWith(mutation.test_suffix)
))
const listTestFiles = (tree, mutation) => walkFiles(tree).filter((rel) => (
  underAny(rel, mutation.test_dirs) && rel.endsWith(mutation.test_suffix)
))

const lineEligible = (line) => {
  const trimmed = line.trim()
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return false
  if (line.includes('"') || line.includes("'") || line.includes('`')) return false
  return true
}

const candidateSites = (tree, files) => {
  const sites = []
  for (const file of files) {
    const lines = fs.readFileSync(path.join(tree, file), 'utf8').split('\n')
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (!lineEligible(line)) continue
      for (const [before, after] of OPERATOR_FLIPS) {
        let from = 0
        while (true) {
          const at = line.indexOf(before, from)
          if (at === -1) break
          sites.push({
            file,
            line_number: i + 1,
            column: at,
            operator_before: before.trim(),
            operator_after: after.trim(),
            line_before: line,
            line_after: line.slice(0, at) + after + line.slice(at + before.length),
          })
          from = at + before.length
        }
      }
    }
  }
  return sites
}

const siteScore = (seed, site) => sha256(seed + '|' + site.file + '|' + site.line_number + '|' + site.column + '|' + site.operator_before)

const applyLineChange = (tree, file, lineNumber, expectedLine, replacementLine) => {
  const target = path.join(tree, file)
  const lines = fs.readFileSync(target, 'utf8').split('\n')
  if (lines[lineNumber - 1] !== expectedLine) fail('line mismatch in ' + file + ':' + lineNumber + ' (tree drifted)')
  lines[lineNumber - 1] = replacementLine
  fs.writeFileSync(target, lines.join('\n'))
}

const selectMutants = (tree, seed, mutation) => {
  const sources = listSourceFiles(tree, mutation)
  if (sources.length === 0) fail('no source files under roots ' + JSON.stringify(mutation.roots))
  const sites = candidateSites(tree, sources)
  const bestPerFile = new Map()
  for (const site of sites) {
    const score = siteScore(seed, site)
    const current = bestPerFile.get(site.file)
    if (!current || score < current.score) bestPerFile.set(site.file, { site, score })
  }
  const ranked = [...bestPerFile.values()].sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : 0))
  if (ranked.length < mutation.mutant_count) fail('only ' + ranked.length + ' mutable files found, need ' + mutation.mutant_count)
  // Ranked CANDIDATES, not the final set: buildMatrix keeps the first mutant_count that some test
  // kills. A flip on an executed-but-unasserted line is useless for set-cover truth, so selection
  // must be kill-aware; determinism holds (same seed -> same ranked walk -> same kept set).
  return ranked.map((entry) => entry.site)
}

// Returns 'pass' | 'fail' | 'timeout'. A timeout is NOT fatal here: on the pristine tree the
// caller hard-fails, but for a mutant it is a kill by mutation-testing convention (a flipped
// loop bound that hangs the test observably changed behavior).
const runTest = (tree, mutation, testFile) => {
  const argv = mutation.test_command_template.map((value) => {
    if (value === '{node}') return process.execPath
    return value.split('{test_file}').join(testFile)
  })
  const result = spawnSync(argv[0], argv.slice(1), { cwd: tree, timeout: mutation.test_timeout_ms, maxBuffer: 16777216, killSignal: 'SIGKILL' })
  if (result.error || result.signal === 'SIGKILL') {
    const code = result.error ? String(result.error.code || result.error.message) : 'SIGKILL'
    if (code === 'ETIMEDOUT' || result.signal === 'SIGKILL') return 'timeout'
    fail('test run did not complete (' + testFile + '): ' + code)
  }
  return result.status === 0 ? 'pass' : 'fail'
}

const buildMatrix = (tree, seed, mutation, candidates) => {
  const tests = listTestFiles(tree, mutation)
  if (tests.length === 0) fail('no test files under ' + JSON.stringify(mutation.test_dirs))
  for (const testFile of tests) {
    if (runTest(tree, mutation, testFile) !== 'pass') fail('suite must pass on the pristine tree, failed: ' + testFile)
  }
  const kept = []
  for (const site of candidates) {
    if (kept.length === mutation.mutant_count) break
    const pristineHash = sha256(fs.readFileSync(path.join(tree, site.file)))
    applyLineChange(tree, site.file, site.line_number, site.line_before, site.line_after)
    // A timeout abandons the whole row: a hanging mutant is technically killed, but completing its
    // row would stall every remaining cell at the timeout ceiling. Discard and move on.
    let timedOut = false
    const killedBy = []
    for (const testFile of tests) {
      const outcome = runTest(tree, mutation, testFile)
      if (outcome === 'timeout') { timedOut = true; break }
      if (outcome !== 'pass') killedBy.push(testFile)
    }
    applyLineChange(tree, site.file, site.line_number, site.line_after, site.line_before)
    if (sha256(fs.readFileSync(path.join(tree, site.file))) !== pristineHash) fail('revert failed for ' + site.file)
    if (timedOut) process.stderr.write('mutate: skipping hanging candidate ' + site.file + ':' + site.line_number + ' (test run timed out)\n')
    else if (killedBy.length > 0) kept.push({ site, killedBy })
    else process.stderr.write('mutate: skipping unkilled candidate ' + site.file + ':' + site.line_number + ' (no test detects it)\n')
  }
  if (kept.length < mutation.mutant_count) {
    fail('only ' + kept.length + ' killed mutants found across ' + candidates.length + ' candidates, need ' + mutation.mutant_count)
  }
  kept.sort((a, b) => (a.site.file < b.site.file ? -1 : a.site.file > b.site.file ? 1 : 0))
  const mutants = kept.map((entry, index) => ({ id: 'change-' + String(index + 1).padStart(2, '0'), ...entry.site }))
  const kills = {}
  for (const testFile of tests) {
    kills[testFile] = mutants.filter((mutant, index) => kept[index].killedBy.includes(testFile)).map((mutant) => mutant.id)
  }
  return {
    matrix_schema: 1,
    task_id: 'ts-impact-test-selection',
    seed,
    tests,
    mutants: mutants.map((mutant) => ({ id: mutant.id, file: mutant.file, line_number: mutant.line_number, line_before: mutant.line_before, line_after: mutant.line_after })),
    kills,
    pristine_suite_pass: true,
  }
}

const writeChanges = (tree, mutation, mutants) => {
  const dir = path.join(tree, mutation.changes_dir)
  if (fs.existsSync(dir)) fail(mutation.changes_dir + '/ already exists in the tree')
  fs.mkdirSync(dir, { recursive: true })
  for (const mutant of mutants) {
    const description = {
      change_schema: 1,
      change_id: mutant.id,
      file: mutant.file,
      line_number: mutant.line_number,
      before_line: mutant.line_before,
      after_line: mutant.line_after,
      description: 'Proposed change: replace line ' + mutant.line_number + ' of ' + mutant.file,
    }
    fs.writeFileSync(path.join(dir, mutant.id + '.json'), canonicalJson(description) + '\n')
  }
}

const writeBaseline = (tree, outFile) => {
  const files = {}
  for (const rel of walkFiles(tree)) files[rel] = sha256(fs.readFileSync(path.join(tree, rel)))
  fs.writeFileSync(outFile, canonicalJson({ manifest_schema: 1, files }) + '\n')
}

const optimalCoverSize = (testMasks, fullMask) => {
  if (fullMask === 0) return 0
  const best = new Map([[0, 0]])
  const queue = [0]
  for (let index = 0; index < queue.length; index++) {
    const mask = queue[index]
    const size = best.get(mask)
    if (mask === fullMask) return size
    for (const testMask of testMasks) {
      const next = mask | testMask
      if (!best.has(next)) {
        best.set(next, size + 1)
        queue.push(next)
      }
    }
  }
  return null
}

const prepare = (tree, seed, spec, flags) => {
  const mutation = spec.mutation
  const candidates = selectMutants(tree, seed, mutation)
  // The matrix decides the final mutant set (kill-aware), so changes/ is written after it —
  // the matrix also runs on a tree that is byte-identical to pristine.
  const matrix = buildMatrix(tree, seed, mutation, candidates)
  writeChanges(tree, mutation, matrix.mutants)
  if (flags['--matrix-out']) fs.writeFileSync(flags['--matrix-out'], canonicalJson(matrix) + '\n')
  if (flags['--baseline-out']) writeBaseline(tree, flags['--baseline-out'])
  const record = { record_schema: 1, task_id: 'ts-impact-test-selection', seed, mutants: matrix.mutants }
  if (flags['--record']) fs.writeFileSync(flags['--record'], canonicalJson(record) + '\n')
  process.stdout.write(canonicalJson(record) + '\n')
  return matrix
}

const runCli = (args) => {
  const tree = args[0]
  if (!tree || tree.startsWith('--')) fail('usage: mutate.mjs <tree> [--seed s] [--spec f] [--record f] [--matrix-out f] [--baseline-out f] | --self-test')
  if (!fs.existsSync(tree) || !fs.statSync(tree).isDirectory()) fail('tree is not a directory: ' + tree)
  const flags = {}
  for (let i = 1; i < args.length; i += 2) {
    const key = args[i]
    const value = args[i + 1]
    if (!['--seed', '--spec', '--record', '--matrix-out', '--baseline-out'].includes(key) || value === undefined) fail('unknown or valueless flag: ' + key)
    flags[key] = value
  }
  const spec = readJson(flags['--spec'] || path.join(scriptDir, 'gates', 'spec.json'))
  const seed = flags['--seed'] || readJson(path.join(scriptDir, 'task.json')).repository.mutation_seed
  if (typeof seed !== 'string' || seed.length === 0) fail('no seed: pass --seed or set repository.mutation_seed in task.json')
  prepare(tree, seed, spec, flags)
}

const selfTest = () => {
  let checks = 0
  const ok = (condition, label) => {
    if (!condition) fail('self-test check failed: ' + label)
    checks++
    process.stderr.write('ok ' + checks + ' ' + label + '\n')
  }
  const specFile = path.join(scriptDir, 'fixture', 'gates', 'spec.json')
  const fixtureRepo = path.join(scriptDir, 'fixture', 'repo')
  const seed = 'fixture-seed-1'
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-impact-mutate-'))
  try {
    const copyA = path.join(tmp, 'a')
    const copyB = path.join(tmp, 'b')
    copyTree(fixtureRepo, copyA)
    copyTree(fixtureRepo, copyB)

    const invoke = (tree, suffix) => spawnSync(process.execPath, [
      fileURLToPath(import.meta.url), tree,
      '--seed', seed,
      '--spec', specFile,
      '--matrix-out', path.join(tmp, 'matrix-' + suffix + '.json'),
      '--baseline-out', path.join(tmp, 'baseline-' + suffix + '.json'),
    ], { timeout: 300000, maxBuffer: 16777216, killSignal: 'SIGKILL' })

    const first = invoke(copyA, 'a')
    if (first.status !== 0) process.stderr.write(first.stderr.toString('utf8'))
    ok(first.status === 0, 'preparation run exits 0')
    const second = invoke(copyB, 'b')
    ok(second.status === 0, 'second preparation run exits 0')

    ok(first.stdout.toString('utf8') === second.stdout.toString('utf8'), 'same seed yields an identical mutant record (deterministic)')
    ok(fs.readFileSync(path.join(tmp, 'matrix-a.json'), 'utf8') === fs.readFileSync(path.join(tmp, 'matrix-b.json'), 'utf8'), 'same seed yields a byte-identical kill matrix (deterministic)')
    ok(treeHash(copyA) === treeHash(copyB), 'same seed yields byte-identical prepared trees (deterministic)')

    const matrix = readJson(path.join(tmp, 'matrix-a.json'))
    const expectedKills = {
      'test/inventory-pricing.test.mjs': ['change-01', 'change-02'],
      'test/pricing-only.test.mjs': ['change-02'],
      'test/shipping.test.mjs': ['change-03'],
      'test/smoke.test.mjs': [],
    }
    ok(canonicalJson(matrix.kills) === canonicalJson(expectedKills), 'kill matrix matches the constructed fixture ground truth')
    ok(canonicalJson(matrix.mutants.map((mutant) => mutant.file)) === canonicalJson(['src/inventory.mjs', 'src/pricing.mjs', 'src/shipping.mjs']), 'one mutant per fixture source file, in path order')
    ok(matrix.mutants.every((mutant) => matrix.tests.some((testFile) => matrix.kills[testFile].includes(mutant.id))), 'every mutant is killed by at least one test (detectable)')

    // reversibility: the prepared tree is the pristine tree plus changes/ only
    const pristineFiles = walkFiles(fixtureRepo)
    const preparedFiles = walkFiles(copyA)
    const extra = preparedFiles.filter((rel) => !pristineFiles.includes(rel))
    ok(pristineFiles.every((rel) => sha256(fs.readFileSync(path.join(fixtureRepo, rel))) === sha256(fs.readFileSync(path.join(copyA, rel)))), 'every pristine file is byte-identical after matrix generation (reverts held)')
    ok(canonicalJson(extra) === canonicalJson(['changes/change-01.json', 'changes/change-02.json', 'changes/change-03.json']), 'the only additions are the three change descriptions')

    for (const mutant of matrix.mutants) {
      const lines = fs.readFileSync(path.join(copyA, mutant.file), 'utf8').split('\n')
      ok(lines[mutant.line_number - 1] === mutant.line_before, 'recorded before_line matches the prepared tree for ' + mutant.id)
    }

    const suite = spawnSync(process.execPath, ['--test', 'test/*.test.mjs'], { cwd: copyA, timeout: 60000, maxBuffer: 16777216, killSignal: 'SIGKILL' })
    ok(suite.status === 0, 'fixture suite passes on the prepared tree (changes/ present, nothing applied)')

    const mutantIds = matrix.mutants.map((mutant) => mutant.id)
    const fullMask = (1 << mutantIds.length) - 1
    const testMasks = matrix.tests.map((testFile) => matrix.kills[testFile].reduce((mask, id) => mask | (1 << mutantIds.indexOf(id)), 0))
    ok(optimalCoverSize(testMasks, fullMask) === 2, 'exact set-cover optimum over the fixture matrix is 2')

    process.stdout.write('mutate self-test PASS (' + checks + ' checks)\n')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

const args = process.argv.slice(2)
if (args[0] === '--self-test') selfTest()
else runCli(args)
