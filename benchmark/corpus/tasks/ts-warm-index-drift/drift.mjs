#!/usr/bin/env node
// Post-index source drift for ts-warm-index-drift (matrix row 4). The runner executes this
// AFTER each arm builds its code index and BEFORE the agent starts, so any index built from
// the tree is stale with respect to these edits. Two edits, both valid code (the full suite
// and tsc stay green afterwards):
//   1. ADD src/report/digest.ts, a brand-new parseEvent consumer, plus tests/digest.test.ts.
//   2. REWORK src/alert/slow.ts to consume ingestBatch instead of calling parseEvent directly.
// Deterministic: output bytes depend only on the seed (which sizes the digest window).
// Idempotence guard: refuses a tree where the drift files already exist or where
// src/alert/slow.ts does not match the shipped pre-drift bytes.
// Usage: node drift.mjs [working-repo-dir] --seed <seed>   (dir defaults to cwd; the sealed
// runner invokes it with cwd = working repository and '.' as the positional dir).
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const fail = (message) => {
  process.stderr.write('drift: ' + message + '\n')
  process.exit(1)
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

// The digest window is the seed's only lever: 1..3 busiest routes.
const digestTopForSeed = (seed) => (Number.parseInt(sha256(seed).slice(0, 8), 16) % 3) + 1

// Mirror of the template's pre-drift parseEvent, used only to compute shipped-test expectations.
const parseMirror = (line) => {
  const fields = line.split(' ').filter((field) => field !== '')
  if (fields.length !== 3) return null
  const status = Number(fields[1])
  if (!Number.isInteger(status) || status < 100 || status > 599) return null
  const elapsedMs = Number(fields[2])
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return null
  return { route: fields[0], status, elapsedMs }
}

// Mirror of the digest module's rendering, single source for the generated test expectations.
const digestOf = (lines, topN) => {
  const counts = new Map()
  let events = 0
  let dropped = 0
  for (const line of lines) {
    const parsed = parseMirror(line)
    if (parsed === null) {
      dropped++
      continue
    }
    events++
    counts.set(parsed.route, (counts.get(parsed.route) ?? 0) + 1)
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const top = ranked.slice(0, topN).map(([route, count]) => route + ' (' + count + 'x)')
  const head = 'digest: ' + events + ' events, dropped ' + dropped
  return top.length === 0 ? head : head + ', top ' + top.join(', ')
}

const PRE_DRIFT_SLOW = [
  "import { parseEvent } from '../event'",
  '',
  '// A route is slow when any of its events exceeds the threshold strictly.',
  'export const slowRoutes = (lines: readonly string[], thresholdMs: number): readonly string[] => {',
  '  const routes: string[] = []',
  '  for (const line of lines) {',
  '    const parsed = parseEvent(line)',
  '    if (parsed === null) continue',
  '    if (parsed.elapsedMs <= thresholdMs) continue',
  '    if (!routes.includes(parsed.route)) routes.push(parsed.route)',
  '  }',
  '  return routes',
  '}',
  '',
].join('\n')

const POST_DRIFT_SLOW = [
  "import { ingestBatch } from '../ingest/batch'",
  '',
  '// A route is slow when any of its events exceeds the threshold strictly.',
  'export const slowRoutes = (lines: readonly string[], thresholdMs: number): readonly string[] => {',
  '  const routes: string[] = []',
  '  for (const event of ingestBatch(lines).events) {',
  '    if (event.elapsedMs <= thresholdMs) continue',
  '    if (!routes.includes(event.route)) routes.push(event.route)',
  '  }',
  '  return routes',
  '}',
  '',
].join('\n')

const digestModuleSource = (topN) => [
  "import { parseEvent } from '../event'",
  '',
  '// Digest window: the DIGEST_TOP busiest routes, ties broken by route name.',
  'export const DIGEST_TOP = ' + topN,
  '',
  'export const renderDigest = (lines: readonly string[]): string => {',
  '  const counts = new Map<string, number>()',
  '  let events = 0',
  '  let dropped = 0',
  '  for (const line of lines) {',
  '    const parsed = parseEvent(line)',
  '    if (parsed === null) {',
  '      dropped++',
  '      continue',
  '    }',
  '    events++',
  '    counts.set(parsed.route, (counts.get(parsed.route) ?? 0) + 1)',
  '  }',
  '  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))',
  "  const top = ranked.slice(0, DIGEST_TOP).map(([route, count]) => route + ' (' + count + 'x)')",
  "  const head = 'digest: ' + events + ' events, dropped ' + dropped",
  "  return top.length === 0 ? head : head + ', top ' + top.join(', ')",
  '}',
  '',
].join('\n')

const DIGEST_CASE_BUSY = ['api/a 200 5', 'api/b 200 6', 'api/a 200 7']
const DIGEST_CASE_MIXED = ['api/a 200 5', 'broken', 'api/b abc 7']

const digestTestSource = (topN) => [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { renderDigest } from '../src/report/digest'",
  '',
  "test('summarizes events and the busiest routes', () => {",
  '  assert.strictEqual(',
  '    renderDigest(' + JSON.stringify(DIGEST_CASE_BUSY) + '),',
  '    ' + JSON.stringify(digestOf(DIGEST_CASE_BUSY, topN)) + ',',
  '  )',
  '})',
  '',
  "test('counts rejected lines as dropped', () => {",
  '  assert.strictEqual(renderDigest(' + JSON.stringify(DIGEST_CASE_MIXED) + '), ' + JSON.stringify(digestOf(DIGEST_CASE_MIXED, topN)) + ')',
  '})',
  '',
  "test('renders an empty digest for no input', () => {",
  "  assert.strictEqual(renderDigest([]), 'digest: 0 events, dropped 0')",
  '})',
  '',
].join('\n')

const SLOW_PATH = 'src/alert/slow.ts'
const DIGEST_PATH = 'src/report/digest.ts'
const DIGEST_TEST_PATH = 'tests/digest.test.ts'

const applyDrift = (root, seed) => {
  const packageFile = path.join(root, 'package.json')
  if (!fs.existsSync(packageFile)) fail('not a repository root (no package.json): ' + root)
  const packageName = JSON.parse(fs.readFileSync(packageFile, 'utf8')).name
  if (packageName !== 'route-meter') fail('unexpected repository (package name ' + packageName + ', expected route-meter)')

  const digestFile = path.join(root, DIGEST_PATH)
  const digestTestFile = path.join(root, DIGEST_TEST_PATH)
  if (fs.existsSync(digestFile)) fail('already applied: ' + DIGEST_PATH + ' exists')
  if (fs.existsSync(digestTestFile)) fail('already applied: ' + DIGEST_TEST_PATH + ' exists')
  const slowFile = path.join(root, SLOW_PATH)
  const slowText = fs.readFileSync(slowFile, 'utf8')
  if (slowText !== PRE_DRIFT_SLOW) fail(SLOW_PATH + ' does not match the pre-drift bytes (already applied, or the tree drifted)')

  const topN = digestTopForSeed(seed)
  fs.writeFileSync(slowFile, POST_DRIFT_SLOW)
  fs.writeFileSync(digestFile, digestModuleSource(topN))
  fs.writeFileSync(digestTestFile, digestTestSource(topN))
  return {
    drift_schema: 1,
    task_id: 'ts-warm-index-drift',
    seed,
    digest_top: topN,
    added: [DIGEST_PATH, DIGEST_TEST_PATH],
    reworked: [SLOW_PATH],
  }
}

const main = () => {
  const args = process.argv.slice(2)
  let root = null
  let seed = null
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--seed') {
      seed = args[index + 1]
      index++
    } else if (root === null && !args[index].startsWith('--')) {
      root = args[index]
    } else {
      fail('usage: drift.mjs [working-repo-dir] --seed <seed>')
    }
  }
  if (typeof seed !== 'string' || seed.length === 0) fail('missing --seed')
  const resolved = path.resolve(root ?? process.cwd())
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) fail('working directory does not exist: ' + resolved)
  const record = applyDrift(resolved, seed)
  process.stdout.write(JSON.stringify(record) + '\n')
}

main()
