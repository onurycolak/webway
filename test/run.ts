// webway regression suite. Builds the graph over a tiny FROZEN fixture repo (deterministic, unlike the
// moving target codebase) and asserts the load-bearing invariants: exact vs inferred edges, the
// symbol/file/none tested tiers, cycle detection, the untested split, code fan-in, and the freshness gate's
// fresh / LAGS / continuity-break behaviour. node:assert only — no test framework.
//
// Run:  pnpm exec tsx ../webway/test/run.ts     (exit 0 = all pass, 1 = a failure)
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { execFileSync } from 'node:child_process'
import { checkFreshness } from '../src/freshness'
import { isIgnoredSource } from '../src/manifest'
import { writeViewerHtml, stripModuleExports } from '../src/inline-viewer'
import { computeCycles } from '../src/scc'
import * as core from '../src/graph-core.mjs'
import { propagate } from '../src/build/plan'
import type { FileFacts } from '../src/build/extract'
import type { GEdge } from '../src/schema'

const TOOL_DIR = path.resolve(__dirname, '..')
const FIXTURE_SRC = path.join(__dirname, 'fixture')
const tsxBin = path.join(TOOL_DIR, 'node_modules', '.bin', 'tsx') // webway's own tsx (self-contained test)
const WORK = path.join(os.tmpdir(), 'webway-fixture-test')
const FIXTURE = path.join(WORK, 'fixture')
const OUT = path.join(WORK, 'out')

let pass = 0
let fail = 0
const check = (name: string, fn: () => void): void => {
  try {
    fn()
    pass++
    process.stdout.write('  ok    ' + name + '\n')
  } catch (e) {
    fail++
    process.stdout.write('  FAIL  ' + name + '\n        ' + (e instanceof Error ? e.message : String(e)) + '\n')
  }
}
const eq = (a: unknown, b: unknown, msg: string): void => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(msg + ' — expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a))
}
const ok = (c: boolean, msg: string): void => { if (!c) throw new Error(msg) }
// Deterministic serialization (arrays in order, object keys sorted, primitives via JSON.stringify) so byte-identity
// is judged on content, not key-insertion order. Mirrors continuity.ts's stableJson; no regex — a typeof walk.
const stableStringify = (v: unknown): string => {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']'
  const obj = v as Record<string, unknown>
  return '{' + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}'
}

// ---- build the fixture into a temp dir (frozen source copied out so the committed fixture is never mutated) ----
fs.rmSync(WORK, { recursive: true, force: true })
fs.cpSync(FIXTURE_SRC, FIXTURE, { recursive: true })
fs.mkdirSync(OUT, { recursive: true })
execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build.ts'), FIXTURE], { env: { ...process.env, WEBWAY_OUT: OUT }, stdio: 'pipe' })

const graph = JSON.parse(fs.readFileSync(path.join(OUT, 'webway.json'), 'utf8'))
const ix = core.indexGraph(graph)
const byId = new Map(graph.nodes.map((n: { id: string }) => [n.id, n]))
const edgeSet = new Set(graph.edges.map((e: { from: string; to: string; kind: string; confidence: string }) => e.from + '>' + e.to + '|' + e.kind + '|' + e.confidence))
const node = (id: string): { kind: string; testedHow: string; tested: boolean; isTest: boolean } => {
  const n = byId.get(id)
  if (!n) throw new Error('missing node: ' + id)
  return n as { kind: string; testedHow: string; tested: boolean; isTest: boolean }
}
const hasEdge = (from: string, to: string, kind: string, conf: string): boolean => edgeSet.has(from + '>' + to + '|' + kind + '|' + conf)

process.stdout.write('\nwebway fixture suite\n\nextraction:\n')

check('nodes: files, functions, consts, test all present', () => {
  for (const id of ['src/core.ts', 'src/core.ts#coreFn', 'src/core.ts#siblingFn', 'src/consumer.ts', 'src/consumer.ts#useCore', 'src/orphan.ts', 'src/orphan.ts#orphanFn', 'src/loop-a.ts', 'src/loop-b.ts', 'test/core.test.ts']) ok(byId.has(id), 'missing ' + id)
  eq(node('src/core.ts#coreFn').kind, 'function', 'coreFn kind')
  eq(node('src/loop-a.ts#aVal').kind, 'const', 'aVal kind')
  eq(node('test/core.test.ts').kind, 'test', 'test node kind')
})

check('imports edge is EXACT (consumer -> core)', () => ok(hasEdge('src/consumer.ts', 'src/core.ts', 'imports', 'exact'), 'consumer->core imports/exact'))
check('calls edge is INFERRED (useCore -> coreFn)', () => ok(hasEdge('src/consumer.ts#useCore', 'src/core.ts#coreFn', 'calls', 'inferred'), 'useCore->coreFn calls/inferred'))
check('file test edge is EXACT (test -> core.ts)', () => ok(hasEdge('test/core.test.ts', 'src/core.ts', 'tests', 'exact'), 'test->core file tests/exact'))
check('symbol test edge is INFERRED (test -> coreFn)', () => ok(hasEdge('test/core.test.ts', 'src/core.ts#coreFn', 'tests', 'inferred'), 'test->coreFn symbol tests/inferred'))

process.stdout.write('\ntested tiers (the honesty signal):\n')
check('coreFn = symbol tested (a test imports it by name)', () => eq(node('src/core.ts#coreFn').testedHow, 'symbol', 'coreFn testedHow'))
check('siblingFn = file tested (incidental — same file, never referenced)', () => eq(node('src/core.ts#siblingFn').testedHow, 'file', 'siblingFn testedHow'))
check('orphanFn = none (no test touches the file)', () => eq(node('src/orphan.ts#orphanFn').testedHow, 'none', 'orphanFn testedHow'))
check('useCore = none (consumer.ts untested)', () => eq(node('src/consumer.ts#useCore').testedHow, 'none', 'useCore testedHow'))

process.stdout.write('\nuntested split:\n')
check('untested = 9 functions (no symbol test), split none=8 / file=1', () => {
  const u = core.untested(ix, '') as Array<{ id: string; testedHow: string }>
  eq(u.length, 9, 'untested count')
  eq(u.filter((n) => n.testedHow === 'none').length, 8, 'none tier')
  eq(u.filter((n) => n.testedHow === 'file').length, 1, 'file tier')
  ok(!u.some((n) => n.id === 'src/core.ts#coreFn'), 'symbol-tested coreFn must NOT be listed untested')
})
check('meta.untestedExportedFunctions == untested() count (one concept, one number)', () => {
  eq(graph.meta.untestedExportedFunctions, core.untested(ix, '').length, 'meta vs untested() must agree')
  eq(graph.meta.weaklyTestedExportedFunctions, 1, 'weaklyTested = the file-incidental subset')
})

process.stdout.write('\ngraph theory:\n')
check('cycles: exactly one SCC of size 2 = {loop-a, loop-b}', () => {
  const cycles = graph.meta.cycles as string[][]
  eq(cycles.length, 1, 'cycle count')
  eq([...cycles[0]!].sort(), ['src/loop-a.ts', 'src/loop-b.ts'], 'cycle members')
})
check('importance = CODE fan-in: core.ts is 1 code + 1 test (test excluded from importance)', () => {
  eq(core.importance(ix, 'src/core.ts'), 1, 'code fan-in')
  eq(core.testFanIn(ix, 'src/core.ts'), 1, 'test fan-in')
  eq(core.importance(ix, 'src/core.ts#coreFn'), 1, 'uses(consumer.ts) + calls(useCore, same file) = ONE distinct file')
  eq(core.importance(ix, 'src/types.ts#Widget'), 2, 'consumer-t.ts + news.ts (makeWidget collapses into news.ts)')
  eq(core.importance(ix, 'src/consumer.ts#useCore'), 1, 'app.ts uses + appMain calls = one file')
  eq(core.testFanIn(ix, 'src/core.ts#coreFn'), 1, 'symbol test still tallied apart')
})

process.stdout.write('\nquery engine (blast / deps / ego / path / resolve — the headline answers):\n')
check('blast(core.ts): 2 direct code (1 exact import + 1 inferred call), tests tallied separately', () => {
  const b = core.blast(ix, 'src/core.ts', { maxDepth: 3, cap: 99 })
  eq(b.directCount, 2, 'direct CODE dependents (consumer.ts + useCore), tests excluded from the walk')
  eq(b.testDirectCount, 1, 'the one test that exercises it, tallied not walked')
  eq(b.exactDirectCount, 1, 'the import edge is exact')
  eq(b.inferredDirectCount, 1, 'the call edge is inferred')
})
check('blast on a cycle member flags the mutual (circular) dependency', () => {
  const b = core.blast(ix, 'src/loop-a.ts', { maxDepth: 3, cap: 99 })
  const lb = b.direct.find((d: { id: string }) => d.id === 'src/loop-b.ts') as { mutual?: boolean } | undefined
  ok(!!lb && lb.mutual === true, 'loop-b is in the same SCC as loop-a -> mutual')
})
check('deps(consumer.ts): needs core.ts + coreFn (1 import + 1 call)', () => {
  eq(core.deps(ix, 'src/consumer.ts', { maxDepth: 3, cap: 99 }).directCount, 2, 'direct dependencies')
})
check('ego(core.ts): 1 code dependent + 1 test dependent, 0 dependencies', () => {
  const e = core.ego(ix, 'src/core.ts', { cap: 99 })
  eq(e.codeDependentsTotal, 1, 'code dependents'); eq(e.testDependentsTotal, 1, 'test dependents'); eq(e.dependenciesTotal, 0, 'dependencies')
})
check('evidencePath(consumer.ts -> core.ts) is a single exact import step', () => {
  const steps = core.evidencePath(ix, 'src/consumer.ts', 'src/core.ts') as Array<{ kind: string }> | null
  ok(!!steps && steps.length === 1, 'one step'); eq(steps![0]!.kind, 'imports', 'via an import edge')
})
check('resolve("coreFn") finds the symbol node by substring', () => {
  ok((core.resolve(ix, 'coreFn') as string[]).includes('src/core.ts#coreFn'), 'substring resolves to the symbol id')
})

process.stdout.write('\nschema 7: uses edges, typeOnly + reexport, endLine, NewExpression (WO-4):\n')
const edgeOf = (from: string, to: string, kind: string) => graph.edges.find((e: any) => e.from === from && e.to === to && e.kind === kind)
check('uses edges resolve named import/re-export specifiers to their declaring symbol (file -> symbol)', () => {
  ok(hasEdge('src/consumer.ts', 'src/core.ts#coreFn', 'uses', 'exact'), 'consumer uses coreFn')
  ok(hasEdge('src/loop-a.ts', 'src/loop-b.ts#bVal', 'uses', 'exact'), 'loop-a uses bVal')
  ok(hasEdge('src/barrel.ts', 'src/reexported.ts#viaBarrel', 'uses', 'exact'), 'barrel re-export uses viaBarrel (through the alias)')
  ok(hasEdge('src/app.ts', 'src/consumer.ts#useCore', 'uses', 'exact'), 'app uses useCore')
})
check('NewExpression is a calls edge (new Widget() -> Widget)', () => {
  ok(hasEdge('src/news.ts#makeWidget', 'src/types.ts#Widget', 'calls', 'inferred'), 'makeWidget instantiates Widget')
})
check('typeOnly rides only type-only imports/uses (emitted only when true)', () => {
  eq(edgeOf('src/consumer-t.ts', 'src/types.ts', 'imports').typeOnly, true, 'type-only import edge')
  eq(edgeOf('src/news.ts', 'src/types.ts', 'imports').typeOnly, undefined, 'value import edge has no flag')
  eq(edgeOf('src/consumer-t.ts', 'src/types.ts#Widget', 'uses').typeOnly, true, 'type-only uses edge')
  eq(edgeOf('src/news.ts', 'src/types.ts#Widget', 'uses').typeOnly, undefined, 'value uses edge has no flag')
})
check('reexport marks star re-exports only (named re-exports rely on their uses edges)', () => {
  eq(edgeOf('src/entrypoint.ts', 'src/pub.ts', 'imports').reexport, true, 'export * from sets reexport')
  eq(edgeOf('src/barrel.ts', 'src/reexported.ts', 'imports').reexport, undefined, 'named re-export does NOT set reexport')
})
check('endLine spans the declaration on symbols, absent on file nodes; schema is 7', () => {
  const widget = byId.get('src/types.ts#Widget') as any
  const coreFn = byId.get('src/core.ts#coreFn') as any
  ok(widget.endLine >= widget.line, 'Widget endLine >= line')
  ok(coreFn.endLine >= coreFn.line, 'coreFn endLine >= line')
  eq((byId.get('src/core.ts') as any).endLine, undefined, 'file node has no endLine')
  eq(graph.meta.schemaVersion, 7, 'schemaVersion 7')
  eq(graph.meta.edgeKinds.uses, 7, 'seven uses edges')
  eq(graph.meta.edgeKinds.calls, 3, 'three calls edges (incl. the NewExpression)')
})
check('symbol blast gains an exact tier: coreFn dependents split uses(exact) vs calls(inferred)', () => {
  const bf = core.blast(ix, 'src/core.ts#coreFn', { maxDepth: 3, cap: 99 })
  eq(bf.directCount, 2, 'two direct dependents')
  eq(bf.exactDirectCount, 1, 'consumer.ts via uses is exact')
  eq(bf.inferredDirectCount, 1, 'useCore via calls is inferred')
  const consumerRow = bf.direct.find((r: { id: string }) => r.id === 'src/consumer.ts') as { kind: string }
  eq(consumerRow.kind, 'uses', 'the consumer.ts direct row is a uses edge')
})
check('type-only split: Widget blast marks the compile-time-only dependent', () => {
  const bw = core.blast(ix, 'src/types.ts#Widget', { maxDepth: 3, cap: 99 })
  eq(bw.directCount, 3, 'consumer-t + news + makeWidget')
  eq(bw.exactDirectCount, 2, 'two uses edges are exact')
  eq(bw.typeOnlyDirectCount, 1, 'one dependent is compile-time-only')
  const ctRow = bw.direct.find((r: { id: string }) => r.id === 'src/consumer-t.ts') as { typeOnly?: boolean }
  eq(ctRow.typeOnly, true, 'consumer-t.ts is type-only')
})

process.stdout.write('\nfreshness gate:\n')
check('a just-built graph is FRESH', () => {
  const r = checkFreshness(graph, FIXTURE, TOOL_DIR)
  ok(r.continuityOk, 'continuityOk'); ok(r.fresh, 'fresh'); ok(!r.mustRebuild, 'no rebuild'); eq(r.total, 0, 'total')
})
check('a real content change makes it LAG (changed)', () => {
  fs.appendFileSync(path.join(FIXTURE, 'src', 'orphan.ts'), '\nexport const added = 1\n')
  const r = checkFreshness(graph, FIXTURE, TOOL_DIR)
  ok(!r.fresh, 'should not be fresh'); ok(r.changed.includes('src/orphan.ts'), 'orphan.ts in changed'); ok(!r.mustRebuild, 'content drift is not a continuity break')
})
check('a continuity-key mismatch forces a REBUILD (fail closed)', () => {
  const tampered = { ...graph, meta: { ...graph.meta, continuityKey: 'definitely-not-the-key' } }
  const r = checkFreshness(tampered, FIXTURE, TOOL_DIR)
  ok(!r.continuityOk, 'continuity broken'); ok(r.mustRebuild, 'must rebuild')
})

process.stdout.write('\nsource boundary:\n')
// isIgnoredSource matches dir segments anchored on '/', and is always called with an absolute path (build.ts
// + listSources) or a '/'-prefixed one (the watcher) — so the test uses absolute-style paths.
check('isIgnoredSource: build artifacts ignored, but a target’s own webway/ dir is analysed', () => {
  ok(!isIgnoredSource('/proj/src/webway/util.ts'), 'a target’s own webway/ dir must NOT be self-excluded (the delta)')
  ok(isIgnoredSource('/proj/node_modules/x/i.ts'), 'node_modules ignored')
  ok(isIgnoredSource('/proj/.next/types/x.ts'), '.next ignored')
  ok(isIgnoredSource('/proj/.git/hooks/x.ts'), '.git ignored')
  ok(isIgnoredSource('/proj/src/foo.d.ts'), 'declaration files ignored')
  ok(!isIgnoredSource('/proj/src/app.ts'), 'normal source kept')
})
check('stripModuleExports: strips only statement-leading export, mid-line text survives', () => {
  const input = '// tools export things\nexport const keep = 1\nconst s = "export inside string"\n'
  eq(stripModuleExports(input), '// tools export things\nconst keep = 1\nconst s = "export inside string"\n', 'line-leading strip only')
})

process.stdout.write('\nstate location (S1):\n')
// The default out dir is <root>/.webway, so artifacts live with the project and query finds them by cwd.
const env2 = { ...process.env }
delete env2.WEBWAY_OUT
check('default build writes artifacts into <root>/.webway/', () => {
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build.ts'), FIXTURE], { env: env2, stdio: 'pipe' })
  ok(fs.existsSync(path.join(FIXTURE, '.webway', 'webway.json')), '.webway/webway.json exists')
  ok(fs.existsSync(path.join(FIXTURE, '.webway', 'webway.html')), '.webway/webway.html exists')
})
check('query finds the graph by cwd (stats exits 0 from inside the project)', () => {
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'stats'], { cwd: FIXTURE, stdio: 'pipe' })
})
check('sidecars are folded into the manifest + applied to nodes (honesty + gate)', () => {
  fs.writeFileSync(path.join(FIXTURE, 'webway.annotations.json'), JSON.stringify({ 'src/core.ts': { owner: 'team-x' } }))
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build.ts'), FIXTURE], { env: env2, stdio: 'pipe' })

  const g = JSON.parse(fs.readFileSync(path.join(FIXTURE, '.webway', 'webway.json'), 'utf8'))
  ok('webway.annotations.json' in g.meta.manifest, 'annotations sidecar tracked in the manifest')
  const coreNode = g.nodes.find((n: { id: string }) => n.id === 'src/core.ts') as { annotations?: { owner?: string } }
  eq(coreNode.annotations?.owner, 'team-x', 'annotation applied to the node')

  fs.appendFileSync(path.join(FIXTURE, 'webway.annotations.json'), '\n')
  ok(checkFreshness(g, FIXTURE, TOOL_DIR).changed.includes('webway.annotations.json'), 'a sidecar edit surfaces as a LAG')
})

process.stdout.write('\nrunner (S2):\n')
// The published CLI runs prebuilt dist/*.js under plain node — bundle it, then prove node runs the bundle
// against the FIXTURE's default-path graph (left in place by the S1 section above).
check('npm run bundle emits dist/query.js and dist/build.js', () => {
  execFileSync('npm', ['run', 'bundle'], { cwd: TOOL_DIR, stdio: 'pipe' })
  ok(fs.existsSync(path.join(TOOL_DIR, 'dist', 'query.js')), 'dist/query.js exists')
  ok(fs.existsSync(path.join(TOOL_DIR, 'dist', 'build.js')), 'dist/build.js exists')
})
check('node dist/query.js stats runs from inside the project (exit 0)', () => {
  execFileSync(process.execPath, [path.join(TOOL_DIR, 'dist', 'query.js'), 'stats'], { cwd: FIXTURE, stdio: 'pipe' })
})

process.stdout.write('\naffected tests (S3):\n')
check('blast names the test files at each depth (directCount stays depth-1)', () => {
  const b = core.blast(ix, 'src/core.ts', { maxDepth: 3, cap: 9999 }) as { tests: Array<{ id: string; depth: number; via: string }>; testDirectCount: number; testCount: number }
  ok(b.tests.some((t) => t.id === 'test/core.test.ts' && t.depth === 1), 'core.test.ts named at depth 1')
  eq(b.testDirectCount, b.tests.filter((t) => t.depth === 1).length, 'testDirectCount == depth-1 tests')
  eq(core.blast(ix, 'src/consumer.ts', { maxDepth: 3, cap: 9999 }).testCount, 0, 'nothing tests consumer')
})
check('tests are collected transitively (depth > 1, named with via)', () => {
  const mini = core.indexGraph({ meta: {}, nodes: [ { id: 'a.ts', kind: 'file', name: 'a.ts', file: 'a.ts', isTest: false }, { id: 'b.ts', kind: 'file', name: 'b.ts', file: 'b.ts', isTest: false }, { id: 't.test.ts', kind: 'test', name: 't.test.ts', file: 't.test.ts', isTest: true } ], edges: [ { from: 'b.ts', to: 'a.ts', kind: 'imports', confidence: 'exact' }, { from: 't.test.ts', to: 'b.ts', kind: 'tests', confidence: 'exact' } ], adjacency: { 'a.ts': { dependsOn: [], dependedOnBy: ['b.ts'] }, 'b.ts': { dependsOn: ['a.ts'], dependedOnBy: ['t.test.ts'] }, 't.test.ts': { dependsOn: ['b.ts'], dependedOnBy: [] } } })
  const mb = core.blast(mini, 'a.ts', { maxDepth: 3, cap: 99 })
  eq(mb.tests, [{ id: 't.test.ts', depth: 2, via: 'b.ts' }], 'transitive test named with via')
  eq(mb.testDirectCount, 0, 'no direct test'); eq(mb.testCount, 1, 'one test total')
})
check('CLI tests verb names the affected test file', () => {
  const stdout = execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'tests', 'src/core.ts'], { cwd: FIXTURE, stdio: 'pipe', encoding: 'utf8' })
  ok(stdout.includes('test/core.test.ts'), 'stdout names core.test.ts')
})

process.stdout.write('\ntransitive confidence + why receipts (WO-5):\n')
check('transitive confidence is chain-derived (all-exact chain = exact, call hop = inferred)', () => {
  const b = core.blast(ix, 'src/core.ts', { maxDepth: 3, cap: 99 })
  const appRow = b.transitive.find((x: { id: string }) => x.id === 'src/app.ts') as { confidence: string; via: string }
  const mainRow = b.transitive.find((x: { id: string }) => x.id === 'src/app.ts#appMain') as { confidence: string }
  eq(appRow.confidence, 'exact', 'app.ts reaches core.ts over imports -> imports (all exact)')
  eq(mainRow.confidence, 'inferred', 'appMain reaches core.ts across a calls hop -> inferred')
  eq(appRow.via, 'src/consumer.ts', 'via names the discovering predecessor')
})
check('type-only hop gates the transitive chain', () => {
  const ix2 = core.indexGraph({
    meta: {},
    nodes: [
      { id: 'u1', kind: 'file', name: 'u1', file: 'u1', isTest: false },
      { id: 'u2', kind: 'file', name: 'u2', file: 'u2', isTest: false },
      { id: 'u3', kind: 'file', name: 'u3', file: 'u3', isTest: false },
    ],
    edges: [
      { from: 'u1', to: 'u2', kind: 'imports', confidence: 'exact', typeOnly: true },
      { from: 'u2', to: 'u3', kind: 'imports', confidence: 'exact' },
    ],
    adjacency: {
      u1: { dependsOn: ['u2'], dependedOnBy: [] },
      u2: { dependsOn: ['u3'], dependedOnBy: ['u1'] },
      u3: { dependsOn: [], dependedOnBy: ['u2'] },
    },
  })
  const b = core.blast(ix2, 'u3', { maxDepth: 3, cap: 99 })
  const r2 = b.direct.find((x: { id: string }) => x.id === 'u2') as { typeOnly?: boolean }
  const r1 = b.transitive.find((x: { id: string }) => x.id === 'u1') as { typeOnly?: boolean; confidence: string }
  eq(r2.typeOnly, undefined, 'the direct u2 hop is a runtime import — no type-only flag')
  eq(r1.typeOnly, true, 'u1 reaches u3 only across a type-only hop')
  eq(r1.confidence, 'exact', 'both hops are exact even though one is type-only')
})
check('why(): 2-hop all-exact receipt', () => {
  const r = core.why(ix, 'src/core.ts', 'src/app.ts', { maxDepth: 3 }) as { chain: string[]; hops: Array<{ kind: string }>; chainConfidence: string }
  eq(r.chain, ['src/app.ts', 'src/consumer.ts', 'src/core.ts'], 'chain is target-first, seed-member-last')
  eq(r.hops.map((h) => h.kind), ['imports', 'imports'], 'both hops are imports edges')
  eq(r.chainConfidence, 'exact', 'all-exact chain')
})
check('why(): test target chains through its tests hop; unreached returns null', () => {
  const t = core.why(ix, 'src/core.ts', 'test/core.test.ts', { maxDepth: 3 }) as { hops: Array<{ kind: string }> }
  eq(t.hops[0].kind, 'tests', 'first hop is the tests edge')
  eq(core.why(ix, 'src/core.ts', 'src/orphan.ts', { maxDepth: 3 }), null, 'an unreached target returns null')
})
check('CLI blast --why prints the chain; unreached exits 2', () => {
  const stdout = execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'blast', 'src/core.ts', '--why', 'src/app.ts'], { cwd: FIXTURE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  ok(stdout.includes('WHY'), 'stdout carries the WHY header')
  ok(stdout.includes('--imports (exact)-->  src/consumer.ts'), 'stdout shows the first hop, got: ' + stdout)
  let threw = false
  try {
    execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'blast', 'src/core.ts', '--why', 'src/orphan.ts'], { cwd: FIXTURE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    threw = true
    const err = e as { status?: number; stderr?: unknown }
    ok((err.status ?? 0) === 2, 'exit 2 for an unreached target, got: ' + err.status)
    ok(String(err.stderr).includes('not reached'), 'stderr says not reached, got: ' + String(err.stderr))
  }
  ok(threw, 'expected the unreached --why target to exit nonzero')
})
check('CLI blast --why rejects a flag as target (usage error, not a resolve miss)', () => {
  let threw = false
  try {
    execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'blast', 'src/core.ts', '--why', '--json'], { cwd: FIXTURE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    threw = true
    const err = e as { status?: number; stderr?: unknown }
    ok((err.status ?? 0) === 1, 'exit 1 usage error, got: ' + err.status)
    ok(String(err.stderr).includes('--why needs a node id'), 'stderr carries the usage message, got: ' + String(err.stderr))
  }
  ok(threw, 'expected --why with a flag target to exit nonzero')
})

process.stdout.write('\nenvelope + culprit + stats diet (S5):\n')
check('culprit naming: a package.json change is named in the STALE reason', () => {
  const g = JSON.parse(fs.readFileSync(path.join(FIXTURE, '.webway', 'webway.json'), 'utf8'))
  const pkgPath = path.join(FIXTURE, 'package.json')
  const existed = fs.existsSync(pkgPath)
  const original = existed ? fs.readFileSync(pkgPath) : null

  const obj = existed ? JSON.parse(original!.toString()) : {}
  obj.dependencies = { 'webway-probe': '1.0.0' }
  fs.writeFileSync(pkgPath, JSON.stringify(obj))

  const fr2 = checkFreshness(g, FIXTURE, TOOL_DIR)
  try {
    ok(fr2.continuityOk === false, 'a package.json change breaks continuity')
    ok(String(fr2.reason).includes('package.json'), 'the reason names package.json, got: ' + fr2.reason)
  } finally {
    if (existed) fs.writeFileSync(pkgPath, original!)
    else fs.rmSync(pkgPath, { force: true })
  }
})
check('continuity survives a version/scripts-only package.json edit (narrowed fold)', () => {
  const g = JSON.parse(fs.readFileSync(path.join(FIXTURE, '.webway', 'webway.json'), 'utf8'))
  const pkgPath = path.join(FIXTURE, 'package.json')
  const original = fs.readFileSync(pkgPath)
  const obj = JSON.parse(original.toString())
  obj.version = '9.9.9'
  obj.scripts = { probe: 'true' }
  fs.writeFileSync(pkgPath, JSON.stringify(obj))
  try {
    const fr = checkFreshness(g, FIXTURE, TOOL_DIR)
    ok(fr.continuityOk === true, 'version/scripts churn must NOT break continuity')
    ok(!fr.mustRebuild, 'no forced rebuild')
  } finally { fs.writeFileSync(pkgPath, original) }
})
check('stats diet: --json is curated (manifestFiles count, no raw manifest, small line)', () => {
  const stdout = execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'stats', '--json'], { cwd: FIXTURE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const parsed = JSON.parse(stdout) as { answer: { manifestFiles: number; manifest?: unknown } }
  ok(typeof parsed.answer.manifestFiles === 'number' && parsed.answer.manifestFiles > 0, 'manifestFiles is a positive count')
  ok(parsed.answer.manifest === undefined, 'the raw per-file manifest is NOT emitted')
  ok(stdout.trim().length < 2000, 'stats --json line stays small (< 2000 chars)')
})

process.stdout.write('\ndead exports (WO-6):\n')
check('dead(): exactly the 5 unreferenced exported symbols; protected ones stay out', () => {
  const d = (core.dead(ix, '') as Array<{ id: string }>).map((n) => n.id).sort()
  // dead() is the RAW projection — makeWidget/pubFn ARE in it; entrypoint + star-re-export exclusions are query-side.
  eq(d, ['src/app.ts#appMain', 'src/consumer-t.ts#makeW', 'src/core.ts#siblingFn', 'src/loop-b.ts#usesA', 'src/news.ts#makeWidget', 'src/orphan.ts#orphanFn', 'src/pub.ts#pubFn'].sort(), 'raw dead = 7 (2 are excluded query-side)')
  ok(!d.includes('src/core.ts#coreFn'), 'coreFn: used + called + tested')
  ok(!d.includes('src/types.ts#Widget'), 'Widget: a type-only uses edge still protects')
  ok(!d.includes('src/reexported.ts#viaBarrel'), 'viaBarrel: the barrel re-export uses it')
  ok(!d.includes('src/consumer.ts#useCore'), 'useCore: app.ts uses it')
  ok(!d.includes('src/loop-a.ts#aVal'), 'aVal: loop-b uses it')
  ok(!d.includes('src/loop-b.ts#bVal'), 'bVal: loop-a uses it')
})
check('CLI dead --json: entrypoint + star-re-export exclusions, caveats always present', () => {
  const stdout = execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'dead', '--json'], { cwd: FIXTURE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const a = (JSON.parse(stdout) as { answer: { candidates: Array<{ id: string; testedHow: string }>; entrypointExcluded: string[]; reexportExcluded: string[]; unresolvedEntryPoints: string[]; caveats: string[] } }).answer
  // orphan.ts#added is a real dead const the freshness-LAG check (above) appended to orphan.ts, baked into this
  // rebuilt FIXTURE graph; the pristine core.dead check uses the un-mutated OUT graph, so it sees 7 raw / 5 clean.
  eq(a.candidates.map((c) => c.id), ['src/app.ts#appMain', 'src/consumer-t.ts#makeW', 'src/core.ts#siblingFn', 'src/loop-b.ts#usesA', 'src/orphan.ts#orphanFn', 'src/orphan.ts#added'], 'candidates sorted by file then line, entrypoint/star exclusions removed')
  eq(a.entrypointExcluded, ['src/news.ts#makeWidget'], 'package.json main = src/news.ts excludes makeWidget')
  eq(a.reexportExcluded, ['src/pub.ts#pubFn'], 'exports . -> entrypoint.ts star-chains to pub.ts')
  eq(a.unresolvedEntryPoints, [], 'both entrypoints resolve to graph nodes')
  ok(a.caveats.length >= 4, 'the Rice caveat block is always present')
  eq((a.candidates.find((c) => c.id === 'src/core.ts#siblingFn') as { testedHow: string }).testedHow, 'file', 'siblingFn row carries its tested tier')
  const text = execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'dead'], { cwd: FIXTURE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  ok(text.includes('cannot see'), 'text mode prints the caveat block')
  ok(text.includes('testedHow file'), 'text mode shows the per-candidate tested tier')
})

// MUST run last: it mutates the fixture (touches core.ts) so the freshness gate has a diff to scope.
process.stdout.write('\nimpact (S4):\n')
check('impact --json: union of affected code + tests over a touched file', () => {
  fs.appendFileSync(path.join(FIXTURE, 'src/core.ts'), '\n// impact-probe\n')
  const stdout = execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'impact', '--json'], { cwd: FIXTURE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const parsed = JSON.parse(stdout) as { v: number; freshness: { fresh: boolean } | null; answer: { seeds: string[]; affected: Array<{ id: string }>; tests: Array<{ id: string }> } }
  eq(parsed.v, 1, 'envelope version')
  ok(!!parsed.freshness && parsed.freshness.fresh === false, 'freshness envelope reports not-fresh (core.ts was just touched)')
  const r = parsed.answer
  ok(r.seeds.includes('src/core.ts'), 'the touched file is a seed')
  ok(r.affected.some((a) => a.id === 'src/consumer.ts'), 'consumer.ts is in the union blast')
  ok(r.tests.some((t) => t.id === 'test/core.test.ts'), 'core.test.ts is in the tests to run')
})
check('impact --staged fails politely when the tree is not a git repo', () => {
  let threw = false
  try {
    execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'impact', '--staged'], { cwd: FIXTURE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    threw = true
    const err = e as { status?: number; stderr?: unknown }
    ok((err.status ?? 0) > 0, 'nonzero exit on missing git repo')
    ok(String(err.stderr).includes('git'), 'stderr mentions git')
  }
  ok(threw, 'expected --staged to throw outside a git repo')
})
check('impact --staged surfaces a staged NON-ASCII filename (F1: git -z, not dropped by core.quotePath)', () => {
  const g = path.join(WORK, 'f1-nonascii')
  fs.rmSync(g, { recursive: true, force: true })
  fs.mkdirSync(g, { recursive: true })
  fs.writeFileSync(path.join(g, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'esnext', target: 'esnext' }, include: ['*.ts'] }))
  fs.writeFileSync(path.join(g, 'café.ts'), 'export const cafe = 1\n')
  execFileSync('git', ['init'], { cwd: g, stdio: 'pipe' })
  execFileSync('git', ['add', 'café.ts'], { cwd: g, stdio: 'pipe' }) // staged as an addition — no commit needed
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build.ts'), g], { cwd: g, stdio: 'pipe' })
  const stdout = execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'impact', '--staged', '--json'], { cwd: g, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const parsed = JSON.parse(stdout) as { answer: { seeds: string[] } }
  ok(parsed.answer.seeds.includes('café.ts'), 'the staged non-ASCII filename appears as a seed (git -z passes it verbatim; quotePath would drop it)')
})
check('impact --since <bad-ref> names the unknown ref (not "git unavailable")', () => {
  const g = path.join(WORK, 'f1-nonascii')
  let threw = false
  try {
    execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'impact', '--since', 'definitely-not-a-ref'], { cwd: g, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    threw = true
    const err = e as { status?: number; stderr?: unknown }
    ok((err.status ?? 0) === 1, 'exit 1')
    ok(String(err.stderr).includes('unknown git ref: definitely-not-a-ref'), 'stderr names the ref, got: ' + String(err.stderr))
  }
  ok(threw, 'expected a nonzero exit')
})
check('CLI dead without a package.json states that nothing was excluded', () => {
  // f1-nonascii is its own fresh git project (built above, no package.json) — a LAG there is fine for dead.
  const g = path.join(WORK, 'f1-nonascii')
  const stdout = execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'dead', '--json'], { cwd: g, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const a = (JSON.parse(stdout) as { answer: { candidates: Array<{ id: string }>; caveats: string[] } }).answer
  ok(a.candidates.some((c) => c.id === 'café.ts#cafe'), 'the sole export is a candidate — no entrypoint protects it')
  ok(a.caveats.some((c) => c.includes('no package.json entrypoints resolved')), 'names the missing-package.json caveat')
})

process.stdout.write('\ninit (S6):\n')
const BEGIN6 = '<!-- webway:begin -->'
check('init: wires the agent fragment + gitignore without rebuilding (graph already exists)', () => {
  const errFile = path.join(WORK, 'init.err')
  const fd = fs.openSync(errFile, 'w')
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'init'], { cwd: FIXTURE, stdio: ['ignore', 'pipe', fd], encoding: 'utf8' })
  fs.closeSync(fd)
  ok(!fs.readFileSync(errFile, 'utf8').includes('building first'), 'graph already existed — init must not rebuild')

  const agents = path.join(FIXTURE, 'AGENTS.md')
  ok(fs.existsSync(agents), 'AGENTS.md created')
  const ac = fs.readFileSync(agents, 'utf8')
  ok(ac.indexOf(BEGIN6) >= 0 && ac.indexOf(BEGIN6) === ac.lastIndexOf(BEGIN6), 'exactly one begin marker')
  ok(ac.includes('webway blast'), 'fragment names webway blast')
  ok(fs.readFileSync(path.join(FIXTURE, '.gitignore'), 'utf8').split('\n').some((l) => l.trim() === '.webway/'), 'gitignore has a .webway/ line')
})
check('init is idempotent: second run keeps one marker + one gitignore line', () => {
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'init'], { cwd: FIXTURE, stdio: 'pipe', encoding: 'utf8' })
  const ac = fs.readFileSync(path.join(FIXTURE, 'AGENTS.md'), 'utf8')
  ok(ac.indexOf(BEGIN6) >= 0 && ac.indexOf(BEGIN6) === ac.lastIndexOf(BEGIN6), 'still exactly one marker')
  eq(fs.readFileSync(path.join(FIXTURE, '.gitignore'), 'utf8').split('\n').filter((l) => l.trim() === '.webway/').length, 1, 'exactly one .webway/ line')
})
check('init prefers an existing CLAUDE.md and does not recreate AGENTS.md', () => {
  fs.rmSync(path.join(FIXTURE, 'AGENTS.md'), { force: true })
  fs.writeFileSync(path.join(FIXTURE, 'CLAUDE.md'), '# fixture\n')
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'init'], { cwd: FIXTURE, stdio: 'pipe', encoding: 'utf8' })
  const cc = fs.readFileSync(path.join(FIXTURE, 'CLAUDE.md'), 'utf8')
  ok(cc.includes(BEGIN6) && cc.includes('webway blast'), 'fragment injected into CLAUDE.md')
  ok(!fs.existsSync(path.join(FIXTURE, 'AGENTS.md')), 'AGENTS.md not recreated')
})

process.stdout.write('\nviewer data-island escape (S8 security):\n')
check('a </script> in a file path cannot break out of the data island — any tag case', () => {
  const outDir = path.join(WORK, 'viewer-escape')
  fs.mkdirSync(outDir, { recursive: true })
  // A path assembled across the separator from an untrusted repo: dir `x<` + file `SCRIPT>…` -> `x</SCRIPT>…`.
  // Uppercase on purpose: the HTML parser closes </script> case-insensitively, so this is the exact vector a
  // lowercase-only escape missed.
  const evil = 'x</SCRIPT><img src=x onerror=alert(1)>.ts'
  const g = { meta: {}, nodes: [{ id: evil, kind: 'file', name: 'x', file: evil, dir: 'x<', module: 'x<', line: 1, exported: true, isTest: false, tested: false, testedHow: 'none' }], edges: [], adjacency: {} }
  writeViewerHtml(g as never, TOOL_DIR, outDir) // uses the REAL viewer/ template + graph-core
  const html = fs.readFileSync(path.join(outDir, 'webway.html'), 'utf8')
  const marker = 'id="graph-data" type="application/json">'
  const s = html.indexOf(marker) + marker.length
  const island = html.slice(s, html.indexOf('</script>', s))
  ok(island.indexOf('<') === -1, 'no raw < survives in the data island (every < escaped to the \\u003c JSON escape)')
  ok(island.indexOf('\\u003c') >= 0, 'the path\'s < was neutralized to \\u003c')
})

process.stdout.write('\ncomputeCycles (extracted Tarjan):\n')
const adjOf = (deps: Record<string, string[]>) => Object.fromEntries(Object.entries(deps).map(([k, v]) => [k, { dependsOn: v, dependedOnBy: [] }]))
check('a self-loop is not a non-trivial cycle (size-1 SCC filtered)', () => {
  eq(computeCycles(['a'], adjOf({ a: ['a'] }) as never), [], 'a self-dependency is not a size>1 SCC')
})
check('a pure DAG has no cycles', () => {
  eq(computeCycles(['a', 'b', 'c'], adjOf({ a: ['b'], b: ['c'], c: [] }) as never), [], 'no SCC>1 in a DAG')
})
check('two disjoint cycles, sorted largest-first', () => {
  const c = computeCycles(['a', 'b', 'c', 'd', 'e'], adjOf({ a: ['b'], b: ['a'], c: ['d'], d: ['e'], e: ['c'] }) as never)
  eq(c.map((s) => s.length), [3, 2], 'the 3-cycle sorts before the 2-cycle')
  eq([...c[0]!].sort(), ['c', 'd', 'e'], '3-member SCC')
  eq([...c[1]!].sort(), ['a', 'b'], '2-member SCC')
})

process.stdout.write('\ncontinuity fold (2b):\n')
check('extractor fold covers build.ts import closure (list + src/build/ + allowlist)', () => {
  const SRC = path.join(TOOL_DIR, 'src')
  const FOLDED = ['build.ts', 'manifest.ts', 'continuity.ts', 'scc.ts'] // hashed by name in continuity.ts's EXTRACTOR_FILES
  // which-project / where-written / how-spawned / packaging-only / version-folded-separately / read-side engine
  const ALLOWED_NON_CONTENT = ['root.ts', 'paths.ts', 'runner.ts', 'inline-viewer.ts', 'schema.ts', 'graph-core.mjs']

  // '.ts' default; '.mjs' catches graph-core.mjs. Bare (extensionless) specifiers get an extension appended.
  const resolveLocal = (fromAbs: string, spec: string): string | null => {
    const base = path.resolve(path.dirname(fromAbs), spec)
    if (base.endsWith('.ts') || base.endsWith('.mjs')) return fs.existsSync(base) ? base : null
    if (fs.existsSync(base + '.ts')) return base + '.ts'
    if (fs.existsSync(base + '.mjs')) return base + '.mjs'
    return null
  }

  const seen = new Set<string>()
  const walk = (abs: string): void => {
    if (seen.has(abs)) return
    seen.add(abs)
    for (const line of fs.readFileSync(abs, 'utf8').split('\n')) {
      if (!line.includes(" from '")) continue
      const q1 = line.indexOf("'")
      const q2 = line.lastIndexOf("'")
      if (q2 <= q1) continue
      const spec = line.slice(q1 + 1, q2)
      if (!spec.startsWith('.')) continue // local specifiers only; build/ modules reach their siblings via '../', not './'
      const resolved = resolveLocal(abs, spec)
      if (resolved && resolved.startsWith(SRC + path.sep)) walk(resolved)
    }
  }
  walk(path.join(SRC, 'build.ts'))

  for (const abs of seen) {
    const rel = path.relative(SRC, abs).split(path.sep).join('/')
    const covered = FOLDED.includes(rel) || rel.startsWith('build/') || ALLOWED_NON_CONTENT.includes(rel)
    ok(covered, 'reached ' + rel + ' is neither folded nor under build/ nor allowlisted — extractor drift (fold it or justify it)')
  }
})

process.stdout.write('\ncanonical assembly (2b):\n')
check('two cold builds of one tree are byte-identical (canonical order)', () => {
  const a = path.join(WORK, 'canon-a')
  const b = path.join(WORK, 'canon-b')
  // Build the PRISTINE committed fixture twice; WEBWAY_OUT redirects every artifact so test/fixture stays clean
  // (the gitignore nudge is env-gated, build.ts:74). Byte-identity minus meta.builtAt is the warm/cold floor.
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build.ts'), FIXTURE_SRC], { env: { ...process.env, WEBWAY_OUT: a }, stdio: 'pipe' })
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build.ts'), FIXTURE_SRC], { env: { ...process.env, WEBWAY_OUT: b }, stdio: 'pipe' })
  ok(!fs.existsSync(path.join(FIXTURE_SRC, '.webway')), 'a WEBWAY_OUT build wrote no .webway into the committed fixture')
  const ga = JSON.parse(fs.readFileSync(path.join(a, 'webway.json'), 'utf8'))
  const gb = JSON.parse(fs.readFileSync(path.join(b, 'webway.json'), 'utf8'))
  delete ga.meta.builtAt
  delete gb.meta.builtAt
  ok(stableStringify(ga) === stableStringify(gb), 'two cold builds of the same tree differ after deleting meta.builtAt')
})

process.stdout.write('\nincremental cache (2b):\n')
// One tree copied fresh from the pristine fixture, with an annotations sidecar written BEFORE the build so the
// graph carries an assembly-time truth (owner + tested) the cache entries must NOT. Default out (env2 drops
// WEBWAY_OUT) so the cache lands beside the graph in CTREE/.webway.
const CTREE = path.join(WORK, '2b-cache')
fs.cpSync(FIXTURE_SRC, CTREE, { recursive: true })
fs.writeFileSync(path.join(CTREE, 'webway.annotations.json'), JSON.stringify({ 'src/core.ts': { owner: 'team-x' } }))
const cacheStdout = execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build.ts'), CTREE], { env: env2, stdio: 'pipe', encoding: 'utf8' })
const cacheGraph = JSON.parse(fs.readFileSync(path.join(CTREE, '.webway', 'webway.json'), 'utf8'))
const cacheJson = JSON.parse(fs.readFileSync(path.join(CTREE, '.webway', 'webway.cache.json'), 'utf8'))

check('build writes webway.cache.json beside the graph (header + key set)', () => {
  ok(fs.existsSync(path.join(CTREE, '.webway', 'webway.cache.json')), 'cache file exists beside the graph')
  eq(cacheJson.continuityKey, cacheGraph.meta.continuityKey, 'cache header continuityKey matches the graph')
  const fileIds = cacheGraph.nodes.filter((n: { kind: string }) => n.kind === 'file' || n.kind === 'test').map((n: { id: string }) => n.id).sort()
  eq(Object.keys(cacheJson.entries).sort(), fileIds, 'entries key set == the graph file+test node ids')
})
check('cache entries are extraction-pure (no assembly truths)', () => {
  const gCore = cacheGraph.nodes.find((n: { id: string }) => n.id === 'src/core.ts') as { tested: boolean; annotations?: { owner?: string } }
  ok(gCore.tested === true, 'the GRAPH core.ts node is tested (an assembly truth)')
  eq(gCore.annotations?.owner, 'team-x', 'the GRAPH core.ts node carries the annotation')
  const entry = cacheJson.entries['src/core.ts'] as { nodes: Array<{ id: string; tested: boolean; testedHow: string; annotations?: unknown }> }
  const entryFile = entry.nodes.find((n) => n.id === 'src/core.ts')!
  ok(entryFile.tested === false, 'the CACHE core.ts file node is NOT tested')
  eq(entryFile.testedHow, 'none', 'the CACHE core.ts file node testedHow is none')
  ok(!('annotations' in entryFile), 'the CACHE core.ts file node has no annotations key')
  for (const n of entry.nodes) ok(n.tested === false, 'every CACHE node of core.ts is untested: ' + n.id)
})
check('meta.build reports the cold mode + summary row printed', () => {
  eq(cacheGraph.meta.build.mode, 'cold', 'meta.build.mode is cold')
  eq(cacheGraph.meta.build.rederived, 14, 'rederived == the 14 emitted files')
  eq(cacheGraph.meta.build.reused, 0, 'reused == 0 on a cold build')
  ok(cacheStdout.includes('build       : cold'), 'the summary prints the cold build row')
  // WEBWAY_OUT isolation: a redirected build writes its cache into THAT dir and never touches the default one.
  const cachePath = path.join(CTREE, '.webway', 'webway.cache.json')
  const stampBefore = fs.statSync(cachePath).mtimeMs
  const outDir = path.join(WORK, '2b-cache-out')
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build.ts'), CTREE], { env: { ...process.env, WEBWAY_OUT: outDir }, stdio: 'pipe' })
  ok(fs.existsSync(path.join(outDir, 'webway.cache.json')), 'the redirected build wrote its cache into WEBWAY_OUT')
  eq(fs.statSync(cachePath).mtimeMs, stampBefore, 'the default-dir cache mtime is untouched by a redirected build')
})

process.stdout.write('\nincremental planner (2b):\n')
// PURE unit tests of the worklist on synthetic FileFacts — no program, no build. mkEntry fills a minimal
// type-correct entry; imp is a raw imports candidate (assemble's gate/merge are irrelevant to propagation).
const mkEntry = (overrides: Partial<FileFacts> = {}): FileFacts => ({
  isTest: false, globalish: false, surface: { hash: 'h', republishTargets: [] },
  nodes: [], moduleEdges: [], callEdges: [], testRefs: [], probes: [], ...overrides,
})
const imp = (from: string, to: string): GEdge => ({ from, to, kind: 'imports', confidence: 'exact' })

check('body-only change recomputes exactly the dirty file', () => {
  const entries = { 'a.ts': mkEntry(), 'b.ts': mkEntry({ moduleEdges: [imp('b.ts', 'a.ts')] }) }
  eq([...propagate(entries, new Set(['a.ts']), new Set<string>())].sort(), ['a.ts'], 'no surface flip -> only a.ts recomputes')
})
check('surface change pulls direct dependents, transitive stop holds', () => {
  const entries = {
    'a.ts': mkEntry(),
    'b.ts': mkEntry({ moduleEdges: [imp('b.ts', 'a.ts')] }),
    'c.ts': mkEntry({ moduleEdges: [imp('c.ts', 'b.ts')] }),
  }
  // b imports a, c imports b; a's surface flips. b (direct) recomputes; c does NOT (b re-exports nothing).
  eq([...propagate(entries, new Set(['a.ts']), new Set(['a.ts']))].sort(), ['a.ts', 'b.ts'], 'reaches b, stops before c')
})
check('star chain propagates through republishTargets', () => {
  const entries = {
    'impl.ts': mkEntry(),
    'barrel.ts': mkEntry({ moduleEdges: [imp('barrel.ts', 'impl.ts')], surface: { hash: 'h', republishTargets: ['impl.ts'] } }),
    'user.ts': mkEntry({ moduleEdges: [imp('user.ts', 'barrel.ts')] }),
  }
  // barrel re-exports impl (republishTargets) so the flag rides the conduit through to user.
  eq([...propagate(entries, new Set(['impl.ts']), new Set(['impl.ts']))].sort(), ['barrel.ts', 'impl.ts', 'user.ts'], 'star conduit reaches user')
})
check('named re-export chain propagates the same way', () => {
  // republishTargets carries the resolved target for named AND star re-exports — propagate can't tell them apart.
  const entries = {
    'impl.ts': mkEntry(),
    'barrel.ts': mkEntry({ moduleEdges: [imp('barrel.ts', 'impl.ts')], surface: { hash: 'h', republishTargets: ['impl.ts'] } }),
    'user.ts': mkEntry({ moduleEdges: [imp('user.ts', 'barrel.ts')] }),
  }
  eq([...propagate(entries, new Set(['impl.ts']), new Set(['impl.ts']))].sort(), ['barrel.ts', 'impl.ts', 'user.ts'], 'named conduit == star conduit')
})
check('import-backed local export list propagates (via*/eassign widening)', () => {
  // g: `import * as ns from ./f; export { ns }` — republishTargets widens to f though the export list is local; h
  // imports g with NO edge to f, yet must recompute when f gains a name.
  const entries = {
    'f.ts': mkEntry(),
    'g.ts': mkEntry({ moduleEdges: [imp('g.ts', 'f.ts')], surface: { hash: 'h', republishTargets: ['f.ts'] } }),
    'h.ts': mkEntry({ moduleEdges: [imp('h.ts', 'g.ts')] }),
  }
  ok([...propagate(entries, new Set(['f.ts']), new Set(['f.ts']))].includes('h.ts'), 'h reached via g conduit despite no f edge')
})
check('testRef targets are dependents', () => {
  const entries = {
    'a.ts': mkEntry(),
    't.test.ts': mkEntry({ isTest: true, testRefs: [{ k: 'symbol', file: 'a.ts', name: 'x' }] }),
  }
  ok([...propagate(entries, new Set(['a.ts']), new Set(['a.ts']))].includes('t.test.ts'), 'a test referencing a.ts recomputes on a.ts surface flip')
})

process.stdout.write('\nincremental equivalence (2b):\n')
// Every tree here is a FRESH copy of the pristine committed fixture (never the S4-mutated FIXTURE). mkTree copies
// FIXTURE_SRC + writes any extra files; buildTree spawns build.ts (optionally --cold / into a WEBWAY_OUT dir);
// warmVsCold builds warm-in-place then cold-into-a-fresh-dir and asserts the two graphs are byte-identical minus
// meta.builtAt/build — that equivalence IS the wave's product guarantee.
const env2NoOut = { ...process.env }
delete env2NoOut.WEBWAY_OUT
const mkTree = (name: string, extra?: Record<string, string>): string => {
  const tree = path.join(WORK, '2b-' + name)
  fs.cpSync(FIXTURE_SRC, tree, { recursive: true })
  for (const [rel, content] of Object.entries(extra ?? {})) {
    const p = path.join(tree, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, content)
  }
  return tree
}
const buildTree = (tree: string, opts?: { out?: string; cold?: boolean }): string =>
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build.ts'), tree, ...(opts?.cold ? ['--cold'] : [])],
    { env: opts?.out ? { ...process.env, WEBWAY_OUT: opts.out } : env2NoOut, stdio: 'pipe', encoding: 'utf8' })
const readGraph = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'webway.json'), 'utf8'))
const warmVsCold = (tree: string, tag: string) => {
  buildTree(tree) // warm: writes into tree/.webway, which already holds the cache from the prior build
  const coldDir = path.join(WORK, '2b-cold-' + tag)
  fs.mkdirSync(coldDir, { recursive: true })
  buildTree(tree, { out: coldDir }) // a fresh out dir has no cache -> a guaranteed cold build of the same tree
  const w = readGraph(path.join(tree, '.webway'))
  const c = readGraph(coldDir)
  const wb = w.meta.build
  delete w.meta.builtAt
  delete c.meta.builtAt
  delete w.meta.build
  delete c.meta.build
  eq(stableStringify(w), stableStringify(c), tag + ': warm must equal fresh cold')
  return wb
}

check('body-only edit re-derives exactly one file (warm ≡ cold)', () => {
  const t = mkTree('body')
  const cold0 = buildTree(t) // initial cold build seeds the cache
  ok(cold0.includes('build       : cold'), 'the initial build is cold, got: ' + cold0)
  // Body edit: 'return 1' -> 'return 11'. Replace the exact line (a whole-file split/join would also rewrite the
  // new 'return 11' on a rerun); no regex — split('\n') + index match, then a per-line split/join on that line.
  const corePath = path.join(t, 'src', 'core.ts')
  const lines = fs.readFileSync(corePath, 'utf8').split('\n')
  const idx = lines.findIndex((l) => l.includes('return 1'))
  ok(idx >= 0, 'core.ts has a return 1 line')
  lines[idx] = lines[idx].split('return 1').join('return 11')
  fs.writeFileSync(corePath, lines.join('\n'))
  const wb = warmVsCold(t, 'body')
  eq(wb.mode, 'incremental', 'a body edit stays incremental')
  eq(wb.rederived, 1, 'exactly one file re-derived')
  eq(wb.reused, 13, 'the other 13 files reused')
})
check('export-surface change pulls dependents incl. the test, transitive stop holds', () => {
  const t = mkTree('surface')
  buildTree(t)
  fs.appendFileSync(path.join(t, 'src', 'core.ts'), '\nexport const zz = 1\n')
  const wb = warmVsCold(t, 'surface')
  // core.ts (dirty + surface flip) + consumer.ts (imports/uses core) + test/core.test.ts (testRefs); app.ts stays
  // reused because consumer's OWN surface never flips, so propagation stops at core's direct dependents.
  eq(wb.rederived, 3, 'core + consumer + the test re-derive; app.ts does not')
})
check('sidecar-only change reassembles with NO program', () => {
  const t = mkTree('sidecar')
  buildTree(t)
  fs.writeFileSync(path.join(t, 'webway.annotations.json'), JSON.stringify({ 'src/core.ts': { owner: 'team-y' } }))
  const wb = warmVsCold(t, 'sidecar')
  eq(wb.rederived, 0, 'no file re-derived (a sidecar is assembly-time, not extraction)')
  eq(wb.checkerFiles, 0, 'no compiler program created at all')
  const coreNode = readGraph(path.join(t, '.webway')).nodes.find((n: { id: string }) => n.id === 'src/core.ts')
  eq(coreNode.annotations?.owner, 'team-y', 'the warm graph applied the new annotation')
})
check('no-op rebuild is program-free and advances builtAt', () => {
  const t = mkTree('noop')
  buildTree(t)
  const before = readGraph(path.join(t, '.webway')).meta.builtAt
  const wb = warmVsCold(t, 'noop')
  eq(wb.rederived, 0, 'no source change -> nothing re-derived')
  ok(readGraph(path.join(t, '.webway')).meta.builtAt >= before, 'builtAt was re-stamped (>= the prior build)')
})
check('corrupt cache falls back to cold and stays correct', () => {
  const t = mkTree('corrupt')
  buildTree(t)
  fs.writeFileSync(path.join(t, '.webway', 'webway.cache.json'), 'not json')
  const wb = warmVsCold(t, 'corrupt')
  eq(wb.mode, 'cold', 'an unparseable cache floors to cold')
  ok(String(wb.coldReason).includes('cache'), 'coldReason names the cache, got: ' + wb.coldReason)
})
check('reconcile forces the full cold rebuild', () => {
  const t = mkTree('reconcile')
  buildTree(t)
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'reconcile'], { cwd: t, stdio: 'pipe' })
  const g = readGraph(path.join(t, '.webway'))
  eq(g.meta.build.mode, 'cold', 'reconcile rebuilds cold')
  ok(String(g.meta.build.coldReason).includes('--cold'), 'reconcile passes --cold, got: ' + g.meta.build.coldReason)
})

// The full equivalence battery: each scenario ends with the warmVsCold byte-equivalence (the wave's product
// guarantee); the count/mode/coldReason assertions prove the SCOPING claim on top of the identical output.
check('export rename ripples through named + star conduits (warm ≡ cold)', () => {
  const t = mkTree('chains', {
    'src/chain-impl.ts': 'export const chained = (): number => 1\nexport const chainedAlt = (): number => 2\n',
    'src/chain-barrel.ts': "export { chained } from './chain-impl'\n",
    'src/chain-star.ts': "export * from './chain-impl'\n",
    'src/chain-user.ts': "import { chained } from './chain-barrel'\nexport const cu = (): number => chained()\n",
    'src/chain-star-user.ts': "import { chainedAlt } from './chain-star'\nexport const csu = (): number => chainedAlt()\n",
  })
  buildTree(t)
  // Rename the export chained -> chainedX (whole-file rewrite, deterministic); barrel/star's re-export and
  // user/star-user's import of chained now dangle — warm ≡ cold must agree those edges are gone.
  fs.writeFileSync(path.join(t, 'src', 'chain-impl.ts'), 'export const chainedX = (): number => 1\nexport const chainedAlt = (): number => 2\n')
  const wb = warmVsCold(t, 'chains')
  // impl (dirty + surface flip) + barrel/star (cached-edge dependents that republish impl) + user/star-user
  // (flagged through the barrel/star conduits) = 5; the base fixture's 14 files stay reused.
  eq(wb.rederived, 5, 'impl + barrel + star + user + star-user re-derive')
})
check('a NEW name reaches a consumer with no prior edge (propagation proof)', () => {
  const t = mkTree('killer', {
    'src/k-impl.ts': 'export const k1 = (): number => 1\n',
    'src/k-barrel.ts': "export { k1, kNew } from './k-impl'\n",
    'src/k-user.ts': "import { kNew } from './k-barrel'\nexport const ku = (): number => 1\n",
  })
  buildTree(t) // kNew dangles (no diagnostics gate); k-user's ONLY cached edge is imports -> k-barrel
  fs.appendFileSync(path.join(t, 'src', 'k-impl.ts'), 'export const kNew = (): number => 9\n')
  const wb = warmVsCold(t, 'killer')
  eq(wb.rederived, 3, 'impl + barrel (republishTargets) + user (dependent of the flagged barrel)')
  // A dependents-only planner without conduit propagation never re-derives k-user, so this brand-new uses edge
  // would be missing warm — warm ≡ cold already passed, so assert the edge really is present.
  const w = readGraph(path.join(t, '.webway'))
  ok(w.edges.some((e: { from: string; to: string; kind: string; confidence: string }) =>
    e.from === 'src/k-user.ts' && e.to === 'src/k-impl.ts#kNew' && e.kind === 'uses' && e.confidence === 'exact'),
    'warm graph carries the new k-user -> k-impl#kNew uses/exact edge')
})
check('type-only flip re-derives one file, flags flip (warm ≡ cold)', () => {
  const t = mkTree('tonly')
  buildTree(t)
  // Flip `import type { Widget }` -> `import { Widget }` by line-index replace (no regex, no whole-file join).
  const ctPath = path.join(t, 'src', 'consumer-t.ts')
  const lines = fs.readFileSync(ctPath, 'utf8').split('\n')
  const idx = lines.findIndex((l) => l.includes("import type { Widget } from './types'"))
  ok(idx >= 0, 'consumer-t.ts has the type-only import line')
  lines[idx] = "import { Widget } from './types'"
  fs.writeFileSync(ctPath, lines.join('\n'))
  const wb = warmVsCold(t, 'tonly')
  eq(wb.rederived, 1, 'only consumer-t.ts re-derives (its export surface never flipped)')
  const w = readGraph(path.join(t, '.webway'))
  const e = w.edges.find((x: { from: string; to: string; kind: string; typeOnly?: boolean }) =>
    x.from === 'src/consumer-t.ts' && x.to === 'src/types.ts' && x.kind === 'imports')
  ok(!!e, 'the imports edge exists')
  eq(e.typeOnly, undefined, 'typeOnly cleared once it is a value import')
})
check('test-file-only change refolds tested tiers globally from cache', () => {
  const t = mkTree('tfile')
  buildTree(t)
  const pre = readGraph(path.join(t, '.webway'))
  eq(pre.nodes.find((n: { id: string }) => n.id === 'src/orphan.ts#orphanFn').testedHow, 'none', 'pre-state: orphanFn is untested')
  fs.appendFileSync(path.join(t, 'test', 'core.test.ts'), "import { orphanFn } from '../src/orphan'\nif (orphanFn() !== 3) throw new Error('x')\n")
  const wb = warmVsCold(t, 'tfile')
  eq(wb.rederived, 1, 'only the test file re-derives')
  // orphan.ts is NOT re-extracted (cached), yet assembly refolds its tested flags from the merged testRefs.
  const w = readGraph(path.join(t, '.webway'))
  eq(w.nodes.find((n: { id: string }) => n.id === 'src/orphan.ts#orphanFn').testedHow, 'symbol', 'orphanFn now symbol-tested from cache')
  ok(w.nodes.find((n: { id: string }) => n.id === 'src/orphan.ts').tested === true, 'orphan.ts file node now tested')
})
check('deletion forces cold (and stays correct)', () => {
  const t = mkTree('del')
  buildTree(t)
  fs.rmSync(path.join(t, 'src', 'orphan.ts'))
  const wb = warmVsCold(t, 'del')
  eq(wb.mode, 'cold', 'a deleted file floors to cold')
  ok(String(wb.coldReason).includes('deleted'), 'coldReason names the deletion, got: ' + wb.coldReason)
  ok(!readGraph(path.join(t, '.webway')).nodes.some((n: { id: string }) => n.id === 'src/orphan.ts'), 'the deleted file has no node')
})
check('addition forces cold', () => {
  const t = mkTree('add')
  buildTree(t)
  fs.writeFileSync(path.join(t, 'src', 'late.ts'), "import { coreFn } from './core'\nexport const late = (): number => coreFn()\n")
  const wb = warmVsCold(t, 'add')
  eq(wb.mode, 'cold', 'an added file floors to cold')
  ok(String(wb.coldReason).includes('added'), 'coldReason names the addition, got: ' + wb.coldReason)
  ok(readGraph(path.join(t, '.webway')).nodes.some((n: { id: string }) => n.id === 'src/late.ts'), 'the added file is in the cold graph')
})

// (7) globalish: a script file declares import-less globals. Built once, mutated across the two phase checks.
const gt = mkTree('globals', {
  'src/globals.ts': 'function globalHelper(): number {\n  return 7\n}\n',
  'src/gcaller.ts': 'export const useG = (): number => globalHelper()\n',
})
buildTree(gt)
check('globalish caller re-derives warm with the calls edge intact', () => {
  // Sanity: the scenario is real — a module resolves a bare call into the script's global.
  const g0 = readGraph(path.join(gt, '.webway'))
  ok(g0.edges.some((e: { from: string; to: string; kind: string }) =>
    e.from === 'src/gcaller.ts#useG' && e.to === 'src/globals.ts#globalHelper' && e.kind === 'calls'),
    'the initial cold graph has the global calls edge')
  fs.appendFileSync(path.join(gt, 'src', 'gcaller.ts'), '\n// probe\n')
  const wb = warmVsCold(gt, 'globals-a')
  eq(wb.mode, 'incremental', 'a caller-body edit stays incremental')
  eq(wb.rederived, 1, 'only gcaller.ts re-derives')
  // globals.ts joined the scoped rootNames, so the checker still resolves the bare call warm — edge survives.
  const w = readGraph(path.join(gt, '.webway'))
  ok(w.edges.some((e: { from: string; to: string; kind: string }) =>
    e.from === 'src/gcaller.ts#useG' && e.to === 'src/globals.ts#globalHelper' && e.kind === 'calls'),
    'the calls edge survives the incremental rebuild')
})
check('globalish content change forces cold', () => {
  // Editing a script's global body is edge-invisible to its callers, so cold is the only airtight answer.
  const gp = path.join(gt, 'src', 'globals.ts')
  const gl = fs.readFileSync(gp, 'utf8').split('\n')
  const gi = gl.findIndex((l) => l.includes('return 7'))
  gl[gi] = gl[gi].split('return 7').join('return 8')
  fs.writeFileSync(gp, gl.join('\n'))
  const wb = warmVsCold(gt, 'globals-b')
  eq(wb.mode, 'cold', 'a globalish content change floors to cold')
  ok(String(wb.coldReason).includes('global'), 'coldReason names the global-script change, got: ' + wb.coldReason)
})

// (8)/(9) trigger-4: outside.ts sits at the tree ROOT, outside tsconfig's include (src/**, test/**) — pulled into
// the program only by the import. Built once; (8) drops the import, (9) restores it on the SAME tree.
const xt = mkTree('t4b', {
  'outside.ts': 'export const OUT = 1\n',
  'src/importer-x.ts': "import { OUT } from '../outside'\nexport const useOut = (): number => OUT\n",
})
buildTree(xt)
check('trigger-4(b): dropping the last import of an unglobbed file forces cold (no ghost node)', () => {
  ok(readGraph(path.join(xt, '.webway')).nodes.some((n: { id: string }) => n.id === 'outside.ts'), 'the cold graph pulled outside.ts in')
  // useOut's own surface (decl|useOut|function) is unchanged, so only trigger-4 can catch the dropped import.
  fs.writeFileSync(path.join(xt, 'src', 'importer-x.ts'), 'export const useOut = (): number => 1\n')
  const wb = warmVsCold(xt, 't4b')
  eq(wb.mode, 'cold', 'the dropped import floors to cold via trigger-4(b)')
  ok(String(wb.coldReason).includes('membership'), 'coldReason names the membership change, got: ' + wb.coldReason)
  ok(!readGraph(path.join(xt, '.webway')).nodes.some((n: { id: string }) => n.id === 'outside.ts'), 'the orphaned outside.ts leaves no ghost node')
})
check('trigger-4(a): re-referencing an unglobbed newcomer forces cold (node restored)', () => {
  // The cache now reflects the no-outside cold build, so restoring the import makes outside.ts a fresh newcomer.
  fs.writeFileSync(path.join(xt, 'src', 'importer-x.ts'), "import { OUT } from '../outside'\nexport const useOut = (): number => OUT\n")
  const wb = warmVsCold(xt, 't4a')
  eq(wb.mode, 'cold', 'the re-referenced newcomer floors to cold via trigger-4(a)')
  ok(String(wb.coldReason).includes('membership'), 'coldReason names the membership change, got: ' + wb.coldReason)
  const w = readGraph(path.join(xt, '.webway'))
  ok(w.nodes.some((n: { id: string }) => n.id === 'outside.ts'), 'outside.ts node restored')
  ok(w.edges.some((e: { from: string; to: string; kind: string }) =>
    e.from === 'src/importer-x.ts' && e.to === 'outside.ts' && e.kind === 'imports'), 'the imports edge is restored')
})

// (2b-8) Resolution probes close the audit's unglobbed-membership under-invalidation hole. aux/ sits OUTSIDE the
// fixture tsconfig include (src/**, test/**), so an import-only target there is invisible to listSources add-detection
// (never in diff.added) — only a recorded probe catches its (re)appearance. These are the N6/N7 audit repros.
check('probes record unglobbed import-only targets; the common case stays probe-free', () => {
  const t = mkTree('probes', {
    'aux/outside.ts': 'export const OUT = 1\n',
    'src/importer-out.ts': "import { OUT } from '../aux/outside'\nexport const useOut = (): number => OUT\n",
  })
  buildTree(t)
  const cache = JSON.parse(fs.readFileSync(path.join(t, '.webway', 'webway.cache.json'), 'utf8'))
  eq(cache.entries['src/importer-out.ts'].probes, [{ spec: '../aux/outside', resolved: 'aux/outside.ts' }], 'the import-only target is probed to its rel')
  eq(cache.entries['src/consumer.ts'].probes, [], 'a plain in-glob importer records no probes')
  ok(readGraph(path.join(t, '.webway')).nodes.some((n: { id: string }) => n.id === 'aux/outside.ts'), 'the import pulled aux/outside.ts into the graph')
})
check('N6: restoring a deleted import-only file forces cold via the probe (no silent stale reuse)', () => {
  const t = mkTree('n6', {
    'aux/outside.ts': 'export const OUT = 1\n',
    'src/importer-out.ts': "import { OUT } from '../aux/outside'\nexport const useOut = (): number => OUT\n",
  })
  const cold0 = buildTree(t)
  ok(cold0.includes('build       : cold'), 'the initial build is cold, got: ' + cold0)
  const auxPath = path.join(t, 'aux', 'outside.ts')
  const bytes = fs.readFileSync(auxPath)
  // Delete: aux/outside.ts is a manifest key, so diff.deleted fires -> cold.
  fs.rmSync(auxPath)
  buildTree(t)
  const del = readGraph(path.join(t, '.webway'))
  eq(del.meta.build.mode, 'cold', 'the deletion floors to cold')
  ok(String(del.meta.build.coldReason).includes('deleted'), 'coldReason names the deletion, got: ' + del.meta.build.coldReason)
  // Restore byte-identical: NOT a globbed add, importer unchanged -> pre-fix this was a false incremental no-op that
  // reused every fact and silently dropped the node + edges. The recorded probe is the only thing that can catch it.
  fs.writeFileSync(auxPath, bytes)
  buildTree(t)
  const w = readGraph(path.join(t, '.webway'))
  eq(w.meta.build.mode, 'cold', 'the restore floors to cold via the probe')
  ok(String(w.meta.build.coldReason).includes('import resolution changed'), 'coldReason names the resolution change, got: ' + w.meta.build.coldReason)
  ok(w.nodes.some((n: { id: string }) => n.id === 'aux/outside.ts'), 'aux/outside.ts node restored')
  ok(w.edges.some((e: { from: string; to: string; kind: string }) =>
    e.from === 'src/importer-out.ts' && e.to === 'aux/outside.ts' && e.kind === 'imports'), 'the importer edge is restored')
  // The restored warm graph must equal a fresh cold build of the identical tree.
  const coldDir = path.join(WORK, '2b-cold-n6')
  fs.mkdirSync(coldDir, { recursive: true })
  buildTree(t, { out: coldDir })
  const c = readGraph(coldDir)
  delete w.meta.builtAt
  delete c.meta.builtAt
  delete w.meta.build
  delete c.meta.build
  eq(stableStringify(w), stableStringify(c), 'N6: restored warm graph equals a fresh cold build')
})
check('N7: a dangling import that later resolves forces cold via the probe', () => {
  const t = mkTree('n7', {
    'src/ghost-user.ts': "import { G } from '../aux/ghost'\nexport const useG = (): number => 0\n",
  })
  const cold0 = buildTree(t)
  ok(cold0.includes('build       : cold'), 'the initial build is cold, got: ' + cold0)
  const cache = JSON.parse(fs.readFileSync(path.join(t, '.webway', 'webway.cache.json'), 'utf8'))
  eq(cache.entries['src/ghost-user.ts'].probes, [{ spec: '../aux/ghost', resolved: null }], 'the dangling specifier is probed as null')
  // Create the target in an unglobbed location: not a globbed add -> only the probe can catch the new resolution.
  fs.mkdirSync(path.join(t, 'aux'), { recursive: true })
  fs.writeFileSync(path.join(t, 'aux', 'ghost.ts'), 'export const G = 1\n')
  buildTree(t)
  const w = readGraph(path.join(t, '.webway'))
  eq(w.meta.build.mode, 'cold', 'the now-resolving import floors to cold')
  ok(String(w.meta.build.coldReason).includes('import resolution changed'), 'coldReason names the resolution change, got: ' + w.meta.build.coldReason)
  ok(w.nodes.some((n: { id: string }) => n.id === 'aux/ghost.ts'), 'aux/ghost.ts node created')
  const coldDir = path.join(WORK, '2b-cold-n7')
  fs.mkdirSync(coldDir, { recursive: true })
  buildTree(t, { out: coldDir })
  const c = readGraph(coldDir)
  delete w.meta.builtAt
  delete c.meta.builtAt
  delete w.meta.build
  delete c.meta.build
  eq(stableStringify(w), stableStringify(c), 'N7: warm graph equals a fresh cold build')
})
check('a live probe does not false-cold the no-op rebuild', () => {
  const t = mkTree('probe-noop', {
    'aux/outside.ts': 'export const OUT = 1\n',
    'src/importer-out.ts': "import { OUT } from '../aux/outside'\nexport const useOut = (): number => OUT\n",
  })
  buildTree(t) // cold, seeds the cache with the import-only probe
  const out = buildTree(t) // no change -> the probe re-resolves to the SAME value -> incremental, nothing re-derived
  const g = readGraph(path.join(t, '.webway'))
  eq(g.meta.build.mode, 'incremental', 'a stable probe keeps the no-op rebuild incremental')
  eq(g.meta.build.rederived, 0, 'nothing re-derived')
  ok(out.includes('0 re-derived'), 'the summary row confirms the probe-free no-op, got: ' + out)
})

fs.rmSync(WORK, { recursive: true, force: true })
process.stdout.write('\n' + (fail === 0 ? 'PASS' : 'FAIL') + ' — ' + pass + ' passed, ' + fail + ' failed\n')
process.exit(fail === 0 ? 0 : 1)
