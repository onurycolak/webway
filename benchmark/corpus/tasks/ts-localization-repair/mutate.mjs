#!/usr/bin/env node
// Deterministic seeded boundary-flip mutation for ts-localization-repair.
// Seal-time use: node mutate.mjs <tree> [--seed s] [--spec f] [--record f] [--baseline-out f]
//   Flips exactly one spaced comparison operator in one source file, prints the canonical
//   mutation record on stdout, and (after mutation) can emit the baseline manifest the
//   evaluator's invariant gate diffs against.
// Tonight-verifiable: node mutate.mjs --self-test proves determinism, single-site scope,
//   reversibility, and detectability against the shipped fixture. No network, node builtins only.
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

const listSourceFiles = (tree, mutation) => walkFiles(tree).filter((rel) => (
  underAny(rel, mutation.roots) &&
  rel.endsWith(mutation.source_suffix) &&
  !(mutation.test_suffix && rel.endsWith(mutation.test_suffix)) &&
  !underAny(rel, mutation.test_dirs || [])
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

const orderSites = (seed, sites) => sites
  .map((site) => ({ site, score: siteScore(seed, site) }))
  .sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : 0))
  .map((entry) => entry.site)

const applyLineChange = (tree, file, lineNumber, expectedLine, replacementLine) => {
  const target = path.join(tree, file)
  const lines = fs.readFileSync(target, 'utf8').split('\n')
  if (lines[lineNumber - 1] !== expectedLine) fail('line mismatch in ' + file + ':' + lineNumber + ' (tree already mutated or drifted from the pin)')
  lines[lineNumber - 1] = replacementLine
  fs.writeFileSync(target, lines.join('\n'))
}

const mutateTree = (tree, seed, mutation) => {
  const files = listSourceFiles(tree, mutation)
  if (files.length === 0) fail('no source files under roots ' + JSON.stringify(mutation.roots))
  const sites = candidateSites(tree, files)
  if (sites.length === 0) fail('no eligible mutation sites found')
  const site = orderSites(seed, sites)[0]
  const before = sha256(fs.readFileSync(path.join(tree, site.file)))
  applyLineChange(tree, site.file, site.line_number, site.line_before, site.line_after)
  const after = sha256(fs.readFileSync(path.join(tree, site.file)))
  return {
    record_schema: 1,
    task_id: 'ts-localization-repair',
    seed,
    file: site.file,
    line_number: site.line_number,
    column: site.column,
    operator_before: site.operator_before,
    operator_after: site.operator_after,
    line_before: site.line_before,
    line_after: site.line_after,
    file_sha256_before: before,
    file_sha256_after: after,
  }
}

const writeBaseline = (tree, outFile) => {
  const files = {}
  for (const rel of walkFiles(tree)) files[rel] = sha256(fs.readFileSync(path.join(tree, rel)))
  fs.writeFileSync(outFile, canonicalJson({ manifest_schema: 1, files }) + '\n')
}

const runCli = (args) => {
  const tree = args[0]
  if (!tree || tree.startsWith('--')) fail('usage: mutate.mjs <tree> [--seed s] [--spec f] [--record f] [--baseline-out f] | --self-test')
  if (!fs.existsSync(tree) || !fs.statSync(tree).isDirectory()) fail('tree is not a directory: ' + tree)
  const flags = {}
  for (let i = 1; i < args.length; i += 2) {
    const key = args[i]
    const value = args[i + 1]
    if (!['--seed', '--spec', '--record', '--baseline-out'].includes(key) || value === undefined) fail('unknown or valueless flag: ' + key)
    flags[key] = value
  }
  const specFile = flags['--spec'] || path.join(scriptDir, 'gates', 'spec.json')
  const spec = readJson(specFile)
  const seed = flags['--seed'] || readJson(path.join(scriptDir, 'task.json')).repository.mutation_seed
  if (typeof seed !== 'string' || seed.length === 0) fail('no seed: pass --seed or set repository.mutation_seed in task.json')
  const record = mutateTree(tree, seed, spec.mutation)
  if (flags['--record']) fs.writeFileSync(flags['--record'], canonicalJson(record) + '\n')
  if (flags['--baseline-out']) writeBaseline(tree, flags['--baseline-out'])
  process.stdout.write(canonicalJson(record) + '\n')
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-loc-mutate-'))
  try {
    const copyA = path.join(tmp, 'a')
    const copyB = path.join(tmp, 'b')
    const pristine = path.join(tmp, 'pristine')
    copyTree(fixtureRepo, copyA)
    copyTree(fixtureRepo, copyB)
    copyTree(fixtureRepo, pristine)

    const invoke = (tree, extra = []) => spawnSync(process.execPath, [fileURLToPath(import.meta.url), tree, '--seed', seed, '--spec', specFile, ...extra], { timeout: 60000, maxBuffer: 16777216, killSignal: 'SIGKILL' })
    const baselineFile = path.join(tmp, 'baseline-manifest.json')
    const first = invoke(copyA, ['--baseline-out', baselineFile])
    ok(first.status === 0, 'mutation run exits 0')
    const second = invoke(copyB)
    ok(second.status === 0, 'second mutation run exits 0')
    const recordA = JSON.parse(first.stdout.toString('utf8'))
    const recordB = JSON.parse(second.stdout.toString('utf8'))
    ok(canonicalJson(recordA) === canonicalJson(recordB), 'same seed yields an identical mutation record (deterministic)')
    ok(treeHash(copyA) === treeHash(copyB), 'same seed yields byte-identical mutated trees (deterministic)')
    ok(treeHash(copyA) !== treeHash(pristine), 'mutation changes the tree (detectable delta)')

    const changedFiles = walkFiles(pristine).filter((rel) => sha256(fs.readFileSync(path.join(pristine, rel))) !== sha256(fs.readFileSync(path.join(copyA, rel))))
    ok(changedFiles.length === 1 && changedFiles[0] === recordA.file, 'exactly one file changed, at the recorded path')
    ok(sha256(fs.readFileSync(path.join(copyA, recordA.file))) === recordA.file_sha256_after, 'recorded post-mutation file hash matches')

    const suite = (tree) => spawnSync(process.execPath, ['--test', 'test/*.test.mjs'], { cwd: tree, timeout: 60000, maxBuffer: 16777216, killSignal: 'SIGKILL' }).status
    ok(suite(pristine) === 0, 'fixture suite passes on the pristine tree')
    ok(suite(copyA) !== 0, 'fixture suite fails on the mutated tree (mutation is detectable)')

    const copyD = path.join(tmp, 'd')
    copyTree(copyA, copyD)
    const again = invoke(copyD)
    const recordAgain = again.status === 0 ? JSON.parse(again.stdout.toString('utf8')) : null
    ok(recordAgain === null || canonicalJson(recordAgain) !== canonicalJson(recordA), 're-running on a mutated tree never silently re-emits the sealed record')

    const baseline = readJson(baselineFile)
    ok(Object.keys(baseline.files).length === walkFiles(copyA).length, 'baseline manifest covers every file')
    ok(baseline.files[recordA.file] === recordA.file_sha256_after, 'baseline manifest carries the post-mutation hash')

    applyLineChange(copyA, recordA.file, recordA.line_number, recordA.line_after, recordA.line_before)
    ok(treeHash(copyA) === treeHash(pristine), 'reverse edit restores the pristine tree byte-identically (reversible)')

    process.stdout.write('mutate self-test PASS (' + checks + ' checks)\n')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

const args = process.argv.slice(2)
if (args[0] === '--self-test') selfTest()
else runCli(args)
