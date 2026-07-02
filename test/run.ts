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

fs.rmSync(WORK, { recursive: true, force: true })
process.stdout.write('\n' + (fail === 0 ? 'PASS' : 'FAIL') + ' — ' + pass + ' passed, ' + fail + ' failed\n')
process.exit(fail === 0 ? 0 : 1)
