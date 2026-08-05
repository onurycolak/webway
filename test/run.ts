// webway regression suite. Builds the graph over a tiny FROZEN fixture repo (deterministic, unlike the
// moving target codebase) and asserts the load-bearing invariants: exact vs inferred edges, the
// symbol/file/none tested tiers, cycle detection, the untested split, code fan-in, and the freshness gate's
// fresh / LAGS / continuity-break behaviour. node:assert only — no test framework.
//
// Run:  pnpm exec tsx ../webway/test/run.ts     (exit 0 = all pass, 1 = a failure)
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { checkFreshness } from '../src/freshness'
import { isIgnoredSource, buildManifest } from '../src/manifest'
import { daemonSockPath, daemonPidPath } from '../src/paths'
import { writeViewerHtml, stripModuleExports } from '../src/inline-viewer'
import { computeCycles } from '../src/scc'
import * as core from '../src/graph-core.mjs'
import { buildProjectViewModel } from '../src/project-view.mjs'
import { propagate } from '../src/build/plan'
import type { FileFacts } from '../src/build/extract'
import type { GEdge } from '../src/schema'
import { runQuery } from '../src/query/verbs'
import { GraphSession } from '../src/query/session'
import { computeContinuityKey } from '../src/continuity'
import { buildFlowAtlas, computeFlowContinuityKey, FLOW_TRIGGER_KINDS, graphArtifactFingerprint, loadFlowAtlas, validateFlowAtlas, writeFlowAtlas } from '../src/flow'
import type { Graph } from '../src/schema'
import { compileContextPacket } from '../src/context-packet'

const TOOL_DIR = path.resolve(__dirname, '..')
const FIXTURE_SRC = path.join(__dirname, 'fixture')
const tsxBin = path.join(TOOL_DIR, 'node_modules', '.bin', 'tsx') // webway's own tsx (self-contained test)
// Per-process WORK dir: two concurrent suite runs (CI matrix, a human + an agent) must never share trees —
// a fixed path made them rmSync each other mid-run (observed as phantom incremental/daemon failures).
// The base is deliberately SHORT: daemon sockets live at <tree>/.webway/daemon.sock and macOS caps a unix
// socket path (sun_path) at 104 bytes — a longer base broke every daemon test at bind time.
const WORK = path.join(os.tmpdir(), 'ww-' + process.pid)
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
const initialFlow = JSON.parse(fs.readFileSync(path.join(OUT, 'flow.json'), 'utf8'))
const ix = core.indexGraph(graph)
const projectView = buildProjectViewModel(graph, initialFlow)
const byId = new Map(graph.nodes.map((n: { id: string }) => [n.id, n]))
const edgeSet = new Set(graph.edges.map((e: { from: string; to: string; kind: string; confidence: string }) => e.from + '>' + e.to + '|' + e.kind + '|' + e.confidence))
const node = (id: string): { kind: string; testedHow: string; tested: boolean; isTest: boolean } => {
  const n = byId.get(id)
  if (!n) throw new Error('missing node: ' + id)
  return n as { kind: string; testedHow: string; tested: boolean; isTest: boolean }
}
const hasEdge = (from: string, to: string, kind: string, conf: string): boolean => edgeSet.has(from + '>' + to + '|' + kind + '|' + conf)

const packetFreshness = {
  continuityOk: true,
  mustRebuild: false,
  fresh: true,
  changed: [] as string[],
  added: [] as string[],
  deleted: [] as string[],
  total: 0,
  continuity: 'verified' as const,
}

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

process.stdout.write('\nFlow Atlas v1 (semantic facts stay separate and honest):\n')
check('human project model preserves structural areas and bounds only the initial area inventory', () => {
  ok(projectView.summary.areas > 0, 'at least one structural area')
  ok(projectView.primaryAreaIds.length <= 16, 'first-paint area inventory has a hard upper bound')
  eq(new Set(projectView.primaryAreaIds).size, projectView.primaryAreaIds.length, 'initial area ids are unique')
  eq(projectView.summary.primaryAreas, projectView.primaryAreaIds.length, 'initial area count agrees')
  eq(projectView.summary.hiddenAreas, projectView.summary.areas - projectView.primaryAreaIds.length, 'remaining areas stay explicit')
  ok(projectView.summary.areaRelationships <= projectView.summary.imports, 'area relationships aggregate file imports')
  ok(projectView.areas.every((area) => area.files.length === area.fileCount), 'area file totals agree')
})
check('human project model keeps areas beyond first paint instead of changing topology', () => {
  const nodes = Array.from({ length: 18 }, (_, i) => {
    const file = 'area-' + String(i).padStart(2, '0') + '/index.ts'
    return { id: file, kind: 'file', name: 'index.ts', file, dir: file.slice(0, file.indexOf('/')), module: '', line: 1, exported: true, isTest: false, tested: false, testedHow: 'none' }
  })
  const model = buildProjectViewModel({ meta: {}, nodes, edges: [], adjacency: {} } as unknown as Graph, null)
  eq(model.summary.areas, 18, 'every source area remains represented')
  eq(model.primaryAreaIds.length, 16, 'only initial navigation is bounded')
  eq(model.summary.hiddenAreas, 2, 'remaining areas are disclosed')
  ok(!model.areas.some((area) => area.name === 'other paths'), 'no synthetic roll-up area rewrites topology')
})
check('human project model deduplicates imports and preserves direct-dependent provenance', () => {
  const file = (id: string) => ({ id, kind: 'file', name: path.basename(id), file: id, dir: path.dirname(id), module: '', line: 1, exported: true, isTest: false, tested: false, testedHow: 'none' })
  const model = buildProjectViewModel({
    meta: {}, nodes: [file('app/a.ts'), file('lib/b.ts')], adjacency: {},
    edges: [
      { from: 'app/a.ts', to: 'lib/b.ts', kind: 'imports', confidence: 'inferred' },
      { from: 'app/a.ts', to: 'lib/b.ts', kind: 'imports', confidence: 'inferred' },
      { from: 'app/a.ts', to: 'lib/b.ts', kind: 'imports', confidence: 'exact' },
    ],
  } as unknown as Graph, null)
  eq(model.summary.imports, 1, 'duplicate imports collapse to one file pair')
  eq(model.relationships[0]?.count, 1, 'area relationship count is not inflated')
  const target = model.areas.flatMap((area) => area.files).find((row) => row.file === 'lib/b.ts')
  eq(target?.directDependents, 1, 'one direct dependent source file')
  eq(target?.possibleDependents, 0, 'exact evidence supersedes inferred evidence for the same pair')
})
check('human project model preserves runtime unknowns instead of promoting imports', () => {
  eq(projectView.entries, [], 'fixture has no known entry')
  eq(projectView.flows, [], 'structural imports did not become runtime flows')
  eq(projectView.knowledge.effects, 'unavailable', 'unknown effects stay unavailable')
  eq(projectView.knowledge.flows, 'unavailable', 'unknown end-to-end flows stay unavailable')
})
check('build emits a valid separate flow.json with unavailable coverage, not fabricated entries', () => {
  eq(validateFlowAtlas(initialFlow, graph as Graph), [], 'generated overlay validation')
  eq(initialFlow.schemaVersion, 1, 'flow schema')
  eq(initialFlow.flowContinuityKey, computeFlowContinuityKey(TOOL_DIR), 'overlay records the current Flow Atlas rules')
  eq(initialFlow.flowContinuityKey.length, 64, 'flow continuity is a sha256')
  eq(initialFlow.triggers, [], 'fixture package has no bin declarations')
  eq(initialFlow.coverage.triggerKinds.cli_command.status, 'partial', 'package bin was scanned without claiming all CLI registrations')
  eq(initialFlow.coverage.triggerKinds.cli_command.count, 0, 'no package bin declarations')
  eq(initialFlow.coverage.triggerKinds.http_route.status, 'unavailable', 'HTTP routes were not scanned')
  eq(initialFlow.coverage.effects.status, 'unavailable', 'effects unavailable is explicit')
  eq(initialFlow.flows, [], 'imports must not be relabeled as application flows')
})

const FLOW_TREE = path.join(WORK, 'flow-atlas')
fs.cpSync(FIXTURE_SRC, FLOW_TREE, { recursive: true })
const flowGraph = JSON.parse(JSON.stringify(graph)) as Graph
flowGraph.meta.root = FLOW_TREE
const flowPackagePath = path.join(FLOW_TREE, 'package.json')
const flowPackage = JSON.parse(fs.readFileSync(flowPackagePath, 'utf8')) as Record<string, unknown>
flowPackage.bin = { fixture: 'src/entrypoint.ts' }
fs.writeFileSync(flowPackagePath, JSON.stringify(flowPackage))
const flowAtlas = buildFlowAtlas(FLOW_TREE, flowGraph)
const resolvedProjectView = buildProjectViewModel(flowGraph, flowAtlas)

check('package bin adapter emits one exact CLI entry and resolves its structural target', () => {
  eq(flowAtlas.triggers.length, 1, 'one CLI trigger')
  eq(flowAtlas.triggers[0]?.kind, 'cli_command', 'trigger kind')
  eq(flowAtlas.triggers[0]?.name, 'fixture', 'command name')
  eq(flowAtlas.triggers[0]?.entryNodeId, 'src/entrypoint.ts', 'resolved graph node')
  eq(flowAtlas.facts[0]?.evidence.class, 'exact', 'package declaration evidence')
  eq(flowAtlas.triggers[0]?.gapIds, [], 'resolved declaration has no target gap')
  eq(flowAtlas.coverage.flows.status, 'unavailable', 'one entry is not falsely called an end-to-end flow')
})
check('human project model stops or connects entry boundaries according to structural evidence', () => {
  eq(resolvedProjectView.entries.length, 1, 'one entry shown')
  eq(resolvedProjectView.entries[0]?.entryNodeId, 'src/entrypoint.ts', 'resolved entry connects to structural evidence')
  eq(resolvedProjectView.entries[0]?.evidence, ['exact'], 'entry evidence remains exact')
  eq(resolvedProjectView.flows, [], 'resolved entry alone is not called a complete runtime flow')
})

const NEXT_TREE = path.join(WORK, 'next-atlas')
const NEXT_OUT = path.join(WORK, 'next-out')
fs.cpSync(FIXTURE_SRC, NEXT_TREE, { recursive: true })
fs.mkdirSync(path.join(NEXT_TREE, 'app', '(dashboard)', 'reports', '[id]'), { recursive: true })
fs.mkdirSync(path.join(NEXT_TREE, 'app', 'api', 'health'), { recursive: true })
fs.mkdirSync(path.join(NEXT_TREE, 'src', 'app', 'shadow'), { recursive: true })
const nextPackagePath = path.join(NEXT_TREE, 'package.json')
const nextPackage = JSON.parse(fs.readFileSync(nextPackagePath, 'utf8')) as Record<string, unknown>
nextPackage.dependencies = { next: '^16.0.0' }
fs.writeFileSync(nextPackagePath, JSON.stringify(nextPackage))
const nextTsconfigPath = path.join(NEXT_TREE, 'tsconfig.json')
const nextTsconfig = JSON.parse(fs.readFileSync(nextTsconfigPath, 'utf8')) as Record<string, unknown>
nextTsconfig.include = ['src/**/*.ts', 'test/**/*.ts', 'app/**/*.ts', 'instrumentation.ts']
fs.writeFileSync(nextTsconfigPath, JSON.stringify(nextTsconfig))
fs.writeFileSync(path.join(NEXT_TREE, 'app', '(dashboard)', 'reports', '[id]', 'page.ts'), 'export default function ReportPage() { return null }\n')
fs.writeFileSync(path.join(NEXT_TREE, 'app', 'api', 'health', 'route.ts'), 'export function GET() { return null }\nexport const POST = () => null\n')
fs.writeFileSync(path.join(NEXT_TREE, 'src', 'app', 'shadow', 'page.ts'), 'export default function ShadowPage() { return null }\n')
fs.writeFileSync(path.join(NEXT_TREE, 'instrumentation.ts'), 'export function register() {}\n')
fs.writeFileSync(path.join(NEXT_TREE, 'webway.flows.json'), JSON.stringify({
  schemaVersion: 1,
  triggers: [{ id: 'reviewed-health', kind: 'http_route', name: 'Reviewed health route', target: 'GET /api/health', entryNodeId: 'app/api/health/route.ts#GET' }],
  effects: [],
  flows: [],
}))
fs.mkdirSync(NEXT_OUT, { recursive: true })
execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build.ts'), NEXT_TREE], { env: { ...process.env, WEBWAY_OUT: NEXT_OUT }, stdio: 'pipe' })
const nextGraph = JSON.parse(fs.readFileSync(path.join(NEXT_OUT, 'webway.json'), 'utf8')) as Graph
const nextAtlas = JSON.parse(fs.readFileSync(path.join(NEXT_OUT, 'flow.json'), 'utf8'))

check('Next.js adapter emits route groups, method handlers and instrumentation as inferred entries', () => {
  eq(validateFlowAtlas(nextAtlas, nextGraph), [], 'Next.js overlay validation')
  eq(nextAtlas.triggers.filter((trigger: { kind: string }) => trigger.kind === 'ui_route').map((trigger: { name: string }) => trigger.name), ['/reports/[id]'], 'route group removed and dynamic segment preserved')
  ok(!nextAtlas.inputs.some((input: { file: string }) => input.file === 'src/app/shadow/page.ts'), 'root app/ takes precedence over src/app/')
  eq(nextAtlas.triggers.filter((trigger: { kind: string }) => trigger.kind === 'http_route').map((trigger: { name: string }) => trigger.name).sort(), ['GET /api/health', 'POST /api/health', 'Reviewed health route'], 'framework and reviewed HTTP declarations merge without overwriting each other')
  eq(nextAtlas.triggers.filter((trigger: { kind: string }) => trigger.kind === 'app_boot').map((trigger: { entryNodeId: string }) => trigger.entryNodeId), ['instrumentation.ts#register'], 'instrumentation register resolved')
  const nextFacts = nextAtlas.facts.filter((fact: { evidence: { extractor: string } }) => fact.evidence.extractor === 'next-app-router@1')
  ok(nextFacts.every((fact: { evidence: { class: string } }) => fact.evidence.class === 'inferred'), 'framework conventions stay inferred and named')
  ok(nextAtlas.facts.some((fact: { evidence: { class: string; extractor: string } }) => fact.evidence.class === 'declared' && fact.evidence.extractor === 'webway-declarations@1'), 'reviewed overlap stays declared instead of being relabeled inferred')
  eq(nextAtlas.coverage.triggerKinds.ui_route.status, 'partial', 'UI route scope is partial')
  eq(nextAtlas.coverage.triggerKinds.http_route.count, 3, 'merged HTTP coverage count follows the combined catalog')
  ok(nextAtlas.coverage.triggerKinds.http_route.reason.includes('App/pages') && nextAtlas.coverage.triggerKinds.http_route.reason.includes('webway.flows.json'), 'merged coverage preserves both adapter boundaries')
  eq(nextAtlas.coverage.effects.status, 'partial', 'a present declaration file scans effects without claiming completeness')
  eq(nextAtlas.coverage.effects.count, 0, 'entry declarations do not invent effects')
  eq(nextAtlas.flows, [], 'entry extraction does not invent end-to-end flows')
})
check('Next.js semantic inputs are unique and canonically sorted', () => {
  const files = nextAtlas.inputs.map((input: { file: string }) => input.file)
  eq(files, [...files].sort(), 'semantic inputs sorted')
  eq(new Set(files).size, files.length, 'semantic inputs unique')
  for (const expected of ['app/(dashboard)/reports/[id]/page.ts', 'app/api/health/route.ts', 'instrumentation.ts', 'package.json', 'webway.flows.json']) ok(files.includes(expected), 'input includes ' + expected)
})

const DECLARED_TREE = path.join(WORK, 'declared-flow-atlas')
const DECLARED_OUT = path.join(DECLARED_TREE, '.webway')
fs.cpSync(FIXTURE_SRC, DECLARED_TREE, { recursive: true })
const declaredGraph = JSON.parse(JSON.stringify(graph)) as Graph
declaredGraph.meta.root = DECLARED_TREE
const declaredPath = path.join(DECLARED_TREE, 'webway.flows.json')
const declaredDocument = {
  schemaVersion: 1,
  // Reverse order proves the compiler, not authoring order, owns canonical output.
  triggers: [...FLOW_TRIGGER_KINDS].reverse().map((kind, index) => ({
    id: 'entry-' + kind,
    kind,
    name: kind + ' entry',
    target: kind + ':example',
    entryNodeId: kind === 'schedule' ? 'src/entrypoint.ts' : index % 2 ? 'src/consumer.ts#useCore' : 'src/core.ts#coreFn',
  })),
  effects: [{ id: 'database-write', kind: 'database_write', name: 'Persist result', target: 'database:results', nodeId: 'src/core.ts#coreFn' }],
  flows: [{
    id: 'scheduled-result',
    name: 'Scheduled result write',
    triggerId: 'entry-schedule',
    terminalEffectIds: ['database-write'],
    steps: [
      { nodeId: 'src/entrypoint.ts', role: 'schedule boundary' },
      { nodeId: 'src/core.ts#coreFn', role: 'persist result' },
    ],
  }],
}
fs.writeFileSync(declaredPath, JSON.stringify(declaredDocument))
const declaredAtlas = buildFlowAtlas(DECLARED_TREE, declaredGraph)

check('reviewed declarations cover every trigger kind and emit only declared semantic evidence', () => {
  eq(validateFlowAtlas(declaredAtlas, declaredGraph), [], 'reviewed declaration atlas validates')
  eq(declaredAtlas.triggers.length, FLOW_TRIGGER_KINDS.length, 'one reviewed declaration for every trigger kind')
  for (const kind of FLOW_TRIGGER_KINDS) {
    eq(declaredAtlas.triggers.filter((trigger) => trigger.kind === kind).length, 1, kind + ' declaration emitted')
    eq(declaredAtlas.coverage.triggerKinds[kind].status, 'partial', kind + ' coverage stays explicitly partial')
    eq(declaredAtlas.coverage.triggerKinds[kind].count, 1, kind + ' merged count is exact')
  }
  ok(declaredAtlas.triggers.some((trigger) => trigger.kind === 'webhook'), 'general declaration surface includes webhooks')
  ok(declaredAtlas.triggers.some((trigger) => trigger.kind === 'ci_job'), 'general declaration surface includes CI jobs')
  ok(declaredAtlas.facts.every((fact) => fact.evidence.class === 'declared' && fact.evidence.extractor === 'webway-declarations@1'), 'declarations never masquerade as exact or observed evidence')
  eq(declaredAtlas.extractors.some((extractor) => extractor.name === 'webway-declarations'), true, 'adapter identity is recorded')
  eq(declaredAtlas.inputs.find((input) => input.file === 'webway.flows.json')?.state, 'present', 'reviewed sidecar is a freshness input')
  eq(declaredAtlas.triggers.map((trigger) => trigger.id), [...declaredAtlas.triggers.map((trigger) => trigger.id)].sort(), 'triggers are canonical by id')
})

check('human project model consumes a populated atlas: entries, one complete flow, partial knowledge', () => {
  const populated = buildProjectViewModel(declaredGraph, declaredAtlas)
  eq(populated.entries.length, FLOW_TRIGGER_KINDS.length, 'one human entry per reviewed declaration')
  ok(populated.entries.every((entry: { evidence: string[] }) => entry.evidence.includes('declared')), 'entries carry the declared evidence class')
  eq(populated.flows.length, 1, 'the complete authored flow reaches the human model')
  eq(populated.knowledge.scannedKinds, [], 'declarations never claim fully-scanned coverage')
  eq(populated.knowledge.partialKinds.length, FLOW_TRIGGER_KINDS.length, 'every declared kind reports partial, not scanned')
  eq(populated.knowledge.unavailableKinds, [], 'no kind is misreported unavailable when the adapter ran')
  eq(populated.knowledge.flows, 'partial', 'flow knowledge stays partial')
  ok(!!populated.selectedArea, 'an entry-bearing area is preselected')
  const selected = populated.areas.find((area: { id: string }) => area.id === populated.selectedArea)
  ok(!!selected && selected.entryCount > 0, 'the preselected area actually carries entries')
})

check('reviewed complete flows preserve only the explicitly ordered entry-to-effect path', () => {
  eq(declaredAtlas.effects.length, 1, 'one observable effect')
  eq(declaredAtlas.coverage.effects.status, 'partial', 'effect declarations do not claim the entire application')
  eq(declaredAtlas.flows.length, 1, 'one complete declared flow')
  eq(declaredAtlas.coverage.flows.status, 'partial', 'flow declarations do not claim the entire application')
  const flow = declaredAtlas.flows[0]!
  eq(flow.steps.map((step) => step.nodeId), ['src/entrypoint.ts', 'src/core.ts#coreFn'], 'only authored steps are emitted; graph dependencies add nothing')
  eq(flow.steps.map((step) => step.evidence), ['declared', 'declared'], 'each ordered step retains declaration evidence')
  eq(flow.steps[0]?.nodeId, declaredAtlas.triggers.find((trigger) => trigger.id === flow.triggerId)?.entryNodeId, 'flow starts at its trigger binding')
  eq(flow.steps.at(-1)?.nodeId, declaredAtlas.effects.find((effect) => flow.terminalEffectIds.includes(effect.id))?.nodeId, 'flow ends at its terminal effect binding')
})

check('unresolved reviewed endpoints stay visible as gaps and cannot become complete flows', () => {
  const invalidDocument = {
    schemaVersion: 1,
    triggers: [{ id: 'missing-trigger', kind: 'schedule', name: 'Missing schedule', target: 'cron:* * * * *', entryNodeId: 'src/missing.ts#run' }],
    effects: [{ id: 'missing-effect', kind: 'external_call', name: 'Missing sink', target: 'service:missing', nodeId: 'src/missing.ts#send' }],
    flows: [{ id: 'missing-flow', name: 'Missing flow', triggerId: 'missing-trigger', terminalEffectIds: ['missing-effect'], steps: [{ nodeId: 'src/missing.ts#run', role: 'run' }, { nodeId: 'src/missing.ts#send', role: 'send' }] }],
  }
  fs.writeFileSync(declaredPath, JSON.stringify(invalidDocument))
  const invalidAtlas = buildFlowAtlas(DECLARED_TREE, declaredGraph)
  eq(validateFlowAtlas(invalidAtlas, declaredGraph), [], 'withheld flow plus explicit gaps remains a valid atlas')
  eq(invalidAtlas.triggers[0]?.entryNodeId, undefined, 'missing trigger node is not fabricated')
  eq(invalidAtlas.effects[0]?.nodeId, undefined, 'missing effect node is not fabricated')
  eq(invalidAtlas.flows, [], 'flow with unresolved endpoints is withheld')
  ok(invalidAtlas.gaps.some((gap) => gap.kind === 'unresolved_structural_target' && gap.subjectId?.startsWith('trigger:')), 'trigger target gap is explicit')
  ok(invalidAtlas.gaps.some((gap) => gap.kind === 'unresolved_structural_target' && gap.subjectId?.startsWith('effect:')), 'effect target gap is explicit')
  ok(invalidAtlas.gaps.some((gap) => gap.kind === 'malformed_declaration' && gap.explanation.includes('withheld')), 'withheld flow explains why')
  eq(invalidAtlas.coverage.flows.omitted, 1, 'withheld flow is counted')
  fs.writeFileSync(declaredPath, JSON.stringify(declaredDocument))
})

check('reviewed declaration freshness tracks both content drift and absent-to-present changes', () => {
  fs.mkdirSync(DECLARED_OUT, { recursive: true })
  writeFlowAtlas(DECLARED_TREE, declaredGraph, DECLARED_OUT)
  eq(loadFlowAtlas(DECLARED_TREE, declaredGraph).status, 'available', 'current reviewed declarations are available')
  fs.writeFileSync(declaredPath, JSON.stringify({ ...declaredDocument, flows: [] }))
  eq(loadFlowAtlas(DECLARED_TREE, declaredGraph).status, 'stale', 'reviewed declaration content drift is stale')
  fs.writeFileSync(declaredPath, JSON.stringify(declaredDocument))

  const absentTree = path.join(WORK, 'declared-flow-absent')
  const absentOut = path.join(absentTree, '.webway')
  fs.cpSync(FIXTURE_SRC, absentTree, { recursive: true })
  fs.mkdirSync(absentOut, { recursive: true })
  const absentGraph = JSON.parse(JSON.stringify(graph)) as Graph
  absentGraph.meta.root = absentTree
  writeFlowAtlas(absentTree, absentGraph, absentOut)
  fs.writeFileSync(path.join(absentTree, 'webway.flows.json'), JSON.stringify({ schemaVersion: 1, triggers: [], effects: [], flows: [] }))
  eq(loadFlowAtlas(absentTree, absentGraph).status, 'stale', 'the first reviewed declaration file invalidates an absent-input overlay')
})

check('a malformed declaration document yields a named gap and partial-zero coverage, never facts', () => {
  try {
    for (const [label, body] of [
      ['unparseable JSON', '{nope'],
      ['wrong schemaVersion', JSON.stringify({ ...declaredDocument, schemaVersion: 2 })],
      ['wrong shape', JSON.stringify({ schemaVersion: 1, triggers: 'nope', effects: [], flows: [] })],
    ] as const) {
      fs.writeFileSync(declaredPath, body)
      const atlas = buildFlowAtlas(DECLARED_TREE, declaredGraph)
      eq(validateFlowAtlas(atlas, declaredGraph), [], label + ': the emitted atlas itself still validates')
      ok(atlas.gaps.some((gap) => gap.id === 'gap:declared-document' && gap.kind === 'malformed_declaration'), label + ': document-level gap emitted')
      eq(atlas.facts.filter((fact) => fact.evidence.extractor === 'webway-declarations@1').length, 0, label + ': no declared fact is invented')
      eq(atlas.flows, [], label + ': no flow is invented')
      eq(atlas.coverage.flows.status, 'partial', label + ': coverage stays partial with a reason')
      ok((atlas.coverage.flows.reason || '').includes('malformed') || (atlas.coverage.flows.reason || '').includes('invalid'), label + ': coverage reason names the malformation')
    }
  } finally {
    fs.writeFileSync(declaredPath, JSON.stringify(declaredDocument))
  }
})

check('a flow step that does not resolve to a code node withholds the flow at both layers', () => {
  try {
    const broken = JSON.parse(JSON.stringify(declaredDocument)) as typeof declaredDocument
    broken.flows[0]!.steps[1] = { nodeId: 'src/missing.ts#nope', role: 'persist result' }
    fs.writeFileSync(declaredPath, JSON.stringify(broken))
    const atlas = buildFlowAtlas(DECLARED_TREE, declaredGraph)
    eq(atlas.flows, [], 'builder withholds the flow with an unresolvable step')
    eq(atlas.coverage.flows.omitted, 1, 'withheld flow is counted')
    ok(atlas.gaps.some((gap) => gap.kind === 'malformed_declaration' && gap.explanation.includes('src/missing.ts#nope')), 'gap names the unresolvable step node')

    const corrupted = JSON.parse(JSON.stringify(declaredAtlas))
    corrupted.flows[0].steps[1].nodeId = 'src/missing.ts#nope'
    ok(validateFlowAtlas(corrupted, declaredGraph).length > 0, 'validator rejects a persisted flow step that does not resolve in webway.json')
  } finally {
    fs.writeFileSync(declaredPath, JSON.stringify(declaredDocument))
  }
})

const buildNextFixture = (name: string, sources: Record<string, string>) => {
  const tree = path.join(WORK, name)
  const out = path.join(WORK, name + '-out')
  fs.cpSync(FIXTURE_SRC, tree, { recursive: true })
  const pkgPath = path.join(tree, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
  pkg.dependencies = { next: '^16.0.0' }
  fs.writeFileSync(pkgPath, JSON.stringify(pkg))
  const tsconfigPath = path.join(tree, 'tsconfig.json')
  const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf8')) as Record<string, unknown>
  tsconfig.include = ['src/**/*.ts', 'test/**/*.ts', 'app/**/*.ts', 'pages/**/*.ts', '*.ts']
  fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig))
  for (const [file, content] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true })
    fs.writeFileSync(path.join(tree, file), content)
  }
  fs.mkdirSync(out, { recursive: true })
  execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build.ts'), tree], { env: { ...process.env, WEBWAY_OUT: out }, stdio: 'pipe' })
  const fixtureGraph = JSON.parse(fs.readFileSync(path.join(out, 'webway.json'), 'utf8')) as Graph
  const atlas = JSON.parse(fs.readFileSync(path.join(out, 'flow.json'), 'utf8')) as ReturnType<typeof buildFlowAtlas>
  return { tree, graph: fixtureGraph, atlas }
}

const customNext = buildNextFixture('next-custom-config', {
  'next.config.ts': "const pageExtensions = ['page.ts']\nexport default { pageExtensions, basePath: '/console' }\n",
  'app/reports/page.page.ts': 'export default function Reports() { return null }\n',
  'app/reports/page.ts': 'export default function PlainReports() { return null }\n',
  'app/api/health/route.page.ts': 'export function GET() { return null }\n',
  'app/api/health/route.ts': 'export function POST() { return null }\n',
  'app/type-only/page.page.ts': 'interface TypeOnlyPage {}\nexport { type TypeOnlyPage as default }\n',
  'pages/about.page.ts': 'export default function About() { return null }\n',
  'pages/about.ts': 'export default function PlainAbout() { return null }\n',
  'pages/404.page.ts': 'export default function NotFound() { return null }\n',
  'pages/500.page.ts': 'export default function ServerError() { return null }\n',
  'instrumentation.page.ts': 'export function register() {}\n',
  'instrumentation.ts': 'export function register() {}\n',
})

check('Next.js static pageExtensions and basePath govern every supported convention entry', () => {
  eq(validateFlowAtlas(customNext.atlas, customNext.graph), [], 'custom-config atlas validates')
  eq(customNext.atlas.triggers.filter((trigger) => trigger.kind === 'ui_route').map((trigger) => trigger.name).sort(), ['/console/about', '/console/reports'], 'only suffixed App/Pages UI routes receive the base path')
  eq(customNext.atlas.triggers.filter((trigger) => trigger.kind === 'http_route').map((trigger) => trigger.name), ['GET /console/api/health'], 'only the suffixed App route handler is emitted')
  eq(customNext.atlas.triggers.filter((trigger) => trigger.kind === 'app_boot').map((trigger) => trigger.entryNodeId), ['instrumentation.page.ts#register'], 'only the suffixed instrumentation hook is emitted')
  const targets = new Set(customNext.atlas.triggers.map((trigger) => trigger.target))
  for (const plain of ['app/reports/page.ts', 'app/api/health/route.ts#POST', 'pages/about.ts', 'instrumentation.ts#register']) ok(!targets.has(plain), 'plain convention counterpart is absent: ' + plain)
})
check('Next.js reserved Pages errors and type-only defaults do not become UI routes', () => {
  const uiTargets = customNext.atlas.triggers.filter((trigger) => trigger.kind === 'ui_route').map((trigger) => trigger.target)
  ok(!uiTargets.some((target) => target.includes('404.page.ts') || target.includes('500.page.ts')), '404/500 fallbacks are not fabricated as ordinary routes')
  ok(!uiTargets.includes('app/type-only/page.page.ts'), 'type-only default is not a runtime page')
  ok(customNext.atlas.gaps.some((gap) => gap.source.file === 'app/type-only/page.page.ts' && gap.explanation.includes('no runtime default export')), 'type-only default leaves an explicit gap')
  eq(customNext.atlas.coverage.triggerKinds.ui_route.omitted, 1, 'the rejected type-only page is counted as omitted')
})

const dynamicNext = buildNextFixture('next-dynamic-config', {
  'next.config.ts': 'const runtime = {} as Record<string, unknown>\nexport default { ...runtime }\n',
  'app/page.ts': 'export default function Home() { return null }\n',
  'app/api/ping/route.ts': 'export function GET() { return null }\n',
  'instrumentation.ts': 'export function register() {}\n',
})

check('Next.js dynamic config withholds convention facts and reports each omitted category', () => {
  eq(validateFlowAtlas(dynamicNext.atlas, dynamicNext.graph), [], 'dynamic-config atlas validates')
  eq(dynamicNext.atlas.triggers, [], 'unknown convention settings emit no UI, HTTP, or boot trigger')
  eq(dynamicNext.atlas.facts, [], 'unknown convention settings emit no semantic fact')
  ok(dynamicNext.atlas.gaps.some((gap) => gap.source.file === 'next.config.ts' && gap.explanation.includes('dynamic')), 'dynamic config leaves an explicit evidence gap')
  for (const kind of ['app_boot', 'http_route', 'ui_route'] as const) {
    eq(dynamicNext.atlas.coverage.triggerKinds[kind].status, 'partial', kind + ' coverage remains partial')
    eq(dynamicNext.atlas.coverage.triggerKinds[kind].count, 0, kind + ' emits no entry')
    eq(dynamicNext.atlas.coverage.triggerKinds[kind].omitted, 1, kind + ' records the withheld convention')
  }
})

check('Flow Atlas output is deterministic and its graph fingerprint normalizes manifest stamp hints', () => {
  eq(stableStringify(buildFlowAtlas(FLOW_TREE, flowGraph)), stableStringify(buildFlowAtlas(FLOW_TREE, flowGraph)), 'same inputs produce identical overlay bytes')
  const portable = JSON.parse(JSON.stringify(flowGraph)) as Graph
  const manifest = portable.meta.manifest as Record<string, string | { sha: string }>
  portable.meta.manifest = Object.fromEntries(Object.entries(manifest).map(([file, stamp]) => [file, typeof stamp === 'string' ? stamp : stamp.sha]))
  eq(graphArtifactFingerprint(portable), graphArtifactFingerprint(flowGraph), 'portable and stat-optimized forms represent the same content')
})
check('Flow Atlas rules have a deterministic fold independent from structural continuity', () => {
  const toolA = path.join(WORK, 'flow-rules-a')
  const toolB = path.join(WORK, 'flow-rules-b')
  const populate = (tool: string, order: string[]): void => {
    fs.mkdirSync(path.join(tool, 'src', 'flow', 'nested'), { recursive: true })
    fs.writeFileSync(path.join(tool, 'src', 'flow.ts'), 'export const main = 1\n')
    for (const file of order) fs.writeFileSync(path.join(tool, 'src', 'flow', 'nested', file), 'export const ' + file[0] + ' = 1\n')
  }
  populate(toolA, ['z.ts', 'a.ts'])
  populate(toolB, ['a.ts', 'z.ts'])
  eq(computeFlowContinuityKey(toolA), computeFlowContinuityKey(toolB), 'directory creation order cannot change the sorted rule fold')

  const structuralBefore = computeContinuityKey(FLOW_TREE, toolA)
  const flowBefore = computeFlowContinuityKey(toolA)
  fs.writeFileSync(path.join(toolA, 'src', 'flow.ts'), 'export const main = 2\n')
  eq(computeContinuityKey(FLOW_TREE, toolA), structuralBefore, 'Flow Atlas rules stay outside webway.json continuity')
  const afterMain = computeFlowContinuityKey(toolA)
  ok(afterMain !== flowBefore, 'changing src/flow.ts changes the flow key')
  fs.writeFileSync(path.join(toolA, 'src', 'flow', 'nested', 'a.ts'), 'export const a = 2\n')
  ok(computeFlowContinuityKey(toolA) !== afterMain, 'changing a nested rule module changes the flow key')
})

check('Flow Atlas validator rejects a graph-fingerprint mismatch', () => {
  const tampered = JSON.parse(JSON.stringify(flowAtlas))
  tampered.artifactFingerprint = 'not-the-graph'
  ok(validateFlowAtlas(tampered, flowGraph).some((e) => e.includes('artifactFingerprint')), 'fingerprint mismatch must be named')
})
check('Flow Atlas validator rejects unavailable coverage that contradicts emitted entries', () => {
  const contradiction = JSON.parse(JSON.stringify(nextAtlas))
  contradiction.coverage.triggerKinds.ui_route = { status: 'unavailable', reason: 'claimed unavailable despite an emitted route' }
  ok(validateFlowAtlas(contradiction, nextGraph).some((e) => e.includes('unavailable coverage contradicts emitted facts')), 'unavailable cannot mean zero when entries exist')
})
check('Flow Atlas validator reports nested malformed data without throwing', () => {
  const nullTrigger = JSON.parse(JSON.stringify(flowAtlas))
  nullTrigger.triggers = [null]
  ok(validateFlowAtlas(nullTrigger, flowGraph).some((e) => e.includes('non-object')), 'null trigger is a validation error')

  const badGapIds = JSON.parse(JSON.stringify(flowAtlas))
  badGapIds.triggers[0].gapIds = 7
  ok(validateFlowAtlas(badGapIds, flowGraph).some((e) => e.includes('gapIds')), 'non-array gapIds is a validation error')

  const missingCoverage = JSON.parse(JSON.stringify(flowAtlas))
  delete missingCoverage.coverage.triggerKinds.http_route
  ok(validateFlowAtlas(missingCoverage, flowGraph).some((e) => e.includes('http_route')), 'every trigger coverage kind is required')

  const windowsEscape = JSON.parse(JSON.stringify(flowAtlas))
  windowsEscape.inputs[0].file = '..\\outside.json'
  ok(validateFlowAtlas(windowsEscape, flowGraph).some((e) => e.includes('unsafe')), 'Windows traversal syntax is rejected on every platform')
})
check('Flow Atlas validator prevents ownership and evidence downgrades', () => {
  const wrongOwner = JSON.parse(JSON.stringify(flowAtlas))
  wrongOwner.triggers.push({ id: 'trigger:cli:zzz', kind: 'cli_command', name: 'zzz', target: 'src/entrypoint.ts', entryNodeId: 'src/entrypoint.ts', factIds: [wrongOwner.facts[0].id], gapIds: [] })
  wrongOwner.coverage.triggerKinds.cli_command.count = 2
  ok(validateFlowAtlas(wrongOwner, flowGraph).some((e) => e.includes('owned by')), 'a trigger cannot borrow another trigger\'s fact')

  const downgraded = JSON.parse(JSON.stringify(flowAtlas))
  const effectFact = JSON.parse(JSON.stringify(downgraded.facts[0]))
  effectFact.id = 'fact:zz-effect'
  effectFact.subjectId = 'effect:test'
  effectFact.kind = 'response_effect'
  effectFact.relation = 'produces_response'
  downgraded.facts.push(effectFact)
  downgraded.effects = [{ id: 'effect:test', kind: 'response', name: 'response', factIds: [effectFact.id] }]
  downgraded.flows = [{ id: 'flow:test', name: 'test flow', triggerId: downgraded.triggers[0].id, terminalEffectIds: ['effect:test'], factIds: [], steps: [{ nodeId: 'src/entrypoint.ts', role: 'handler', viaFactId: downgraded.facts[0].id, evidence: 'inferred' }], gapIds: [], freshness: 'fresh', coverage: { knownSteps: 0, inferredSteps: 1, gaps: 0 } }]
  downgraded.coverage.effects = { status: 'scanned', count: 1 }
  downgraded.coverage.flows = { status: 'scanned', count: 1 }
  ok(validateFlowAtlas(downgraded, flowGraph).some((e) => e.includes('evidence disagrees')), 'a step cannot downgrade or upgrade its supporting fact')

  const complete = JSON.parse(JSON.stringify(downgraded))
  complete.effects[0].nodeId = 'src/entrypoint.ts'
  complete.flows[0].steps[0].evidence = 'exact'
  complete.flows[0].coverage = { knownSteps: 1, inferredSteps: 0, gaps: 0 }
  eq(validateFlowAtlas(complete, flowGraph), [], 'a coherent complete flow validates')

  const effectBinding = JSON.parse(JSON.stringify(complete))
  effectBinding.effects[0].nodeId = 'src/core.ts'
  ok(validateFlowAtlas(effectBinding, flowGraph).some((e) => e.includes('nodeId is not bound')), 'an effect node must match its owned evidence fact')

  const wrongStart = JSON.parse(JSON.stringify(complete))
  wrongStart.effects[0].nodeId = 'src/core.ts'
  wrongStart.facts.find((fact: { id: string }) => fact.id === wrongStart.effects[0].factIds[0]).objectNodeId = 'src/core.ts'
  const wrongStartFact = JSON.parse(JSON.stringify(wrongStart.facts[0]))
  wrongStartFact.id = 'fact:zz-flow-start'
  wrongStartFact.subjectId = wrongStart.flows[0].id
  wrongStartFact.objectNodeId = 'src/core.ts'
  wrongStart.facts.push(wrongStartFact)
  wrongStart.flows[0].factIds = [wrongStartFact.id]
  wrongStart.flows[0].steps = [{ nodeId: 'src/core.ts', role: 'handler', viaFactId: wrongStartFact.id, evidence: 'exact' }]
  ok(validateFlowAtlas(wrongStart, flowGraph).some((e) => e.includes('does not start at trigger entryNodeId')), 'a complete flow starts at its trigger binding')

  const missingTerminal = JSON.parse(JSON.stringify(complete))
  missingTerminal.effects[0].nodeId = 'src/core.ts'
  missingTerminal.facts.find((fact: { id: string }) => fact.id === missingTerminal.effects[0].factIds[0]).objectNodeId = 'src/core.ts'
  ok(validateFlowAtlas(missingTerminal, flowGraph).some((e) => e.includes('does not represent terminal effect node')), 'every terminal effect node must appear in the flow steps')

  const wrongTerminal = JSON.parse(JSON.stringify(complete))
  const tailFact = JSON.parse(JSON.stringify(wrongTerminal.facts[0]))
  tailFact.id = 'fact:zz-flow-tail'
  tailFact.subjectId = wrongTerminal.flows[0].id
  tailFact.objectNodeId = 'src/core.ts'
  wrongTerminal.facts.push(tailFact)
  wrongTerminal.flows[0].factIds = [tailFact.id]
  wrongTerminal.flows[0].steps.push({ nodeId: 'src/core.ts', role: 'after effect', viaFactId: tailFact.id, evidence: 'exact' })
  wrongTerminal.flows[0].coverage.knownSteps = 2
  ok(validateFlowAtlas(wrongTerminal, flowGraph).some((e) => e.includes('last step does not terminate')), 'a complete flow ends at a terminal effect binding')

  const emptyTrigger = JSON.parse(JSON.stringify(complete))
  emptyTrigger.triggers[0].factIds = []
  ok(validateFlowAtlas(emptyTrigger, flowGraph).some((e) => e.includes('at least one supporting fact')), 'known triggers require evidence')
  const emptyEffect = JSON.parse(JSON.stringify(complete))
  emptyEffect.effects[0].factIds = []
  ok(validateFlowAtlas(emptyEffect, flowGraph).some((e) => e.includes('at least one supporting fact')), 'terminal effects require evidence')
  const repeated = JSON.parse(JSON.stringify(complete))
  repeated.triggers[0].factIds.push(repeated.triggers[0].factIds[0])
  ok(validateFlowAtlas(repeated, flowGraph).some((e) => e.includes('repeats a supporting fact')), 'duplicate support cannot inflate confidence')
  const ghostExtractor = JSON.parse(JSON.stringify(complete))
  ghostExtractor.facts[0].evidence.extractor = 'ghost@9'
  ok(validateFlowAtlas(ghostExtractor, flowGraph).some((e) => e.includes('undeclared extractor')), 'fact provenance must bind to a declared adapter')
  const wrongEntryBinding = JSON.parse(JSON.stringify(flowAtlas))
  wrongEntryBinding.facts[0].objectNodeId = 'src/core.ts'
  ok(validateFlowAtlas(wrongEntryBinding, flowGraph).some((e) => e.includes('entryNodeId is not bound by an owned non-unknown supporting fact')), 'entryNodeId must match its owned evidence fact')
  const unknownBinding = JSON.parse(JSON.stringify(flowAtlas))
  unknownBinding.facts[0].evidence.class = 'unknown'
  const nonBindingFact = JSON.parse(JSON.stringify(unknownBinding.facts[0]))
  nonBindingFact.id = 'fact:zz-nonbinding'
  nonBindingFact.objectArtifact = 'src/core.ts'
  nonBindingFact.objectNodeId = 'src/core.ts'
  nonBindingFact.evidence.class = 'exact'
  unknownBinding.facts.push(nonBindingFact)
  unknownBinding.triggers[0].factIds.push(nonBindingFact.id)
  ok(validateFlowAtlas(unknownBinding, flowGraph).some((e) => e.includes('entryNodeId is not bound by an owned non-unknown supporting fact')), 'an unrelated exact fact cannot legitimize an unknown entry binding')
  const nullEvidence = JSON.parse(JSON.stringify(complete))
  nullEvidence.facts[0].evidence = null
  ok(validateFlowAtlas(nullEvidence, flowGraph).some((e) => e.includes('invalid evidence')), 'malformed evidence is reported without throwing through support checks')
  const wrongNode = JSON.parse(JSON.stringify(complete))
  wrongNode.flows[0].steps[0].nodeId = 'src/core.ts'
  ok(validateFlowAtlas(wrongNode, flowGraph).some((e) => e.includes('step node does not match')), 'step nodes bind to fact targets')
  const outsideScope = JSON.parse(JSON.stringify(complete))
  const otherFact = JSON.parse(JSON.stringify(outsideScope.facts[0]))
  otherFact.id = 'fact:zzz-other'
  otherFact.subjectId = 'trigger:cli:zzz'
  outsideScope.facts.push(otherFact)
  outsideScope.triggers.push({ id: 'trigger:cli:zzz', kind: 'cli_command', name: 'zzz', target: 'src/entrypoint.ts', entryNodeId: 'src/entrypoint.ts', factIds: [otherFact.id], gapIds: [] })
  outsideScope.coverage.triggerKinds.cli_command.count = 2
  outsideScope.flows[0].steps[0].viaFactId = otherFact.id
  ok(validateFlowAtlas(outsideScope, flowGraph).some((e) => e.includes('outside its trigger/effect/flow scope')), 'a flow cannot borrow another trigger\'s evidence')
  const emptySteps = JSON.parse(JSON.stringify(complete))
  emptySteps.flows[0].steps = []
  emptySteps.flows[0].coverage = { knownSteps: 0, inferredSteps: 0, gaps: 0 }
  ok(validateFlowAtlas(emptySteps, flowGraph).some((e) => e.includes('at least one evidence-backed step')), 'a trigger plus effect without a path is not a complete flow')
  const repeatedStep = JSON.parse(JSON.stringify(complete))
  repeatedStep.flows[0].steps.push(JSON.parse(JSON.stringify(repeatedStep.flows[0].steps[0])))
  repeatedStep.flows[0].coverage.knownSteps = 2
  ok(validateFlowAtlas(repeatedStep, flowGraph).some((e) => e.includes('repeats a step evidence fact')), 'one receipt cannot inflate a flow\'s known-step count')

  complete.flows[0].freshness = 'fabricated'
  complete.flows[0].coverage = { knownSteps: -1, inferredSteps: 9, gaps: -2 }
  const fabricated = validateFlowAtlas(complete, flowGraph)
  ok(fabricated.some((e) => e.includes('invalid freshness')), 'flow freshness vocabulary is closed')
  ok(fabricated.some((e) => e.includes('malformed coverage counts')), 'negative coverage counts are rejected')

  const unknownStep = JSON.parse(JSON.stringify(downgraded))
  unknownStep.facts[0].evidence.class = 'unknown'
  unknownStep.flows[0].steps[0].evidence = 'unknown'
  unknownStep.flows[0].coverage = { knownSteps: 0, inferredSteps: 0, gaps: 0 }
  ok(validateFlowAtlas(unknownStep, flowGraph).some((e) => e.includes('unknown evidence')), 'unknown evidence is a gap, not a complete step')
})
check('Flow Atlas build refuses to scan an evidence root different from graph.meta.root', () => {
  let message = ''
  try { buildFlowAtlas(FLOW_TREE, graph as Graph) } catch (error) { message = error instanceof Error ? error.message : String(error) }
  ok(message.includes('evidence root must match'), 'root mismatch is refused')
})

const FLOW_OUT = path.join(FLOW_TREE, '.webway')
fs.mkdirSync(FLOW_OUT, { recursive: true })
fs.writeFileSync(path.join(FLOW_OUT, 'webway.json'), JSON.stringify(flowGraph))
writeFlowAtlas(FLOW_TREE, flowGraph, FLOW_OUT)

check('Flow Atlas loader enforces rule continuity without disabling structural answers', () => {
  const flowPath = path.join(FLOW_OUT, 'flow.json')
  const current = JSON.parse(fs.readFileSync(flowPath, 'utf8'))
  eq(loadFlowAtlas(FLOW_TREE, flowGraph).status, 'available', 'fresh rules are available')

  const mismatched = JSON.parse(JSON.stringify(current))
  mismatched.flowContinuityKey = (current.flowContinuityKey[0] === '0' ? '1' : '0') + current.flowContinuityKey.slice(1)
  fs.writeFileSync(flowPath, JSON.stringify(mismatched))
  const stale = loadFlowAtlas(FLOW_TREE, flowGraph)
  eq(stale.status, 'stale', 'a valid rule-key mismatch is stale')
  ok(stale.status === 'stale' && stale.reason.includes('extraction rules changed'), 'rule drift reason names the cause')
  const staleQuery = JSON.parse(runQuery(['entries', '--json'], new GraphSession(FLOW_TREE)).stdout)
  eq(staleQuery.answer.status, 'stale', 'entries surfaces overlay staleness')
  eq(staleQuery.answer.entries, [], 'stale semantic facts are never returned')

  const legacy = JSON.parse(JSON.stringify(current))
  delete legacy.flowContinuityKey
  fs.writeFileSync(flowPath, JSON.stringify(legacy))
  ok(validateFlowAtlas(legacy, flowGraph).some((error) => error.includes('flowContinuityKey is missing')), 'validator names a missing legacy key')
  const legacyLoad = loadFlowAtlas(FLOW_TREE, flowGraph)
  eq(legacyLoad.status, 'stale', 'an otherwise-valid legacy overlay is stale')
  ok(legacyLoad.status === 'stale' && legacyLoad.reason.includes('predates'), 'legacy reason requests migration')

  const malformed = JSON.parse(JSON.stringify(current))
  malformed.flowContinuityKey = 'not-a-sha256'
  fs.writeFileSync(flowPath, JSON.stringify(malformed))
  ok(validateFlowAtlas(malformed, flowGraph).some((error) => error.includes('flowContinuityKey is malformed')), 'validator names malformed continuity')
  eq(loadFlowAtlas(FLOW_TREE, flowGraph).status, 'invalid', 'a malformed rule key is invalid')
  writeFlowAtlas(FLOW_TREE, flowGraph, FLOW_OUT)
})

check('Flow Atlas loader accepts a current overlay and rejects declaration drift as stale', () => {
  eq(loadFlowAtlas(FLOW_TREE, flowGraph).status, 'available', 'current overlay')
  const changed = { ...flowPackage, bin: { fixture: 'src/core.ts' } }
  fs.writeFileSync(flowPackagePath, JSON.stringify(changed))
  const stale = loadFlowAtlas(FLOW_TREE, flowGraph)
  eq(stale.status, 'stale', 'package bin drift must not ride a still-valid graph')
  ok(stale.status === 'stale' && stale.reason.includes('package.json changed'), 'stale reason')
  fs.writeFileSync(flowPackagePath, JSON.stringify(flowPackage))
  writeFlowAtlas(FLOW_TREE, flowGraph, FLOW_OUT)
})

check('zero-entry freshness tracks an absent package input, so a newly added declaration makes it stale', () => {
  const tree = path.join(WORK, 'flow-no-package')
  const out = path.join(tree, '.webway')
  fs.mkdirSync(out, { recursive: true })
  const absentGraph = JSON.parse(JSON.stringify(graph)) as Graph
  absentGraph.meta.root = tree
  const absent = writeFlowAtlas(tree, absentGraph, out)
  eq(absent.inputs, [
    { file: 'package.json', state: 'absent', purpose: 'node-package CLI entry discovery' },
    { file: 'webway.flows.json', state: 'absent', purpose: 'reviewed application trigger, effect and flow declarations' },
  ], 'absence is a versioned input fact for every declaration source')
  eq(absent.extractors, [], 'global rule continuity exists even when no adapter runs')
  eq(absent.flowContinuityKey, computeFlowContinuityKey(TOOL_DIR), 'zero-result scans still bind to producer rules')
  eq(loadFlowAtlas(tree, absentGraph).status, 'available', 'absence still holds')
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ name: 'late', bin: 'cli.js' }))
  eq(loadFlowAtlas(tree, absentGraph).status, 'stale', 'new package declaration invalidates scanned-zero')
})

check('unresolved package bin target is a gap, never an invented structural node', () => {
  fs.writeFileSync(flowPackagePath, JSON.stringify({ ...flowPackage, bin: { missing: 'dist/missing.js' } }))
  const unresolved = buildFlowAtlas(FLOW_TREE, flowGraph)
  eq(unresolved.triggers[0]?.entryNodeId, undefined, 'no fabricated node')
  eq(unresolved.gaps[0]?.kind, 'unresolved_structural_target', 'explicit target gap')
  fs.writeFileSync(flowPackagePath, JSON.stringify(flowPackage))
})

check('entries/flows queries expose evidence and unavailable coverage through the shared envelope', () => {
  writeFlowAtlas(FLOW_TREE, flowGraph, FLOW_OUT)
  const entries = runQuery(['entries', '--json'], new GraphSession(FLOW_TREE))
  eq(entries.exit, 0, 'entries exit')
  const entryEnvelope = JSON.parse(entries.stdout)
  eq(entryEnvelope.answer.status, 'available', 'entries status')
  eq(entryEnvelope.answer.entries[0].name, 'fixture', 'entry command')
  eq(entryEnvelope.answer.facts[0].evidence.class, 'exact', 'machine answer carries evidence, not only an opaque fact id')
  eq(entryEnvelope.answer.coverage.http_route.status, 'unavailable', 'unscanned kind remains unavailable')

  const declared = JSON.parse(JSON.stringify(flowAtlas))
  declared.facts[0].evidence.class = 'declared'
  fs.writeFileSync(path.join(FLOW_OUT, 'flow.json'), JSON.stringify(declared))
  const declaredText = runQuery(['entries'], new GraphSession(FLOW_TREE))
  ok(declaredText.stdout.includes('[declared evidence]'), 'text derives the evidence badge from the fact instead of hardcoding exact')
  writeFlowAtlas(FLOW_TREE, flowGraph, FLOW_OUT)

  const flows = runQuery(['flows', '--json'], new GraphSession(FLOW_TREE))
  eq(flows.exit, 0, 'flows exit')
  const flowEnvelope = JSON.parse(flows.stdout)
  eq(flowEnvelope.answer.status, 'unavailable', 'complete flow knowledge unavailable')
  eq(flowEnvelope.answer.knownTriggers, 1, 'known entry retained')
  eq(flowEnvelope.answer.knownEffects, 0, 'effects unavailable')
})

check('flows verb serves a populated atlas: complete story, authored order, declared evidence', () => {
  const facesTree = path.join(WORK, 'verb-faces')
  const facesOut = path.join(facesTree, '.webway')
  fs.cpSync(FIXTURE_SRC, facesTree, { recursive: true })
  fs.mkdirSync(facesOut, { recursive: true })
  const facesGraph = JSON.parse(JSON.stringify(graph)) as Graph
  facesGraph.meta.root = facesTree
  fs.copyFileSync(declaredPath, path.join(facesTree, 'webway.flows.json'))
  fs.writeFileSync(path.join(facesOut, 'webway.json'), JSON.stringify(facesGraph))
  writeFlowAtlas(facesTree, facesGraph, facesOut)

  const flows = runQuery(['flows', '--json'], new GraphSession(facesTree))
  eq(flows.exit, 0, 'populated flows exit')
  const answer = JSON.parse(flows.stdout).answer
  eq(answer.status, 'partial', 'populated flow knowledge stays honestly partial')
  eq(answer.flows.length, 1, 'the complete authored story is served')
  eq(answer.flows[0].name, 'Scheduled result write', 'story name')
  eq(answer.flows[0].steps.map((step: { nodeId: string }) => step.nodeId), ['src/entrypoint.ts', 'src/core.ts#coreFn'], 'authored step order is served verbatim')
  ok(answer.flows[0].steps.every((step: { evidence: string }) => step.evidence === 'declared'), 'steps stay declared')
  eq(answer.knownTriggers, FLOW_TRIGGER_KINDS.length, 'trigger catalog rides the flows answer')
  ok(answer.coverage !== null, 'populated answer carries the full coverage matrix')
})

check('absent flow.json degrades every semantic face to unavailable while structural answers survive', () => {
  const bareTree = path.join(WORK, 'verb-faces-bare')
  const bareOut = path.join(bareTree, '.webway')
  fs.cpSync(FIXTURE_SRC, bareTree, { recursive: true })
  fs.mkdirSync(bareOut, { recursive: true })
  const bareGraph = JSON.parse(JSON.stringify(graph)) as Graph
  bareGraph.meta.root = bareTree
  fs.writeFileSync(path.join(bareOut, 'webway.json'), JSON.stringify(bareGraph))

  const entries = runQuery(['entries', '--json'], new GraphSession(bareTree))
  eq(entries.exit, 0, 'entries answers without an overlay')
  const entriesAnswer = JSON.parse(entries.stdout).answer
  eq(entriesAnswer.status, 'unavailable', 'entries report unavailable, not empty-scanned')
  ok(String(entriesAnswer.reason).includes('flow.json is absent'), 'entries reason names the missing overlay')
  eq(entriesAnswer.coverage, null, 'no coverage matrix is fabricated')

  const flows = runQuery(['flows', '--json'], new GraphSession(bareTree))
  eq(flows.exit, 0, 'flows answers without an overlay')
  eq(JSON.parse(flows.stdout).answer.status, 'unavailable', 'flows report unavailable')

  const packet = runQuery(['context', '--id', 'src/core.ts', '--budget-bytes', '100000', '--json'], new GraphSession(bareTree))
  eq(packet.exit, 0, 'context answers without an overlay')
  const packetAnswer = JSON.parse(packet.stdout).answer
  eq(packetAnswer.status, 'ok', 'structural packet succeeds')
  eq(packetAnswer.flow.status, 'unavailable', 'packet flow section is honestly unavailable')
  eq(packetAnswer.flow.entries, [], 'no semantic entry is fabricated')
  ok(packetAnswer.scope.seeds.length === 1 && packetAnswer.context.dependents.length > 0, 'structural evidence still flows')
})

process.stdout.write('\nagent context packet (bounded, deterministic, evidence-preserving):\n')
const compileFixturePacket = (ids: string[], budgetBytes = 1_000_000, maxDepth = 3) => compileContextPacket(
  ix,
  packetFreshness,
  { status: 'unavailable', reason: 'fixture deliberately supplies no semantic overlay to this unit test' },
  { mode: 'nodes', ids, maxDepth, budgetBytes },
)

check('context packet is canonical, deterministic, and ordering-permutation invariant', () => {
  const a = compileFixturePacket(['src/core.ts', 'src/core.ts'])
  const b = compileFixturePacket(['src/core.ts'])
  eq(a.json, b.json, 'duplicate request ids canonicalize away')

  const permuted = JSON.parse(JSON.stringify(graph)) as Graph
  permuted.nodes.reverse()
  permuted.edges.reverse()
  permuted.adjacency = Object.fromEntries(Object.entries(permuted.adjacency).reverse().map(([id, adj]) => [id, {
    dependsOn: [...adj.dependsOn].reverse(),
    dependedOnBy: [...adj.dependedOnBy].reverse(),
  }]))
  const c = compileContextPacket(core.indexGraph(permuted), packetFreshness, { status: 'unavailable', reason: 'fixture deliberately supplies no semantic overlay to this unit test' }, { mode: 'nodes', ids: ['src/core.ts'], maxDepth: 3, budgetBytes: 1_000_000 })
  eq(c.json, a.json, 'producer node/edge/adjacency order cannot change packet bytes')
})

check('context packet folds inferred and type-only paths and keeps direct test provenance', () => {
  const inferred = JSON.parse(compileFixturePacket(['src/core.ts#coreFn']).json).answer
  const possible = inferred.context.dependents.find((row: { id: string }) => row.id === 'src/consumer.ts#useCore')
  eq(possible.confidence, 'inferred', 'one inferred hop makes the chain inferred')
  const test = inferred.tests.items.find((row: { id: string }) => row.id === 'test/core.test.ts')
  eq(test.confidence, 'inferred', 'symbol-test inference remains visible')
  eq(test.via, 'src/core.ts#coreFn', 'direct test names the node it reaches')

  const typed = JSON.parse(compileFixturePacket(['src/types.ts#Widget']).json).answer
  const compileOnly = typed.context.dependents.find((row: { id: string }) => row.id === 'src/consumer-t.ts')
  eq(compileOnly.confidence, 'exact', 'resolved type import remains exact')
  eq(compileOnly.typeOnly, true, 'one type-only hop marks the chain type-only')
})

const packetNode = (id: string, isTest = false) => ({ id, kind: isTest ? 'test' : 'file', name: path.basename(id), file: id, dir: path.dirname(id), module: '', line: 1, exported: false, isTest, tested: false, testedHow: 'none' })

check('context traversal chooses the strongest path only after comparing the complete depth layer', () => {
  const layeredGraph = {
    meta: { schemaVersion: 7 },
    nodes: [packetNode('s.ts'), packetNode('a.ts'), packetNode('b.ts'), packetNode('z.ts'), packetNode('z.test.ts', true)],
    edges: [
      { from: 'a.ts', to: 's.ts', kind: 'calls', confidence: 'inferred' },
      { from: 'b.ts', to: 's.ts', kind: 'imports', confidence: 'exact' },
      { from: 'z.ts', to: 'a.ts', kind: 'imports', confidence: 'exact' },
      { from: 'z.ts', to: 'b.ts', kind: 'imports', confidence: 'exact' },
      { from: 'z.test.ts', to: 'a.ts', kind: 'tests', confidence: 'exact' },
      { from: 'z.test.ts', to: 'b.ts', kind: 'tests', confidence: 'exact' },
    ],
  } as unknown as Graph
  const answer = JSON.parse(compileContextPacket(core.indexGraph(layeredGraph), packetFreshness, { status: 'unavailable', reason: 'no overlay' }, { mode: 'nodes', ids: ['s.ts'], maxDepth: 2, budgetBytes: 100_000 }).json).answer
  const code = answer.context.dependents.find((row: { id: string }) => row.id === 'z.ts')
  eq(code.confidence, 'exact', 'equal-depth exact route beats an earlier inferred route')
  eq(code.via, 'b.ts', 'code receipt names the stronger parent')
  const test = answer.tests.items.find((row: { id: string }) => row.id === 'z.test.ts')
  eq(test.confidence, 'exact', 'test selection uses the same whole-layer evidence comparison')
  eq(test.via, 'b.ts', 'test receipt names the stronger parent')
})

check('context reverse traversal continues through test helpers and counts the unexpanded test boundary', () => {
  const nestedTestGraph = {
    meta: { schemaVersion: 7 },
    nodes: [
      packetNode('src/source.ts'),
      packetNode('test/helper.ts', true),
      packetNode('test/real.test.ts', true),
      packetNode('test/boundary.test.ts', true),
    ],
    edges: [
      { from: 'test/helper.ts', to: 'src/source.ts', kind: 'tests', confidence: 'exact' },
      { from: 'test/real.test.ts', to: 'test/helper.ts', kind: 'tests', confidence: 'exact' },
      { from: 'test/boundary.test.ts', to: 'test/real.test.ts', kind: 'tests', confidence: 'exact' },
    ],
  } as unknown as Graph
  const nestedIx = core.indexGraph(nestedTestGraph)
  Object.defineProperty(nestedIx.adj, 'test/boundary.test.ts', { configurable: true, get: () => { throw new Error('expanded the maxDepth + 1 test boundary') } })
  const compile = (index: ReturnType<typeof core.indexGraph>, budgetBytes: number) => compileContextPacket(
    index,
    packetFreshness,
    { status: 'unavailable', reason: 'no overlay' },
    { mode: 'nodes', ids: ['src/source.ts'], maxDepth: 2, budgetBytes },
  )
  const full = compile(nestedIx, 100_000)
  const answer = JSON.parse(full.json).answer
  eq(answer.tests.items.map((row: { id: string }) => row.id), ['test/helper.ts', 'test/real.test.ts'], 'real test is discovered through the test helper')
  const real = answer.tests.items[1]
  eq(real.depth, 2, 'nested test depth counts both test hops')
  eq(real.via, 'test/helper.ts', 'nested test receipt names its test-helper parent')
  eq(real.path.map((hop: { from: string; to: string }) => hop.from + '>' + hop.to), ['test/real.test.ts>test/helper.ts', 'test/helper.ts>src/source.ts'], 'nested test path is deterministically ordered toward the seed')
  const boundary = answer.omissions.find((row: { section: string; reason: string }) => row.section === 'tests' && row.reason === 'depth')
  eq({ included: boundary.included, omitted: boundary.omitted, total: boundary.total, deeper: boundary.deeper }, { included: 2, omitted: 1, total: 3, deeper: 'unscanned' }, 'only the immediate unexpanded test boundary is counted')

  const floor = compile(nestedIx, full.minimumRequiredBytes)
  eq(floor.status, 'ok', 'mandatory nested tests fit at the reported floor')
  ok(floor.usedBytes <= full.minimumRequiredBytes, 'floor packet respects its hard byte cap')
  eq(JSON.parse(floor.json).answer.tests.items, answer.tests.items, 'neither helper nor real test is budget-trimmed')

  const permuted = JSON.parse(JSON.stringify(nestedTestGraph)) as Graph
  permuted.nodes.reverse(); permuted.edges.reverse()
  eq(compile(core.indexGraph(permuted), 100_000).json, full.json, 'node/edge order cannot change nested-test paths or bytes')
})

check('context parallel-edge hop is one conservative actual variant, never a fabricated tuple', () => {
  const parallelGraph = {
    meta: { schemaVersion: 7 }, nodes: [packetNode('s.ts'), packetNode('d.ts')],
    edges: [
      { from: 'd.ts', to: 's.ts', kind: 'imports', confidence: 'exact', typeOnly: true },
      { from: 'd.ts', to: 's.ts', kind: 'calls', confidence: 'inferred' },
    ],
  } as unknown as Graph
  const compile = (g: Graph) => JSON.parse(compileContextPacket(core.indexGraph(g), packetFreshness, { status: 'unavailable', reason: 'no overlay' }, { mode: 'nodes', ids: ['s.ts'], maxDepth: 1, budgetBytes: 100_000 }).json).answer
  const answer = compile(parallelGraph)
  const row = answer.context.dependents[0]
  eq({ kind: row.path[0].kind, confidence: row.path[0].confidence, typeOnly: row.path[0].typeOnly }, { kind: 'calls', confidence: 'inferred', typeOnly: undefined }, 'runtime-first conservative variant is an actual edge')
  eq(row.confidence, 'inferred', 'the exact type-only edge is not spliced into an exact runtime claim')
  eq(row.typeOnly, undefined, 'known runtime variant prevents compile-only labeling')
  const reversed = JSON.parse(JSON.stringify(parallelGraph)) as Graph
  reversed.edges.reverse()
  eq(compile(reversed), answer, 'parallel-edge selection is order invariant')
})

check('context packet hard-bounds optional context; mandatory tests survive and budgets are monotonic', () => {
  const full = compileFixturePacket(['src/core.ts'])
  ok(full.status === 'ok' && full.usedBytes <= 1_000_000, 'large successful packet stays inside its byte cap')
  const fullAnswer = JSON.parse(full.json).answer
  const floor = compileFixturePacket(['src/core.ts'], full.minimumRequiredBytes)
  eq(floor.status, 'ok', 'the reported minimum builds a valid mandatory packet')
  const floorAnswer = JSON.parse(floor.json).answer
  eq(floorAnswer.tests.items, fullAnswer.tests.items, 'test identities and receipts are never budget-trimmed')
  const floorDependents = new Set(floorAnswer.context.dependents.map((row: { id: string }) => row.id))
  const fullDependents = new Set(fullAnswer.context.dependents.map((row: { id: string }) => row.id))
  ok([...floorDependents].every((id) => fullDependents.has(id)), 'larger budget extends, never evicts, dependent context')
  for (const omission of fullAnswer.omissions as Array<{ included: number; omitted: number; total: number }>) eq(omission.omitted, omission.total - omission.included, 'omission arithmetic is explicit')

  const tooSmall = compileFixturePacket(['src/core.ts'], 1)
  eq(tooSmall.status, 'budget_too_small', 'an impossible cap returns a typed refusal')
  const refused = JSON.parse(tooSmall.json).answer
  ok(refused.budget.minimumRequiredBytes > 1, 'refusal names the honest minimum')
  eq(refused.tests.count, fullAnswer.tests.items.length, 'compact refusal reports the withheld mandatory test count')
  eq(refused.tests.items, undefined, 'compact refusal never leaks an unbounded mandatory test list')
  ok(refused.withheld.some((row: { section: string; reason: string }) => row.section === 'tests.items' && row.reason === 'budget_too_small'), 'withheld reason is explicit')
})

check('budget_too_small output stays compact when mandatory test cardinality explodes', () => {
  const testNodes = Array.from({ length: 100 }, (_, i) => packetNode('test/many-' + String(i).padStart(3, '0') + '.test.ts', true))
  const manyGraph = {
    meta: { schemaVersion: 7 }, nodes: [packetNode('s.ts'), ...testNodes],
    edges: testNodes.map((node) => ({ from: node.id, to: 's.ts', kind: 'tests', confidence: 'exact' })),
  } as unknown as Graph
  const refused = compileContextPacket(core.indexGraph(manyGraph), packetFreshness, { status: 'unavailable', reason: 'no overlay' }, { mode: 'nodes', ids: ['s.ts'], maxDepth: 1, budgetBytes: 1 })
  const answer = JSON.parse(refused.json).answer
  eq(answer.tests.count, 100, 'all withheld tests are counted')
  ok(!refused.json.includes('many-099'), 'no mandatory test id leaks into the refusal')
  ok(refused.usedBytes < 1500, 'refusal size is bounded independently of test list bytes, got ' + refused.usedBytes)
})

check('a refused budget names a minimum that succeeds verbatim on retry, across digit widths', () => {
  const refused = compileFixturePacket(['src/core.ts'], 1)
  eq(refused.status, 'budget_too_small', 'tiny budget refuses')
  const min = refused.minimumRequiredBytes
  ok(String(min).length > 1, 'regression shape: the named minimum is wider than the refused budget')
  const retry = compileFixturePacket(['src/core.ts'], min)
  eq(retry.status, 'ok', 'retrying with exactly the named minimum succeeds — the floor is never a lie')
  ok(retry.usedBytes <= min, 'the retry packet stays inside the named minimum, got ' + retry.usedBytes + ' vs ' + min)
  const below = compileFixturePacket(['src/core.ts'], min - 1)
  ok(below.status === 'budget_too_small' || below.usedBytes <= min - 1, 'one byte under the floor is refused or still honestly capped')
})

check('the byte cap counts UTF-8 bytes, not characters, with multi-byte ids at the boundary', () => {
  const cafe = 'src/café-☕.ts'
  const multiGraph = {
    meta: { schemaVersion: 7 },
    nodes: [packetNode(cafe), packetNode('src/über.ts'), packetNode('test/café.test.ts', true)],
    edges: [
      { from: 'src/über.ts', to: cafe, kind: 'imports', confidence: 'exact' },
      { from: 'test/café.test.ts', to: cafe, kind: 'tests', confidence: 'exact' },
    ],
  } as unknown as Graph
  const compile = (budgetBytes: number) => compileContextPacket(core.indexGraph(multiGraph), packetFreshness, { status: 'unavailable', reason: 'no overlay' }, { mode: 'nodes', ids: [cafe], maxDepth: 2, budgetBytes })
  const full = compile(1_000_000)
  ok(full.json.includes('café'), 'multi-byte id rides the packet')
  ok(Buffer.byteLength(full.json, 'utf8') > full.json.length, 'packet genuinely contains multi-byte characters')
  eq(full.usedBytes, Buffer.byteLength(full.json, 'utf8'), 'usedBytes is the UTF-8 byte length, not the character count')
  const floor = compile(full.minimumRequiredBytes)
  eq(floor.status, 'ok', 'the minimum holds with multi-byte mandatory content')
  eq(floor.usedBytes, Buffer.byteLength(floor.json, 'utf8'), 'floor packet byte accounting stays byte-true')
  ok(floor.usedBytes <= full.minimumRequiredBytes, 'floor packet respects the cap in bytes')
})

check('context packet scopes tests and entry reach by depth and discloses deeper evidence', () => {
  const shallow = JSON.parse(compileFixturePacket(['src/core.ts'], 1_000_000, 1).json).answer
  ok(shallow.context.dependents.every((row: { depth: number }) => row.depth <= 1), 'code context respects maxDepth')
  ok(shallow.tests.items.every((row: { depth: number }) => row.depth <= 1), 'test selection respects maxDepth')
  const depthRows = shallow.omissions.filter((row: { reason: string }) => row.reason === 'depth')
  ok(depthRows.every((row: { included: number; omitted: number; total: number }) => row.omitted === row.total - row.included), 'deeper reachable facts are counted, not silently dropped')

  const deepEntryAtlas = JSON.parse(JSON.stringify(flowAtlas))
  deepEntryAtlas.triggers[0].entryNodeId = 'src/app.ts' // core -> consumer -> app: structurally matched at depth 2
  const semantic = JSON.parse(compileContextPacket(ix, packetFreshness, { status: 'available', atlas: deepEntryAtlas }, { mode: 'nodes', ids: ['src/core.ts'], maxDepth: 1, budgetBytes: 100_000 }).json).answer
  eq(semantic.flow.selection.matchedThroughBoundary, 1, 'next-depth structurally matched entry remains counted')
  eq(semantic.flow.selection.inScopeEntries, 0, 'deep entry is not emitted outside maxDepth')
  const flowDepth = semantic.omissions.find((row: { section: string; reason: string }) => row.section === 'flow.entries' && row.reason === 'depth')
  eq(flowDepth.omitted, 1, 'deep entry has an explicit depth omission')
  eq(flowDepth.deeper, 'unscanned', 'packet does not pretend it traversed beyond the counted boundary')
})

check('context traversal stops after the counted maxDepth + 1 boundary', () => {
  const chainGraph = {
    meta: { schemaVersion: 7 },
    nodes: Array.from({ length: 6 }, (_, i) => packetNode('n' + i + '.ts')),
    edges: Array.from({ length: 5 }, (_, i) => ({ from: 'n' + (i + 1) + '.ts', to: 'n' + i + '.ts', kind: 'imports', confidence: 'exact' })),
  } as unknown as Graph
  const chainIx = core.indexGraph(chainGraph)
  Object.defineProperty(chainIx.adj, 'n3.ts', { configurable: true, get: () => { throw new Error('traversed beyond depth boundary') } })
  const answer = JSON.parse(compileContextPacket(chainIx, packetFreshness, { status: 'unavailable', reason: 'no overlay' }, { mode: 'nodes', ids: ['n0.ts'], maxDepth: 2, budgetBytes: 100_000 }).json).answer
  eq(answer.context.dependents.map((row: { id: string }) => row.id), ['n1.ts', 'n2.ts'], 'only in-depth rows emitted')
  const depth = answer.omissions.find((row: { section: string; reason: string }) => row.section === 'dependents' && row.reason === 'depth')
  eq(depth.omitted, 1, 'only the immediate unexpanded boundary is counted')
  eq(depth.deeper, 'unscanned', 'deeper closure is explicitly unknown')
})

check('context packet makes unknown ids, unknown tests, and stale Flow facts explicit', () => {
  const unknownId = JSON.parse(compileFixturePacket(['src/not-real.ts']).json).answer
  eq(unknownId.scope.seeds, [], 'unknown exact id never fuzzy-resolves')
  eq(unknownId.scope.unknown, ['src/not-real.ts'], 'unknown exact id is returned verbatim')

  const loneNode = { id: 'src/lone.ts', kind: 'file', name: 'lone.ts', file: 'src/lone.ts', dir: 'src', module: 'src', line: 1, exported: false, isTest: false, tested: false, testedHow: 'none' }
  const noTests = core.indexGraph({ meta: { schemaVersion: 7 }, nodes: [loneNode], edges: [], adjacency: { 'src/lone.ts': { dependsOn: [], dependedOnBy: [] } } } as Graph)
  const unknownTests = JSON.parse(compileContextPacket(noTests, packetFreshness, { status: 'unavailable', reason: 'no overlay' }, { mode: 'nodes', ids: ['src/lone.ts'], maxDepth: 3, budgetBytes: 100_000 }).json).answer
  eq(unknownTests.tests.status, 'unknown', 'zero test edges means knowledge unknown, never proven no tests')
  eq(unknownTests.tests.total, null, 'unknown test knowledge has no fabricated zero count')

  const stale = JSON.parse(compileContextPacket(core.indexGraph(flowGraph), packetFreshness, { status: 'stale', reason: 'flow input moved' }, { mode: 'nodes', ids: ['src/entrypoint.ts'], maxDepth: 3, budgetBytes: 100_000 }).json).answer
  eq(stale.flow.status, 'stale', 'semantic staleness remains independent')
  eq(stale.flow.entries, [], 'no stale trigger/fact/gap leaks into structural context')
  eq(stale.flow.stories, [], 'no stale complete flow story leaks into structural context')
  ok(stale.scope.seeds.length === 1, 'structural evidence remains usable')
})

check('context packet includes only structurally matched available Flow entries with original evidence', () => {
  const available = JSON.parse(compileContextPacket(core.indexGraph(flowGraph), packetFreshness, { status: 'available', atlas: flowAtlas }, { mode: 'nodes', ids: ['src/entrypoint.ts'], maxDepth: 3, budgetBytes: 100_000 }).json).answer
  eq(available.flow.status, 'available', 'overlay status')
  eq(available.flow.entries.length, 1, 'the exact seed-matched entry is selected')
  eq(available.flow.entries[0].facts[0].evidence.class, 'exact', 'Flow evidence class is preserved verbatim')
  eq(available.flow.coverage.effects.status, 'unavailable', 'unknown effects stay unavailable, not zero')
  eq(available.graph.artifactFingerprint, available.flow.artifactFingerprint, 'one canonical fingerprint: the packet and its paired overlay can never disagree about the same build')
})

const compileDeclaredContext = (ids: string[], budgetBytes = 1_000_000, maxDepth = 3, atlas: any = declaredAtlas) =>
  compileContextPacket(core.indexGraph(declaredGraph), packetFreshness, { status: 'available', atlas }, { mode: 'nodes', ids, maxDepth, budgetBytes })

check('context packet carries one complete authored flow story with endpoint evidence and matched-step relation', () => {
  const answer = JSON.parse(compileDeclaredContext(['src/entrypoint.ts']).json).answer
  eq(answer.flow.stories.length, 1, 'the seed-intersecting complete flow is emitted')
  const story = answer.flow.stories[0]
  eq(story.flow.steps.map((step: { nodeId: string }) => step.nodeId), ['src/entrypoint.ts', 'src/core.ts#coreFn'], 'authored step order is preserved verbatim')
  eq(story.trigger.id, story.flow.triggerId, 'story carries its canonical trigger')
  eq(story.terminalEffects.map((effect: { id: string }) => effect.id), story.flow.terminalEffectIds, 'story carries every terminal effect in canonical order')
  const subjects = new Set(story.facts.map((fact: { subjectId: string }) => fact.subjectId))
  ok(subjects.has(story.trigger.id), 'trigger supporting fact is carried')
  ok(subjects.has(story.flow.id), 'flow step facts are carried')
  ok(story.terminalEffects.every((effect: { id: string }) => subjects.has(effect.id)), 'terminal effect supporting facts are carried')
  eq(story.matchedSteps, [{ index: 0, nodeId: 'src/entrypoint.ts', relation: { confidence: 'exact', depth: 0, id: 'src/entrypoint.ts', path: [], scope: 'seed' }, role: 'schedule boundary' }], 'matched step explains its exact in-depth scope relation')
  eq(answer.flow.selection.inScopeFlows, 1, 'selection metadata counts the emitted story candidate')
})

check('context flow selection excludes unrelated flows and counts boundary-only matches without emitting them', () => {
  const unrelated = JSON.parse(compileDeclaredContext(['src/loop-a.ts'], 1_000_000, 1).json).answer
  eq(unrelated.flow.selection.projectFlows, 1, 'project flow catalog remains disclosed')
  eq(unrelated.flow.selection.inScopeFlows, 0, 'unrelated authored flow is not selected')
  eq(unrelated.flow.stories, [], 'unrelated flow evidence is not emitted')

  const boundary = JSON.parse(compileDeclaredContext(['src/app.ts'], 1_000_000, 1).json).answer
  eq(boundary.flow.selection.inScopeFlows, 0, 'next-depth-only flow is not emitted')
  eq(boundary.flow.selection.depthBoundaryFlows, 1, 'next-depth-only flow is counted once')
  eq(boundary.flow.selection.matchedFlowsThroughBoundary, 1, 'selection total includes the explicit boundary count')
  eq(boundary.flow.stories, [], 'boundary-only story bytes are withheld')
  const omission = boundary.omissions.find((row: { section: string; reason: string }) => row.section === 'flow.stories' && row.reason === 'depth')
  eq(omission.omitted, 1, 'boundary-only story has an explicit depth omission')
  eq(omission.deeper, 'unscanned', 'no deeper closure is implied')
})

const storyAtlasWithGaps = (() => {
  const atlas = JSON.parse(JSON.stringify(declaredAtlas))
  const flow = atlas.flows[0]
  const trigger = atlas.triggers.find((item: { id: string }) => item.id === flow.triggerId)
  const effect = atlas.effects.find((item: { id: string }) => flow.terminalEffectIds.includes(item.id))
  const source = JSON.parse(JSON.stringify(atlas.facts.find((fact: { subjectId: string }) => fact.subjectId === flow.id).evidence.source))
  const additions = [
    { id: 'gap:story-trigger', kind: 'dynamic_dispatch', subjectId: trigger.id, source, explanation: 'trigger detail gap' },
    { id: 'gap:story-effect', kind: 'dynamic_dispatch', subjectId: effect.id, source, explanation: 'effect detail gap' },
    { id: 'gap:story-flow', kind: 'dynamic_dispatch', subjectId: flow.id, source, explanation: 'flow detail gap' },
  ]
  trigger.gapIds.push('gap:story-trigger')
  trigger.gapIds.sort()
  flow.gapIds.push('gap:story-flow')
  flow.gapIds.sort()
  flow.coverage.gaps = flow.gapIds.length
  atlas.gaps.push(...additions)
  atlas.gaps.sort((a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  return atlas
})()

check('context flow story carries canonical trigger/effect/flow gaps and is atlas-order invariant', () => {
  eq(validateFlowAtlas(storyAtlasWithGaps, declaredGraph), [], 'enriched story atlas remains contract-valid')
  const canonical = compileDeclaredContext(['src/entrypoint.ts'], 1_000_000, 3, storyAtlasWithGaps).json
  const story = JSON.parse(canonical).answer.flow.stories[0]
  eq(story.gaps.map((gap: { id: string }) => gap.id), ['gap:story-effect', 'gap:story-flow', 'gap:story-trigger'], 'all endpoint/flow-owned gaps are carried canonically')
  eq(story.facts.map((fact: { id: string }) => fact.id), [...story.facts.map((fact: { id: string }) => fact.id)].sort(), 'all supporting facts are canonical by id')

  const permuted = JSON.parse(JSON.stringify(storyAtlasWithGaps))
  permuted.triggers.reverse(); permuted.effects.reverse(); permuted.facts.reverse(); permuted.flows.reverse(); permuted.gaps.reverse()
  for (const trigger of permuted.triggers) { trigger.factIds.reverse(); trigger.gapIds.reverse() }
  for (const effect of permuted.effects) effect.factIds.reverse()
  for (const flow of permuted.flows) { flow.factIds.reverse(); flow.gapIds.reverse(); flow.terminalEffectIds.reverse() }
  const reordered = compileDeclaredContext(['src/entrypoint.ts'], 1_000_000, 3, permuted).json
  eq(reordered, canonical, 'catalog/id permutations cannot change story packet bytes; authored step order was not permuted')
})

check('context flow stories are optional monotonic budget atoms with explicit omissions and compact refusals', () => {
  const full = compileDeclaredContext(['src/core.ts'])
  const fullAnswer = JSON.parse(full.json).answer
  eq(fullAnswer.flow.stories.length, 1, 'large budget includes the relevant story')
  const floor = compileDeclaredContext(['src/core.ts'], full.minimumRequiredBytes)
  eq(floor.status, 'ok', 'reported mandatory floor still succeeds')
  const floorAnswer = JSON.parse(floor.json).answer
  eq(floorAnswer.tests.items, fullAnswer.tests.items, 'mandatory tests are identical at floor and full budgets')
  const budgetOmission = floorAnswer.omissions.find((row: { section: string; reason: string }) => row.section === 'flow.stories' && row.reason === 'budget')
  eq(budgetOmission.omitted, 1, 'floor packet explicitly counts the omitted story')

  let previous = new Set<string>()
  const span = Math.max(1, full.usedBytes - full.minimumRequiredBytes)
  const budgets = [...new Set([0, 1, 2, 3, 4].map((part) => full.minimumRequiredBytes + Math.floor(span * part / 4)).concat(full.usedBytes))].sort((a, b) => a - b)
  for (const budget of budgets) {
    const result = compileDeclaredContext(['src/core.ts'], budget)
    eq(result.status, 'ok', 'checkpoint budget succeeds: ' + budget)
    ok(result.usedBytes <= budget, 'checkpoint respects hard byte cap: ' + budget)
    const answer = JSON.parse(result.json).answer
    eq(answer.tests.items, fullAnswer.tests.items, 'checkpoint cannot trim mandatory tests: ' + budget)
    const current = new Set<string>(answer.flow.stories.map((story: { flow: { id: string } }) => story.flow.id))
    ok([...previous].every((id) => current.has(id)), 'larger budget never evicts an earlier story atom')
    previous = current
  }

  const refused = compileDeclaredContext(['src/core.ts'], 1)
  eq(refused.status, 'budget_too_small', 'impossible cap returns the compact refusal')
  const refusedAnswer = JSON.parse(refused.json).answer
  eq(refusedAnswer.flow.counts.stories, 1, 'compact refusal counts the withheld in-scope story')
  ok(refusedAnswer.withheld.some((row: { section: string; count: number }) => row.section === 'flow.stories' && row.count === 1), 'compact refusal names the withheld story section')
  ok(!refused.json.includes('flow:declared:scheduled-result'), 'compact refusal leaks no flow identity')
})

check('available Flow packet canonicalizes atlas arrays and trigger fact/gap id order', () => {
  const atlasA = JSON.parse(JSON.stringify(flowAtlas))
  const trigger = atlasA.triggers[0]
  const fact2 = { ...JSON.parse(JSON.stringify(atlasA.facts[0])), id: 'fact:zzz', subjectId: trigger.id }
  const gap1 = { id: 'gap:aaa', kind: 'dynamic_dispatch', subjectId: trigger.id, source: JSON.parse(JSON.stringify(atlasA.facts[0].evidence.source)), explanation: 'dynamic boundary a' }
  const gap2 = { ...gap1, id: 'gap:zzz', explanation: 'dynamic boundary z' }
  atlasA.facts.push(fact2)
  atlasA.gaps.push(gap1, gap2)
  trigger.factIds = [fact2.id, ...trigger.factIds]
  trigger.gapIds = [gap2.id, gap1.id]
  const atlasB = JSON.parse(JSON.stringify(atlasA))
  atlasB.triggers.reverse(); atlasB.facts.reverse(); atlasB.gaps.reverse()
  for (const item of atlasB.triggers) { item.factIds.reverse(); item.gapIds.reverse() }
  const compile = (atlas: any) => compileContextPacket(core.indexGraph(flowGraph), packetFreshness, { status: 'available', atlas }, { mode: 'nodes', ids: ['src/entrypoint.ts'], maxDepth: 3, budgetBytes: 100_000 }).json
  const a = compile(atlasA), b = compile(atlasB)
  eq(b, a, 'available atlas permutations produce byte-identical packets')
  const entry = JSON.parse(a).answer.flow.entries[0]
  eq(entry.trigger.factIds, [...entry.trigger.factIds].sort(), 'trigger fact ids canonicalized')
  eq(entry.trigger.gapIds, [...entry.trigger.gapIds].sort(), 'trigger gap ids canonicalized')
})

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
  ok(isIgnoredSource('/proj/.webway/webway.cache.json'), 'webway’s own artifact dir ignored (committed .webway must not leak into impact/rank)')
  ok(!isIgnoredSource('/proj/src/webway/x.ts'), 'dot-anchored: a webway/ SOURCE dir is still analysed')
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
  ok(fs.existsSync(path.join(FIXTURE, '.webway', 'flow.json')), '.webway/flow.json exists')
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

process.stdout.write('\npackage integrity (0.6.0):\n')
check('package, lockfile, contract, and typed exports are release-consistent', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'package.json'), 'utf8')) as {
    version: string
    files: string[]
    exports: Record<string, string | { types?: string; default?: string }>
  }
  const lock = JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'package-lock.json'), 'utf8')) as {
    version: string
    packages: Record<string, { version?: string }>
  }
  eq(pkg.version, '0.6.0', 'the intended batch version is published')
  eq(lock.version, pkg.version, 'lockfile top-level version matches package.json')
  eq(lock.packages['']?.version, pkg.version, 'lockfile root package version matches package.json')
  ok(pkg.files.includes('SPEC.md'), 'the producer contract is included in the package allowlist')
  ok(pkg.files.includes('FLOW-SPEC.md'), 'the Flow Atlas contract is included in the package allowlist')
  ok(pkg.files.includes('webway.flows.example.json'), 'the reviewed flow declaration example is included in the package allowlist')
  for (const key of ['./schema', './graph-core', './flow']) {
    const entry = pkg.exports[key] as { types?: string; default?: string }
    ok(typeof entry.types === 'string' && fs.existsSync(path.join(TOOL_DIR, entry.types)), key + ' has a shipped type entry')
    ok(typeof entry.default === 'string' && fs.existsSync(path.join(TOOL_DIR, entry.default)), key + ' has a built runtime entry')
  }

  const packed = spawnSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], { cwd: TOOL_DIR, encoding: 'utf8' })
  eq(packed.status, 0, 'npm pack dry-run succeeds, stderr: ' + packed.stderr)
  const report = JSON.parse(packed.stdout) as Array<{ files: Array<{ path: string }> }>
  const paths = new Set(report[0]!.files.map((f) => f.path))
  ok(paths.has('SPEC.md'), 'the actual tarball contains SPEC.md')
  ok(paths.has('FLOW-SPEC.md'), 'the actual tarball contains FLOW-SPEC.md')
  ok(paths.has('webway.flows.example.json'), 'the actual tarball contains the reviewed flow declaration example')
  ok(paths.has('src/graph-core.d.ts'), 'the actual tarball contains graph-core declarations')
  ok(paths.has('src/flow-public.d.ts'), 'the actual tarball contains dependency-light Flow Atlas declarations')
  ok(paths.has('dist/flow.js'), 'the actual tarball contains the Flow Atlas runtime')
})
check('a strict TypeScript consumer resolves all public entrypoints', () => {
  const tree = path.join(WORK, 'package-types')
  fs.mkdirSync(path.join(tree, 'node_modules'), { recursive: true })
  fs.symlinkSync(TOOL_DIR, path.join(tree, 'node_modules', 'webway'), 'dir')
  const consumer = path.join(tree, 'consumer.ts')
  fs.writeFileSync(consumer, [
    "import { SCHEMA_VERSION, type Graph } from 'webway/schema'",
    "import { blast, indexGraph, type WalkResult } from 'webway/graph-core'",
    "import { FLOW_SCHEMA_VERSION, type FlowAtlas } from 'webway/flow'",
    'declare const graph: Graph',
    'declare const atlas: FlowAtlas',
    'const result: WalkResult = blast(indexGraph(graph), \'src/app.ts\')',
    'void [SCHEMA_VERSION, FLOW_SCHEMA_VERSION, result, atlas]',
    '',
  ].join('\n'))
  const t = spawnSync(path.join(TOOL_DIR, 'node_modules', '.bin', 'tsc'), [
    consumer,
    '--noEmit',
    '--strict',
    '--module', 'esnext',
    '--moduleResolution', 'bundler',
    '--target', 'es2022',
  ], { cwd: tree, encoding: 'utf8' })
  eq(t.status, 0, 'strict consumer typechecks, stdout: ' + t.stdout + ' stderr: ' + t.stderr)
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
  const context = JSON.parse(execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'context', '--staged', '--budget-bytes', '100000'], { cwd: g, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
  eq(context.answer.scope.mode, 'staged', 'context reuses the explicit staged scope')
  ok(context.answer.scope.seeds.some((seed: { id: string }) => seed.id === 'café.ts'), 'staged context keeps the exact non-ASCII graph id')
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
  const maliciousFlow = { schemaVersion: 1, triggers: [{ id: 'trigger:evil', name: evil, target: evil }] }
  writeViewerHtml(g as never, TOOL_DIR, outDir, maliciousFlow as never) // uses the REAL viewer/ template + graph-core
  const html = fs.readFileSync(path.join(outDir, 'webway.html'), 'utf8')
  for (const hook of ['id="projectOverview"', 'id="projectEntries"', 'id="projectArchitecture"', 'id="projectKnowledge"', 'id="dependencySummary"']) {
    ok(html.includes(hook), 'human viewer hook emitted: ' + hook)
  }
  ok(html.includes('const buildProjectViewModel'), 'pure project read model is inlined')
  ok(!html.includes('/*__PROJECT_VIEW__*/'), 'project read-model placeholder was replaced')
  for (const id of ['graph-data', 'flow-data']) {
    const marker = 'id="' + id + '" type="application/json">'
    const s = html.indexOf(marker) + marker.length
    const island = html.slice(s, html.indexOf('</script>', s))
    ok(island.indexOf('<') === -1, 'no raw < survives in the ' + id + ' island (every < escaped to the \\u003c JSON escape)')
    ok(island.indexOf('\\u003c') >= 0, id + ' neutralized the attacker-controlled < to \\u003c')
  }
})

check('analysed-repo content containing a template marker cannot hijack a data-island slot', () => {
  const outDir = path.join(WORK, 'viewer-marker')
  fs.mkdirSync(outDir, { recursive: true })
  // The payloads are spliced between pre-sliced template segments, so a marker-shaped string INSIDE the graph
  // data must land verbatim instead of being replaced by the flow payload.
  const note = 'this repo note mentions /*__FLOW_DATA__*/ and /*__GRAPH_DATA__*/ literally'
  const g = { meta: { note }, nodes: [{ id: 'a.ts', kind: 'file', name: 'a', file: 'a.ts', dir: '', module: '', line: 1, exported: true, isTest: false, tested: false, testedHow: 'none' }], edges: [], adjacency: {} }
  const flow = { schemaVersion: 1, triggers: [], effects: [], flows: [], facts: [], gaps: [] }
  writeViewerHtml(g as never, TOOL_DIR, outDir, flow as never)
  const html = fs.readFileSync(path.join(outDir, 'webway.html'), 'utf8')
  const islandOf = (id: string) => {
    const marker = 'id="' + id + '" type="application/json">'
    const s = html.indexOf(marker) + marker.length
    return html.slice(s, html.indexOf('</script>', s))
  }
  const graphIsland = JSON.parse(islandOf('graph-data'))
  eq(graphIsland.meta.note, note, 'marker-shaped repo content survives verbatim inside the graph island')
  const flowIsland = JSON.parse(islandOf('flow-data'))
  eq(flowIsland.schemaVersion, 1, 'the flow island still carries the real flow payload, not a corrupted splice')
  ok(!html.includes('/*__GRAPH_CORE__*/') && !html.includes('/*__PROJECT_VIEW__*/'), 'every template slot was filled exactly once')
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
  // which-project / where-written / how-spawned / packaging-only / separately versioned flow overlay /
  // version-folded-separately / read-side engine
  const ALLOWED_NON_CONTENT = ['root.ts', 'paths.ts', 'runner.ts', 'inline-viewer.ts', 'flow.ts', 'flow/declarations.ts', 'schema.ts', 'graph-core.mjs']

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

process.stdout.write('\ntest convention accuracy:\n')
check('the singular test/ root is a test boundary even without .test/.spec in the filename', () => {
  const t = mkTree('singular-test-root', {
    'test/check.ts': "import { coreFn } from '../src/core'\nvoid coreFn()\n",
    'src/test/helper.ts': "import { coreFn } from '../core'\nexport const helper = coreFn\n",
  })
  buildTree(t)
  const g = readGraph(path.join(t, '.webway')) as {
    nodes: Array<{ id: string; kind: string; isTest: boolean }>
    edges: Array<{ from: string; to: string; kind: string }>
  }
  const n = g.nodes.find((x) => x.id === 'test/check.ts')
  ok(!!n && n.kind === 'test' && n.isTest, 'test/check.ts is classified as a test node')
  ok(g.edges.some((e) => e.from === 'test/check.ts' && e.to === 'src/core.ts' && e.kind === 'tests'), 'its import becomes a tests edge')
  const nested = g.nodes.find((x) => x.id === 'src/test/helper.ts')
  ok(!!nested && nested.kind === 'file' && !nested.isTest, 'a nested src/test/ directory remains ordinary production code')
  ok(g.edges.some((e) => e.from === 'src/test/helper.ts' && e.to === 'src/core.ts' && e.kind === 'imports'), 'the nested production import stays an imports edge')
})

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
check('reviewed flow sidecar is manifested and rebuilds without a compiler program', () => {
  const t = mkTree('flow-sidecar', {
    'webway.flows.json': JSON.stringify({ schemaVersion: 1, triggers: [], effects: [], flows: [] }),
  })
  buildTree(t)
  const initial = readGraph(path.join(t, '.webway'))
  ok('webway.flows.json' in initial.meta.manifest, 'reviewed flow declarations are tracked in graph.meta.manifest')
  fs.writeFileSync(path.join(t, 'webway.flows.json'), JSON.stringify({
    schemaVersion: 1,
    triggers: [{ id: 'tick', kind: 'schedule', name: 'Tick', target: 'cron:* * * * *', entryNodeId: 'src/entrypoint.ts' }],
    effects: [],
    flows: [],
  }))
  const wb = warmVsCold(t, 'flow-sidecar')
  eq(wb.rederived, 0, 'flow-only change reuses every extracted file')
  eq(wb.checkerFiles, 0, 'flow-only change creates no compiler program')
  const atlas = JSON.parse(fs.readFileSync(path.join(t, '.webway', 'flow.json'), 'utf8'))
  eq(atlas.coverage.triggerKinds.schedule.count, 1, 'warm flow overlay includes the reviewed declaration')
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

process.stdout.write('\nquery verbs layer (W3-1):\n')
check('runQuery answers in-process without exiting (stats, exit 0)', () => {
  const r = runQuery(['stats'], new GraphSession(FIXTURE))
  eq(r.exit, 0, 'stats exits 0 in-process')
  ok(r.stdout.includes('schemaVersion'), 'stdout carries the stats answer')
  ok(r.stderr.includes('# webway'), 'stderr carries the freshness banner')
})
check('runQuery returns exit 2 + pick-list without killing the process', () => {
  const r = runQuery(['blast', 'core'], new GraphSession(FIXTURE)) // 'core' is ambiguous in the fixture
  eq(r.exit, 2, 'ambiguous id yields exit 2, not a process kill')
  ok(r.stderr.includes('Ambiguous'), 'stderr carries the pick-list')
})
check('an unknown query verb is named and exits 1', () => {
  const r = runQuery(['definitely-not-a-command'], new GraphSession(FIXTURE))
  eq(r.exit, 1, 'unknown verbs are usage failures')
  ok(r.stderr.includes('unknown command: definitely-not-a-command'), 'stderr names the invalid verb')
  ok(r.stdout.includes('webway —'), 'stdout still carries usage guidance')
})
check('context query accepts exact ids and returns its one canonical JSON face', () => {
  const r = runQuery(['context', '--id', 'src/core.ts', '--budget-bytes', '12000', '--depth', '2'], new GraphSession(FIXTURE))
  eq(r.exit, 0, 'context exits 0, stderr: ' + r.stderr)
  const envelope = JSON.parse(r.stdout)
  eq(envelope.answer.scope.mode, 'nodes', 'explicit exact-id scope')
  eq(envelope.answer.scope.seeds[0].id, 'src/core.ts', 'exact node retained')
  ok(envelope.answer.budget.usedBytes <= 12000, 'successful JSON payload respects the hard byte cap')
  eq(r.stdout.trim(), stableStringify(envelope), 'context payload is canonical JSON')
})
check('context query rejects malformed budgets/depth and conflicting scopes before compiling', () => {
  for (const argv of [
    ['context', '--id', 'src/core.ts'],
    ['context', '--id', 'src/core.ts', '--budget-bytes', 'NaN'],
    ['context', '--id', 'src/core.ts', '--budget-bytes', '1000', '--depth', '0'],
    ['context', '--id', 'src/core.ts', '--staged', '--budget-bytes', '1000'],
    ['context', '--staged', '--since', 'HEAD', '--budget-bytes', '1000'],
    ['context', '--stage', '--budget-bytes', '1000'],
    ['context', '--id', 'src/core.ts', '--cap', '2', '--budget-bytes', '1000'],
    ['context', '--id', 'src/core.ts', '--depth', '1', '--depth', '2', '--budget-bytes', '1000'],
    ['context', '--staged', '--staged', '--budget-bytes', '1000'],
    ['context', '--since', 'HEAD', '--since', 'HEAD~1', '--budget-bytes', '1000'],
    ['context', '--id', 'src/core.ts', '--budget-bytes', '1000', '--budget-bytes', '2000'],
    ['context', '--id', 'src/core.ts', '--budget-bytes', '1000', '--json', '--json'],
  ]) {
    const r = runQuery(argv, new GraphSession(FIXTURE))
    eq(r.exit, 1, 'invalid context request exits 1: ' + argv.join(' '))
  }
})

process.stdout.write('\ndaemon core (W3-2):\n')
// A minimal no-regex raw client run under `node -e`: connect to argv[1], write argv[2] + newline, print the first
// response line, then exit 0 (also on error / a 2s timer) so a dead daemon reads as an empty answer, never a hang.
const RAW_CLIENT_SRC = [
  "const net = require('node:net')",
  "const c = net.connect(process.argv[1])",
  "let buf = ''",
  "let done = false",
  "const finish = (s) => { if (done) return; done = true; process.stdout.write(s); try { c.destroy() } catch {} process.exit(0) }",
  "const t = setTimeout(() => finish(''), 2000)",
  "c.on('connect', () => c.write(process.argv[2] + '\\n'))",
  "c.on('data', (d) => { buf += d.toString('utf8'); const nl = buf.indexOf('\\n'); if (nl >= 0) { clearTimeout(t); finish(buf.slice(0, nl)) } })",
  "c.on('error', () => { clearTimeout(t); finish('') })",
].join('\n')
const VERSION: string = JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'package.json'), 'utf8')).version
const rawRequest = (sock: string, payloadJson: string): string =>
  spawnSync(process.execPath, ['-e', RAW_CLIENT_SRC, sock, payloadJson], { encoding: 'utf8' }).stdout.trim()
const daemonReq = (sock: string, argv: string[]): string => rawRequest(sock, JSON.stringify({ v: 1, version: VERSION, argv }))
const startRaw = (tree: string) => spawn(tsxBin, [path.join(TOOL_DIR, 'src', 'daemon.ts'), 'run', tree], { stdio: 'ignore' })
const waitReady = (sock: string): void => {
  // Each spawnSync probe IS the pacing — a bounded condition poll (readiness = an answered request), never a bare sleep.
  for (let i = 0; i < 100; i++) { if (daemonReq(sock, ['stats']).startsWith('{')) return }
  throw new Error('daemon never became ready')
}
const killDaemon = (proc: ReturnType<typeof spawn>, sock: string): void => {
  try { proc.kill('SIGTERM') } catch { /* already gone */ }
  const pid = proc.pid
  if (pid !== undefined) {
    // Bounded liveness poll; a cheap node spawn is the pacing between checks (no bare sleep), SIGKILL the deadline fallback.
    for (let i = 0; i < 50; i++) {
      try { process.kill(pid, 0) } catch { return }
      spawnSync(process.execPath, ['-e', ''])
    }
  }
  try { proc.kill('SIGKILL') } catch { /* already gone */ }
  void sock // accepted for symmetry with the rendezvous being torn down; liveness is the reap signal here
}

// Checks 1-3 share one daemon on wd1 (raw protocol over the socket); killDaemon in finally reaps it deterministically.
const wd1 = mkTree('wd1')
buildTree(wd1)
const wd1Sock = daemonSockPath(wd1)
const wd1Proc = startRaw(wd1)
try {
  check('daemon run: serves a stats request; a second run reports already running (exit 0)', () => {
    waitReady(wd1Sock) // inside the check so a never-ready daemon is a contained FAIL, not a suite abort
    const resp = JSON.parse(daemonReq(wd1Sock, ['stats', '--json']))
    eq(resp.exit, 0, 'served stats exits 0 through the socket')
    eq(resp.version, VERSION, 'the response carries the daemon version')
    eq(JSON.parse(resp.stdout).answer.schemaVersion, 7, 'the socket envelope answer is schema 7')
    const second = spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'daemon.ts'), 'run', wd1], { encoding: 'utf8' })
    eq(second.status, 0, 'a second run on the same root is idempotent (exit 0)')
    ok(second.stdout.includes('already running'), 'the second run reports already running, got: ' + second.stdout)
  })
  check('version handshake: mismatched client is refused with both versions named', () => {
    const parsed = JSON.parse(rawRequest(wd1Sock, JSON.stringify({ v: 1, version: '0.0.0', argv: ['stats'] })))
    ok(String(parsed.error).includes('version mismatch'), 'names a version mismatch, got: ' + JSON.stringify(parsed))
    ok(String(parsed.error).includes(VERSION), 'names the daemon version')
    ok(String(parsed.error).includes('0.0.0'), 'names the client version')
  })
  check('daemon survives a garbage request line and still serves', () => {
    eq(JSON.parse(rawRequest(wd1Sock, 'not json at all')).error, 'bad request', 'a non-JSON line is refused as a bad request')
    eq(JSON.parse(daemonReq(wd1Sock, ['stats'])).exit, 0, 'the daemon still answers after the garbage line')
    ok(String(JSON.parse(daemonReq(wd1Sock, ['open'])).error).includes('not a daemon verb'), 'a non-served verb is refused')
  })
} finally {
  killDaemon(wd1Proc, wd1Sock)
}

check('daemon start/status/stop lifecycle round-trip (CLI verbs, detached)', () => {
  const wd2 = mkTree('wd2')
  buildTree(wd2)
  const daemonSrc = path.join(TOOL_DIR, 'src', 'daemon.ts')
  const sock = daemonSockPath(wd2)
  const pidfile = daemonPidPath(wd2)
  try {
    const started = execFileSync(tsxBin, [daemonSrc, 'start', wd2], { encoding: 'utf8' })
    ok(started.includes('running (pid'), 'start reports the running daemon, got: ' + started)
    execFileSync(tsxBin, [daemonSrc, 'status', wd2], { stdio: 'pipe' }) // execFileSync throws on nonzero -> proves status exit 0
    const stopped = execFileSync(tsxBin, [daemonSrc, 'stop', wd2], { encoding: 'utf8' })
    ok(stopped.includes('stopped'), 'stop reports the stopped daemon, got: ' + stopped)
    ok(!fs.existsSync(sock), 'the socket is gone after stop')
    ok(!fs.existsSync(pidfile), 'the pidfile is gone after stop')
    eq(spawnSync(tsxBin, [daemonSrc, 'status', wd2], { encoding: 'utf8' }).status, 1, 'status is 1 once stopped')
  } finally {
    spawnSync(tsxBin, [daemonSrc, 'stop', wd2], { stdio: 'ignore' }) // best-effort stop even if an assertion above threw
  }
})

process.stdout.write('\ndaemon equivalence (W3-3):\n')
// off = always direct; require = daemon-or-exit-1 for served verbs (require SUCCESS itself proves the daemon served,
// so the lock can demand byte-equal stderr too — no debug markers pollute it). cliAuto exercises the default path.
const cli = (tree: string, args: string[], mode: 'off' | 'require'): { stdout: string; stderr: string; status: number } => {
  const r = spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), ...args], { cwd: tree, encoding: 'utf8', env: { ...process.env, WEBWAY_DAEMON: mode } })
  return { stdout: r.stdout, stderr: r.stderr, status: r.status ?? -1 }
}
const cliAuto = (tree: string, args: string[]): { stdout: string; stderr: string; status: number } => {
  const env = { ...process.env }
  delete env.WEBWAY_DAEMON // auto: use a daemon when the socket exists, fall open silently otherwise
  const r = spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), ...args], { cwd: tree, encoding: 'utf8', env })
  return { stdout: r.stdout, stderr: r.stderr, status: r.status ?? -1 }
}

// Checks 1-2 share one daemon on we1: the equivalence lock (direct off-mode vs daemon require-mode, byte-equal).
const we1 = mkTree('we1')
buildTree(we1)
const we1Sock = daemonSockPath(we1)
const we1Proc = startRaw(we1)
try {
  check('equivalence matrix: stdout+stderr+exit identical, direct vs daemon (including context)', () => {
    waitReady(we1Sock) // inside the check so a never-ready daemon is a contained FAIL, not a suite abort
    // Byte-stable rows only: a fresh tree banners '# webway fresh' both arms; default impact prints 'no source changes
    // detected' both arms (richer impact is covered direct by S4). The daemon watches (W3-4), but the matrix only reads
    // and any write it might wake on is no-op'd by the manifest arbiter, so the watcher never rebuilds mid-matrix.
    const rows: string[][] = [
      ['stats'], ['stats', '--json'],
      ['blast', 'src/core.ts'], ['blast', 'src/core.ts', '--json'],
      ['blast', 'src/core.ts', '--why', 'src/app.ts'],
      ['tests', 'src/core.ts'],
      ['deps', 'src/consumer.ts', '--json'],
      ['neighbours', 'src/core.ts'],
      ['path', 'src/app.ts', 'src/core.ts'],
      ['node', 'src/core.ts#coreFn', '--json'],
      ['find', 'core'],
      ['untested'],
      ['dead', '--json'],
      ['cycles'],
      ['entries'], ['entries', '--json'],
      ['flows'], ['flows', '--json'],
      ['impact'], ['impact', '--json'],
      ['rank'], ['rank', '--json'],
      ['context', '--id', 'src/core.ts', '--budget-bytes', '12000', '--depth', '2'],
    ]
    for (const row of rows) {
      const direct = cli(we1, row, 'off')
      const daemon = cli(we1, row, 'require')
      eq(daemon.stdout, direct.stdout, 'stdout equal direct vs daemon: ' + row.join(' '))
      eq(daemon.stderr, direct.stderr, 'stderr equal direct vs daemon: ' + row.join(' '))
      eq(daemon.status, direct.status, 'status equal direct vs daemon: ' + row.join(' '))
    }
  })
  check('exit codes survive the daemon: 2 and 3, empty stdout on 3', () => {
    const miss = ['blast', 'nosuchnode-xyz']
    const d2 = cli(we1, miss, 'off')
    const r2 = cli(we1, miss, 'require')
    eq(d2.status, 2, 'direct: an unresolved node id exits 2')
    eq(r2.status, 2, 'daemon: an unresolved node id exits 2 (the code is transported, not reinterpreted)')
    eq(r2.stdout, d2.stdout, 'exit-2 stdout equal direct vs daemon')
    eq(r2.stderr, d2.stderr, 'exit-2 stderr equal direct vs daemon')

    // Tamper the continuity key so the gate refuses (exit 3); the moved stat pair also proves the daemon's per-request reload.
    const gpath = path.join(we1, '.webway', 'webway.json')
    const original = fs.readFileSync(gpath, 'utf8')
    const g = JSON.parse(original)
    g.meta.continuityKey = 'broken-by-test'
    fs.writeFileSync(gpath, JSON.stringify(g))
    const changed = ['blast', 'src/core.ts']
    const d3 = cli(we1, changed, 'off')
    const r3 = cli(we1, changed, 'require')
    eq(d3.status, 3, 'direct: a broken-continuity graph refuses with exit 3')
    eq(r3.status, 3, 'daemon: the reloaded session refuses with exit 3')
    eq(r3.stdout, '', 'exit-3 empties stdout through the daemon')
    ok(r3.stderr.includes('Refusing to answer'), 'the exit-3 refusal rides the daemon stderr')
    eq(r3.stdout, d3.stdout, 'exit-3 stdout equal direct vs daemon')
    eq(r3.stderr, d3.stderr, 'exit-3 stderr equal direct vs daemon')

    fs.writeFileSync(gpath, original) // restore the exact bytes; the daemon reloads and answers cleanly again
    eq(cli(we1, ['stats'], 'require').status, 0, 'the daemon answers exit 0 once the graph is restored')
  })
} finally {
  killDaemon(we1Proc, we1Sock)
}

// Checks 3 (stale socket) + 5 (require, no daemon) share we2; the reclaim daemon is reaped inside Check 3.
const we2 = mkTree('we2')
buildTree(we2)
const we2Sock = daemonSockPath(we2)
check('stale plain-file socket: silent, byte-identical direct fallback; daemon run reclaims', () => {
  // A crashed daemon can leave a plain FILE where the socket was: the client must treat it as absence, not contact.
  fs.writeFileSync(we2Sock, 'not a socket')
  fs.writeFileSync(daemonPidPath(we2), JSON.stringify({ pid: 999999, version: VERSION, startedAt: new Date().toISOString() }))
  const auto = cliAuto(we2, ['stats'])
  const off = cli(we2, ['stats'], 'off')
  eq(auto.stdout, off.stdout, 'a stale socket adds nothing to stdout')
  eq(auto.stderr, off.stderr, 'a stale socket adds NO hint — byte-identical to no daemon')
  eq(auto.status, off.status, 'a stale socket leaves the exit code untouched')

  // `daemon run` is the sole writer: it probes (no live peer), unlinks the stale sock+pid, and serves.
  const proc = startRaw(we2)
  try {
    waitReady(we2Sock)
    ok(daemonReq(we2Sock, ['stats']).startsWith('{'), 'the reclaimed daemon answers a stats request')
  } finally {
    killDaemon(proc, we2Sock)
  }
})

// Check 4: a garbage server (accepts, writes non-JSON, ends) is the contact anomaly — one hint, still a direct answer.
const we3 = mkTree('we3')
buildTree(we3)
const we3Sock = daemonSockPath(we3)
const FAKE_SRC = [
  "const net = require('node:net')",
  "const srv = net.createServer((s) => { try { s.write('garbage\\n'); s.end() } catch {} })",
  'srv.listen(process.argv[1])',
].join('\n')
check('contact anomaly: garbage server -> direct answer + one hint', () => {
  const fake = spawn(process.execPath, ['-e', FAKE_SRC, we3Sock], { stdio: 'ignore' })
  try {
    // Bounded readiness poll: each cheap node spawn is the pacing, never a bare sleep.
    for (let i = 0; i < 100 && !fs.existsSync(we3Sock); i++) spawnSync(process.execPath, ['-e', ''])
    ok(fs.existsSync(we3Sock), 'the fake server bound its socket')
    const auto = cliAuto(we3, ['stats'])
    const off = cli(we3, ['stats'], 'off')
    eq(auto.stdout, off.stdout, 'a contact anomaly still returns the direct answer on stdout')
    eq(auto.status, off.status, 'a contact anomaly leaves the exit code at the direct value')
    ok(auto.stderr.includes(off.stderr), 'the direct banner survives beneath the hint')
    ok(auto.stderr.includes('answered directly'), 'a contact anomaly costs exactly one stderr hint')
  } finally {
    try { fake.kill('SIGKILL') } catch { /* already gone */ }
  }
})

check('require mode: exit 1 without a daemon for served verbs; non-served verbs run direct', () => {
  const served = cli(we2, ['stats'], 'require') // we2's daemon was reaped in Check 3
  eq(served.status, 1, 'require without a reachable daemon fails a served verb')
  ok(served.stderr.includes('daemon required'), 'the failure names the requirement')
  const nonServed = cli(we2, ['nonsenseverb'], 'require')
  eq(nonServed.status, 1, 'a non-served verb bypasses require, runs direct, and keeps its usage-error exit')
  ok(nonServed.stdout.includes('webway —'), 'the non-served verb printed usage direct')
  ok(nonServed.stderr.includes('unknown command: nonsenseverb'), 'the direct path names the invalid verb')
  ok(!nonServed.stderr.includes('daemon required'), 'require mode does not misclassify a non-served verb')
})

process.stdout.write('\nwatcher face (W3-4):\n')
// The daemon is now the sole keep-warm path: `run` ALWAYS watches, so a source edit rebuilds in the background and the
// session's per-request stat reload serves the new graph. One observable condition folds the whole chain (debounce
// settle -> spawned build child -> atomic write -> daemon reload). Reuses the W3-2/3 helpers; short trees; kill in finally.
const ww1 = mkTree('ww1')
buildTree(ww1)
const ww1Sock = daemonSockPath(ww1)
const ww1Proc = startRaw(ww1)
try {
  check('watcher: an edit rebuilds and the daemon serves the new graph', () => {
    waitReady(ww1Sock)
    fs.appendFileSync(path.join(ww1, 'src', 'orphan.ts'), '\nexport const late9 = (): number => 1\n')
    // Bounded condition poll: each require-mode probe IS the pacing (a spawnSync, never a bare sleep).
    const deadline = Date.now() + 30000
    let served = false
    while (Date.now() < deadline) {
      if (cli(ww1, ['find', 'late9'], 'require').stdout.includes('src/orphan.ts#late9')) { served = true; break }
    }
    ok(served, 'the daemon served the freshly-built export late9 within 30s')
  })
} finally {
  killDaemon(ww1Proc, ww1Sock)
}

const ww2 = mkTree('ww2')
buildTree(ww2)
const ww2Sock = daemonSockPath(ww2)
const ww2Proc = startRaw(ww2)
try {
  check('out-of-band rebuild picked up per request (no watcher involvement)', () => {
    waitReady(ww2Sock)
    const builtAt0 = JSON.parse(cli(ww2, ['stats', '--json'], 'require').stdout).answer.builtAt
    // A root sidecar is NOT a graph source (the fixture tsconfig globs src|test *.ts), so any watcher wake it triggers
    // no-ops through the manifest arbiter — the test cannot race a watcher rebuild. The ONLY graph change is the explicit
    // out-of-band build below, isolating the daemon's per-request stat reload as the thing under test.
    fs.writeFileSync(path.join(ww2, 'webway.annotations.json'), JSON.stringify({ 'src/core.ts': { owner: 'w3' } }))
    buildTree(ww2)
    const a = cli(ww2, ['stats', '--json'], 'require')
    const b = cli(ww2, ['stats', '--json'], 'off')
    eq(a.stdout, b.stdout, 'the daemon (require) serves byte-identical stats to direct (off) after an out-of-band build')
    ok(JSON.parse(a.stdout).answer.builtAt >= builtAt0, 'the daemon reloaded the NEW graph (builtAt advanced)')
    ok(JSON.parse(b.stdout).answer.builtAt >= builtAt0, 'direct execution reads the NEW graph too')
  })
} finally {
  killDaemon(ww2Proc, ww2Sock)
}

check('watch alias: initial build + socket service through bin', () => {
  const ww3 = mkTree('ww3') // graphless: NO buildTree — the alias must build the initial graph itself
  const ww3Sock = daemonSockPath(ww3)
  // Through bin so the `watch` -> `daemon run` alias mapping is exercised end to end; the in-suite `npm run bundle`
  // (early section) already refreshed dist, so bin runs the current daemon under plain node.
  const proc = spawn(process.execPath, [path.join(TOOL_DIR, 'bin', 'webway.mjs'), 'watch', ww3], { stdio: 'ignore' })
  try {
    const deadline = Date.now() + 30000
    let ready = false
    while (Date.now() < deadline) {
      const answered = daemonReq(ww3Sock, ['stats']).startsWith('{') // spawnSync probe = the pacing, never a bare sleep
      if (answered && fs.existsSync(path.join(ww3, '.webway', 'webway.json'))) { ready = true; break }
    }
    ok(ready, 'the watch alias built the initial graph and served the socket within 30s')
    ok(fs.existsSync(ww3Sock), 'the alias left a live daemon socket')
  } finally {
    // bin wraps the daemon in a blocking spawnSync, so the real daemon is a grandchild with its own pidfile: `daemon
    // stop` reaps it via that pid; killDaemon then confirms the bin wrapper is gone too.
    spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'daemon.ts'), 'stop', ww3], { stdio: 'ignore' })
    killDaemon(proc, ww3Sock)
  }
})

process.stdout.write('\nmcp face (W3-5):\n')
// Fully synchronous: each session spawns the MCP server with a scripted stdin, the server answers in arrival order and
// exits 0 on EOF, so spawnSync captures every response line — no polling, no kill. One built fixture tree, reused.
const mcpSession = (tree: string, messages: unknown[]): Array<Record<string, unknown>> => {
  const input = messages.map((m) => typeof m === 'string' ? m : JSON.stringify(m)).join('\n') + '\n'
  const r = spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'mcp.ts')], { cwd: tree, input, encoding: 'utf8' })
  return r.stdout.split('\n').filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l))
}
const wm1 = mkTree('wm1')
buildTree(wm1)

check('initialize echoes protocolVersion + names webway', () => {
  const res: any[] = mcpSession(wm1, [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } }])
  eq(res[0].id, 1, 'the first response echoes id 1')
  eq(res[0].result.protocolVersion, '2025-06-18', 'initialize echoes the client protocolVersion')
  eq(res[0].result.serverInfo.name, 'webway', 'serverInfo names webway')
  ok(res[0].result.capabilities.tools !== undefined, 'capabilities.tools is present')
})
check('initialized notification is ignored; ping answers', () => {
  const res: any[] = mcpSession(wm1, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'ping' },
  ])
  eq(res.length, 2, 'the notification draws no response — exactly 2 answers')
  eq(res[1].id, 2, 'the second response is the ping (id 2)')
  eq(res[1].result, {}, 'ping result deep-equals {}')
})
check('tools/list includes the bounded context operation with strict object schemas', () => {
  const res: any[] = mcpSession(wm1, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }])
  const tools: any[] = res[0].result.tools
  eq([...tools.map((t) => t.name)].sort(), ['blast', 'context', 'cycles', 'dead', 'deps', 'entries', 'find', 'flows', 'impact', 'node', 'rank', 'stats', 'tests', 'untested'], 'the 14 curated tool names')
  ok(tools.every((t) => typeof t.description === 'string' && t.description.length > 0 && t.inputSchema.type === 'object' && t.inputSchema.additionalProperties === false), 'every entry has a nonempty description + an object schema (additionalProperties false)')
  eq(tools.find((t) => t.name === 'blast').inputSchema.required, ['id'], 'blast requires exactly id')
  eq(tools.find((t) => t.name === 'context').inputSchema.required, ['budgetBytes'], 'context requires the explicit byte budget')
})
check('tools/call entries returns Flow Atlas coverage in the shared envelope', () => {
  const res: any[] = mcpSession(wm1, [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'entries', arguments: {} } }])
  ok(!res[0].result.isError, 'entries call succeeds')
  const env = JSON.parse(res[0].result.content[0].text)
  eq(env.answer.status, 'available', 'the generated overlay is available')
  eq(env.answer.coverage.cli_command.status, 'partial', 'package bin was scanned without claiming all CLI knowledge')
  eq(env.answer.coverage.http_route.status, 'unavailable', 'HTTP route extraction remains explicitly unavailable')
})
check('tools/call blast returns the envelope as text', () => {
  const res: any[] = mcpSession(wm1, [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'blast', arguments: { id: 'src/core.ts' } } }])
  ok(!res[0].result.isError, 'a successful call is not an error result')
  const env = JSON.parse(res[0].result.content[0].text)
  eq(env.v, 1, 'the tool text IS the v1 envelope')
  ok(env.freshness !== undefined && env.freshness !== null, 'the envelope carries freshness (it rides inside the answer, not a banner)')
  eq(env.answer.directCount, 2, 'blast(src/core.ts) has 2 direct dependents (pinned by the fixture)')
})
check('tools/call context is byte-identical to the direct CLI payload', () => {
  const args = ['context', '--id', 'src/core.ts', '--depth', '2', '--budget-bytes', '12000', '--json']
  const direct = cli(wm1, args, 'off')
  eq(direct.status, 0, 'direct context succeeds')
  const res: any[] = mcpSession(wm1, [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'context', arguments: { ids: ['src/core.ts'], depth: 2, budgetBytes: 12000 } } }])
  ok(!res[0].result.isError, 'context MCP call succeeds')
  eq(res[0].result.content[0].text, direct.stdout.trim(), 'MCP transports the exact canonical CLI JSON bytes')
})
check('tools/call context returns compact budget_too_small data, not an RPC error or test list', () => {
  const res: any[] = mcpSession(wm1, [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'context', arguments: { ids: ['src/core.ts'], budgetBytes: 1 } } }])
  ok(!res[0].result.isError, 'budget refusal is a typed context answer')
  const answer = JSON.parse(res[0].result.content[0].text).answer
  eq(answer.status, 'budget_too_small', 'typed status')
  eq(answer.tests.items, undefined, 'MCP refusal carries no unbounded test list')
  ok(answer.withheld.some((row: { section: string }) => row.section === 'tests.items'), 'withheld test count remains machine-readable')
})
check('tools/call enforces additionalProperties false instead of silently dropping typos', () => {
  const res: any[] = mcpSession(wm1, [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'context', arguments: { budgetBytes: 12000, budgetByte: 99 } } }])
  eq(res[0].error.code, -32602, 'unknown argument is an invalid-params error')
  ok(res[0].error.message.includes('unknown argument: budgetByte'), 'error names the typo')
})
check('tools/call context preserves invalid zero values for the CLI validator', () => {
  const res: any[] = mcpSession(wm1, [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'context', arguments: { depth: 0, budgetBytes: 12000 } } }])
  eq(res[0].result.isError, true, 'invalid context depth is a tool error, not silently defaulted')
  ok(res[0].result.content[0].text.includes('--depth must be a positive safe integer'), 'CLI validation message rides through MCP')
})
check('unresolved id -> isError with the pick-list message and exit 2', () => {
  const res: any[] = mcpSession(wm1, [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'blast', arguments: { id: 'zzz-nope' } } }])
  ok(res[0].result.isError === true, 'an unresolved id is an isError result')
  const text: string = res[0].result.content[0].text
  ok(text.includes('No node matches'), 'the pick-list message rides through as text')
  ok(text.includes('(exit 2)'), 'the exit-2 code is named')
})
check('the freshness gate survives the MCP face (exit 3)', () => {
  const gj = path.join(wm1, '.webway', 'webway.json')
  const orig = fs.readFileSync(gj)
  const g = JSON.parse(orig.toString('utf8'))
  g.meta.continuityKey = 'broken-by-test'
  fs.writeFileSync(gj, JSON.stringify(g))
  try {
    const res: any[] = mcpSession(wm1, [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'blast', arguments: { id: 'src/core.ts' } } }])
    ok(res[0].result.isError === true, 'a stale graph refuses through MCP')
    const text: string = res[0].result.content[0].text
    ok(text.includes('Refusing to answer'), 'the stale-graph refusal rides through')
    ok(text.includes('(exit 3)'), 'the exit-3 code is named')
  } finally {
    fs.writeFileSync(gj, orig) // restore the pristine graph bytes regardless of the assertions above
  }
})
check('protocol errors: -32601 / -32700 / -32600', () => {
  const res: any[] = mcpSession(wm1, [
    { jsonrpc: '2.0', id: 1, method: 'nonesuch/method' },
    'not json',
    '[]',
  ])
  const byCode = (code: number): any => res.find((r) => r.error && r.error.code === code)
  ok(byCode(-32601) !== undefined, 'an unknown method with an id yields -32601')
  const parseErr = byCode(-32700)
  ok(parseErr !== undefined && parseErr.id === null, 'a non-JSON line yields -32700 with id null')
  ok(byCode(-32600) !== undefined, 'a JSON array (batch) yields -32600')
})

process.stdout.write('\ndiff + ratchet (W3-6):\n')
// A saved baseline vs the current graph. buildTree the tree, snapshot the graph as base.json, append ONE untested
// exported function, rebuild -> the current graph carries +1 untested. base.json/self.json live at the tree root, not
// under src|test, so they are never graph sources. All diff runs go direct (mode 'off'): diff is not a DAEMON_VERB.
const wf1 = mkTree('wf1')
buildTree(wf1)
fs.copyFileSync(path.join(wf1, '.webway', 'webway.json'), path.join(wf1, 'base.json'))
fs.appendFileSync(path.join(wf1, 'src', 'orphan.ts'), '\nexport const rawNew = (): number => 1\n')
buildTree(wf1)
check('diff reports the regression and names the NEW offender', () => {
  const r = cli(wf1, ['diff', 'base.json'], 'off')
  eq(r.status, 0, 'diff without --ratchet exits 0, got: ' + r.status)
  ok(r.stdout.includes('untested exported functions: 9 -> 10'), 'names the untested delta, got: ' + r.stdout)
  ok(r.stdout.includes('src/orphan.ts#rawNew'), 'the NEW list names the fresh offender')
  ok(r.stdout.includes('RATCHET REGRESSED'), 'the verdict flags the regression')
})
check('diff --ratchet: regression exits 4', () => {
  const r = cli(wf1, ['diff', 'base.json', '--ratchet'], 'off')
  eq(r.status, 4, 'a ratchet regression exits 4, got: ' + r.status)
  ok(r.stdout.includes('RATCHET REGRESSED — untested 9 -> 10'), 'the verdict line names the counts, got: ' + r.stdout)
})
check('diff --ratchet: self-diff holds, exit 0', () => {
  fs.copyFileSync(path.join(wf1, '.webway', 'webway.json'), path.join(wf1, 'self.json'))
  const r = cli(wf1, ['diff', 'self.json', '--ratchet'], 'off')
  eq(r.status, 0, 'diffing the current graph against itself never regresses, got: ' + r.status)
  ok(r.stdout.includes('RATCHET OK'), 'the verdict is OK, got: ' + r.stdout)
})
check('guards: missing file and schema mismatch exit 1', () => {
  const missing = cli(wf1, ['diff', 'nope.json'], 'off')
  eq(missing.status, 1, 'an unreadable baseline exits 1')
  ok(missing.stderr.includes('nope.json'), 'the error names the missing file, got: ' + missing.stderr)
  const bad = JSON.parse(fs.readFileSync(path.join(wf1, 'base.json'), 'utf8'))
  bad.meta.schemaVersion = 6
  fs.writeFileSync(path.join(wf1, 'bad.json'), JSON.stringify(bad))
  const mismatch = cli(wf1, ['diff', 'bad.json'], 'off')
  eq(mismatch.status, 1, 'a cross-schema baseline exits 1')
  ok(mismatch.stderr.includes('schema mismatch'), 'the error flags a schema mismatch, got: ' + mismatch.stderr)
  ok(mismatch.stderr.includes('v6'), 'the error names the baseline schema version')
})
check('diff --json: envelope + ratchet block', () => {
  const r = cli(wf1, ['diff', 'base.json', '--json'], 'off')
  eq(r.status, 0, 'diff --json without --ratchet exits 0')
  const parsed = JSON.parse(r.stdout)
  eq(parsed.v, 1, 'the machine envelope version is 1')
  ok(parsed.freshness, 'the current graph freshness rides the envelope')
  eq(parsed.answer.ratchet.pass, false, 'the ratchet did not pass')
  eq(parsed.answer.ratchet.untested.old, 9, 'baseline untested count')
  eq(parsed.answer.ratchet.untested.new, 10, 'current untested count')
  ok(parsed.answer.newUntested.includes('src/orphan.ts#rawNew'), 'newUntested names the offender')
})
check('diff refuses from a stale current graph (exit 3, empty stdout)', () => {
  const gpath = path.join(wf1, '.webway', 'webway.json')
  const original = fs.readFileSync(gpath, 'utf8')
  const g = JSON.parse(original)
  g.meta.continuityKey = 'broken-by-test'
  fs.writeFileSync(gpath, JSON.stringify(g))
  try {
    const r = cli(wf1, ['diff', 'base.json'], 'off')
    eq(r.status, 3, 'a stale current graph refuses the diff')
    eq(r.stdout, '', 'exit 3 writes nothing to stdout')
    ok(r.stderr.includes('Refusing to answer'), 'the refusal rides stderr')
  } finally {
    fs.writeFileSync(gpath, original) // restore the exact bytes
  }
})

process.stdout.write('\naction pr-report (W3-7):\n')
// The renderer's --render seam takes two envelope files and prints the PR-comment markdown with NO git and NO network,
// so the layout is unit-testable here. Fixtures mirror the real impact/diff emit shapes (verbs.ts) so a render change
// that breaks the live path is caught. All runs are spawn-based against scripts/pr-report.mjs from the repo root.
const w37i = path.join(WORK, 'w37-impact.json')
const w37d = path.join(WORK, 'w37-diff.json')
const w37p = path.join(WORK, 'w37-diff-pass.json')
const impactJson = { v: 1, freshness: { fresh: true }, answer: { mode: 'since abc1234', seeds: ['src/a.ts'], unknown: [], affected: [{ id: 'src/b.ts', depth: 1, importance: 4 }], tests: [{ id: 'test/a.test.ts', depth: 1 }] } }
const diffJson = { v: 1, freshness: { fresh: true }, answer: { base: { edges: { byConfidence: { exact: 10, inferred: 3 } } }, current: { edges: { byConfidence: { exact: 12, inferred: 5 } } }, newUntested: ['src/a.ts#x'], fixedUntested: [], cyclesAdded: [], cyclesRemoved: [], ratchet: { pass: false, untested: { old: 9, new: 10 }, cycles: { old: 1, new: 1 } } } }
fs.writeFileSync(w37i, JSON.stringify(impactJson))
fs.writeFileSync(w37d, JSON.stringify(diffJson))
const renderReport = (iPath: string, dPath: string) => spawnSync(process.execPath, ['scripts/pr-report.mjs', '--render', iPath, dPath], { cwd: TOOL_DIR, encoding: 'utf8' })
check('pr-report --render: regression markdown carries marker, impact, tests, verdict, honesty line', () => {
  const r = renderReport(w37i, w37d)
  eq(r.status, 0, 'the render seam exits 0, got: ' + r.status + ' / ' + r.stderr)
  eq(r.stdout.split('\n')[0], '<!-- webway-report -->', 'line 1 is the idempotent-comment marker')
  ok(r.stdout.includes('src/b.ts'), 'the affected file rides the impact section')
  ok(r.stdout.includes('test/a.test.ts'), 'the test-to-run rides the impact section')
  ok(r.stdout.includes('REGRESSED'), 'the ratchet verdict flags the regression')
  ok(r.stdout.includes('exact') && r.stdout.includes('inferred'), 'the honesty line splits exact vs inferred edges')
})
check('pr-report --render: pass verdict and the skipped variant', () => {
  const passDiff = { v: 1, freshness: { fresh: true }, answer: { base: { edges: { byConfidence: { exact: 10, inferred: 3 } } }, current: { edges: { byConfidence: { exact: 10, inferred: 3 } } }, newUntested: [], fixedUntested: [], cyclesAdded: [], cyclesRemoved: [], ratchet: { pass: true, untested: { old: 9, new: 9 }, cycles: { old: 1, new: 1 } } } }
  fs.writeFileSync(w37p, JSON.stringify(passDiff))
  const passR = renderReport(w37i, w37p)
  eq(passR.status, 0, 'a passing render exits 0')
  ok(passR.stdout.includes('Ratchet: PASS'), 'a non-regressing ratchet renders PASS, got: ' + passR.stdout)
  const skipped = renderReport(w37i, path.join(WORK, 'w37-nope.json'))
  eq(skipped.status, 0, 'a missing diff file still exits 0 (the report is best-effort)')
  ok(skipped.stdout.includes('skipped'), 'a missing base diff renders the ratchet-skipped variant, got: ' + skipped.stdout)
})
check('pr-report --render: a baseline predating the runtime-cycle split renders unknown, never zero', () => {
  // A base graph built before the ratchet carried cycles has NO ratchet.cycles. Reporting 0 -> n there
  // would read as "this PR introduced n cycles"; the honest render is unknown on both sides, and the
  // REGRESSED verdict must drop the cycles clause rather than invent old/new numbers.
  const w37u = path.join(WORK, 'w37-diff-nocycles.json')
  const noCycles = { v: 1, freshness: { fresh: true }, answer: { base: { edges: { byConfidence: { exact: 10, inferred: 3 } } }, current: { edges: { byConfidence: { exact: 12, inferred: 5 } } }, newUntested: ['src/a.ts#x'], fixedUntested: [], cyclesAdded: [], cyclesRemoved: [], ratchet: { pass: false, untested: { old: 9, new: 10 } } } }
  fs.writeFileSync(w37u, JSON.stringify(noCycles))
  const r = renderReport(w37i, w37u)
  eq(r.status, 0, 'a cycle-less baseline still renders, got: ' + r.status + ' / ' + r.stderr)
  ok(r.stdout.includes('| cycles | unknown | unknown |'), 'the cycles row reads unknown on both sides, got: ' + r.stdout)
  ok(!r.stdout.includes('| cycles | 0 | 0 |'), 'a missing cycles baseline is never rendered as zero')
  ok(r.stdout.includes('REGRESSED — untested exported functions 9 -> 10'), 'the untested ratchet still reports its real numbers')
  ok(!r.stdout.includes(', cycles '), 'the REGRESSED line omits the cycles clause when cycles are unknown, got: ' + r.stdout)
})

process.stdout.write('\ndemo staging (W3-8):\n')
// scripts/build-demo.mjs clones a PUBLIC github repo, builds it, and stages a gh-pages landing page; it never pushes.
// Offline: the refusal paths fire before any fetch (bad host / bad scheme / non-URL), and the happy path uses
// --force-i-know with a LOCAL git clone source, so no network is touched. All runs are spawn-based from the repo root.
const runDemo = (args: string[]) => spawnSync(process.execPath, ['scripts/build-demo.mjs', ...args], { cwd: TOOL_DIR, encoding: 'utf8' })
check('demo guard: refuses non-github and non-URL targets (leak guard named)', () => {
  const guardOut = path.join(WORK, 'w38-guard-out')
  fs.rmSync(guardOut, { recursive: true, force: true })
  fs.mkdirSync(guardOut, { recursive: true })
  for (const bad of ['https://gitlab.com/x/y', 'http://github.com/x/y', '/tmp/some-local-dir']) {
    const r = runDemo(['--repo', bad, '--out', guardOut])
    eq(r.status, 1, 'refuses ' + bad + ' with exit 1, got: ' + r.status + ' / ' + r.stderr)
    ok((r.stderr + r.stdout).includes('leak guard') || (r.stderr + r.stdout).includes('refusing'), 'names the leak guard for ' + bad + ', got: ' + r.stderr)
    ok(fs.readdirSync(guardOut).length === 0, 'no staging happened for ' + bad + ' (--out stays empty)')
  }
})
check('demo: --force-i-know clones, builds, and stages offline; push commands printed; staging has no .git', () => {
  const tree = mkTree('wg1')
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'webway', GIT_AUTHOR_EMAIL: 'webway@example.com', GIT_COMMITTER_NAME: 'webway', GIT_COMMITTER_EMAIL: 'webway@example.com' }
  execFileSync('git', ['init', '-b', 'main'], { cwd: tree, stdio: 'pipe', env: gitEnv })
  execFileSync('git', ['add', '-A'], { cwd: tree, stdio: 'pipe', env: gitEnv })
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture'], { cwd: tree, stdio: 'pipe', env: gitEnv }) // throwaway repo; skip the machine's commit-signing config
  const out = path.join(WORK, 'w38-stage')
  fs.rmSync(out, { recursive: true, force: true })
  const r = runDemo(['--repo', tree, '--force-i-know', '--out', out])
  eq(r.status, 0, 'the offline force build exits 0, got: ' + r.status + ' / ' + r.stderr)
  ok(fs.existsSync(path.join(out, 'webway.html')), 'the built viewer was staged')
  ok(fs.existsSync(path.join(out, 'index.html')), 'the landing page was staged')
  ok(fs.existsSync(path.join(out, 'HERO-PLACEHOLDER.txt')), 'the hero placeholder was staged')
  const index = fs.readFileSync(path.join(out, 'index.html'), 'utf8')
  ok(index.includes('webway.html'), 'index.html links to the viewer')
  ok(index.includes('github.com'), 'index.html links to the repo')
  ok(r.stdout.includes('git push -f origin gh-pages'), 'the manual push block is printed, got: ' + r.stdout)
  ok(!fs.existsSync(path.join(out, '.git')), 'the script never git-inits the staging dir')
})

process.stdout.write('\naudit blocker fixes (W3-10):\n')
// B1 (natural-exit stream drain): the fixture answers are tiny, so truncation is only observable on an answer past the
// ~64 KiB pipe buffer. One shared big tree — ~400 files with ~120-char basenames — makes `find pipe-drain --json` answer
// well past it (the fixture tsconfig already globs src/**/*.ts, so the files are auto-included); a truncating
// process.exit fails JSON.parse on every face. Built once, reused by the direct / daemon / MCP arms; kill in finally.
const FLOOD = 400
const floodFiles: Record<string, string> = {}
for (let i = 0; i < FLOOD; i++) floodFiles['src/pipe-drain-' + 'x'.repeat(100) + i + '.ts'] = 'export const c' + i + ' = 1\n'
const pd = mkTree('pd1', floodFiles)
buildTree(pd)
const pdSock = daemonSockPath(pd)
let directFind = '' // captured by the direct arm, reused by the daemon arm for the byte-length-equal lock

check('B1 direct: a piped --json answer past the pipe buffer drains whole (exit 0, JSON parses)', () => {
  // execFileSync pipes stdout and throws on a nonzero exit, so a clean return IS the exit-0 proof.
  directFind = execFileSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'find', 'pipe-drain', '--json'],
    { cwd: pd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WEBWAY_DAEMON: 'off' } }) // capture stderr so the banner never leaks into the suite log
  ok(directFind.length > 70000, 'the piped answer exceeds the pipe buffer intact (' + directFind.length + ' bytes; process.exit truncates near 65536)')
  ok(JSON.parse(directFind).answer.length >= FLOOD, 'the whole JSON parses — a truncated pipe would fail here')
})
check('B1 daemon: the socket-served answer drains whole and byte-matches the direct answer', () => {
  const proc = startRaw(pd)
  try {
    waitReady(pdSock)
    const r = cli(pd, ['find', 'pipe-drain', '--json'], 'require') // require -> served by the daemon (find is a DAEMON_VERB)
    eq(r.status, 0, 'the daemon-served find exits 0')
    ok(r.stdout.length > 70000, 'the socket answer also drains past the pipe buffer (' + r.stdout.length + ' bytes)')
    ok(JSON.parse(r.stdout).answer.length >= FLOOD, 'the daemon-served JSON parses whole')
    eq(r.stdout.length, directFind.length, 'the daemon answer is byte-length-identical to the direct answer')
  } finally {
    killDaemon(proc, pdSock)
  }
})
check('B1 MCP: a scripted tools/call find answer past the pipe buffer survives the EOF exit', () => {
  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'find', arguments: { q: 'pipe-drain' } } }),
  ].join('\n') + '\n'
  const r = spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'mcp.ts')], { cwd: pd, input, encoding: 'utf8' })
  eq(r.status, 0, 'the MCP session exits 0 on stdin EOF')
  const lines = r.stdout.split('\n').filter((l) => l.trim().startsWith('{'))
  const callLine = lines[lines.length - 1] ?? '' // the big tools/call response is the last line
  ok(callLine.length > 70000, 'the tools/call response line drained past the pipe buffer (' + callLine.length + ' bytes)')
  const parsed = JSON.parse(callLine) // a truncated line would throw here
  eq(parsed.id, 2, 'the big line is the find call response')
  ok(JSON.parse(parsed.result.content[0].text).answer.length >= FLOOD, 'the envelope inside carries every match')
})

// B2 (client response-shape validation): a same-uid peer answering a JSON line WITHOUT stdout/stderr/exit must not make
// the entry write undefined and crash — it is a contact anomaly (D3): one hint, answer directly. Reuses the W3-3
// garbage-server pattern (bounded readiness poll, cheap spawn = pacing), but the line is shape-invalid and kept open.
const ws1 = mkTree('ws1')
buildTree(ws1)
const ws1Sock = daemonSockPath(ws1)
const WRONG_SHAPE_SRC = [
  "const net = require('node:net')",
  "const line = JSON.stringify({ v: 1, version: process.argv[2] }) + '\\n'", // parseable JSON, but no stdout/stderr/exit
  "const srv = net.createServer((s) => { try { s.write(line) } catch {} })", // answers one line, keeps the connection open
  'srv.listen(process.argv[1])',
].join('\n')
check('B2 wrong-shape server: a shape-invalid response -> direct answer + exactly one hint (no stack trace)', () => {
  const fake = spawn(process.execPath, ['-e', WRONG_SHAPE_SRC, ws1Sock, VERSION], { stdio: 'ignore' })
  try {
    for (let i = 0; i < 100 && !fs.existsSync(ws1Sock); i++) spawnSync(process.execPath, ['-e', '']) // bounded readiness poll
    ok(fs.existsSync(ws1Sock), 'the wrong-shape server bound its socket')
    const auto = cliAuto(ws1, ['stats'])
    const off = cli(ws1, ['stats'], 'off')
    eq(auto.status, 0, 'a wrong-shape response never crashes the CLI — it answers directly, exit 0')
    eq(auto.stdout, off.stdout, 'the direct answer is byte-identical (no undefined write, no stack trace)')
    ok(auto.stderr.includes(off.stderr), 'the direct banner survives beneath the hint')
    eq(auto.stderr.split('answered directly').length - 1, 1, 'exactly one contact-class hint, not zero and not two')
  } finally {
    try { fake.kill('SIGKILL') } catch { /* already gone */ }
  }
})

process.stdout.write('\ntype-only cycle split (0.6.0 O1):\n')
// Two planted cycle pairs on top of the pristine fixture: tycle-a <-> tycle-b closes only through an `import type`
// back-edge (full SCC, no runtime SCC — benign); vcycle-c <-> vcycle-d closes on value edges (a real runtime cycle).
// The fixture's own loop-a/loop-b value pair must appear in BOTH lists — the split must never hide a real cycle.
const toTree = mkTree('typeonly', {
  'src/tycle-a.ts': "import type { TB } from './tycle-b'\nexport type TA = { b: TB }\nexport const tav = 1\n",
  'src/tycle-b.ts': "import { tav } from './tycle-a'\nexport type TB = { n: number }\nexport const tbv = tav\n",
  'src/vcycle-c.ts': "import { dv } from './vcycle-d'\nexport const cv: number = dv\n",
  'src/vcycle-d.ts': "import { cv } from './vcycle-c'\nexport const dv: number = 1\nexport const useC = (): number => cv\n",
})
buildTree(toTree)
const toGraph = readGraph(path.join(toTree, '.webway'))
const sortCycles = (cs: string[][]): string[][] => cs.map((c) => [...c].sort()).sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1))

check('O1 meta: cycles holds all three SCCs, runtimeCycles exactly the two value SCCs', () => {
  eq(sortCycles(toGraph.meta.cycles as string[][]), sortCycles([['src/loop-a.ts', 'src/loop-b.ts'], ['src/tycle-a.ts', 'src/tycle-b.ts'], ['src/vcycle-c.ts', 'src/vcycle-d.ts']]), 'full-graph SCCs')
  eq(sortCycles(toGraph.meta.runtimeCycles as string[][]), sortCycles([['src/loop-a.ts', 'src/loop-b.ts'], ['src/vcycle-c.ts', 'src/vcycle-d.ts']]), 'runtime SCCs (type-only pair dissolved)')
})
check('O1 cycles verb: json splits { runtime, typeOnlyClosed }; text names both tiers', () => {
  const r = runQuery(['cycles', '--json'], new GraphSession(toTree))
  eq(r.exit, 0, 'cycles exits 0')
  const a = JSON.parse(r.stdout).answer as { runtime: string[][]; typeOnlyClosed: string[][] }
  eq(a.runtime.length, 2, 'two runtime cycles')
  eq(sortCycles(a.typeOnlyClosed), sortCycles([['src/tycle-a.ts', 'src/tycle-b.ts']]), 'the type-closed pair is the one benign cycle')
  const t = runQuery(['cycles'], new GraphSession(toTree))
  ok(t.stdout.includes('DEPENDENCY CYCLES — runtime (value edges): 2'), 'text headline is the runtime count, got: ' + t.stdout)
  ok(t.stdout.includes('TYPE-ONLY CLOSED (compile-time only, no runtime hazard): 1'), 'text names the benign tier')
})
check('O1 stats: cycles = runtime count, typeOnlyClosedCycles surfaced', () => {
  const a = JSON.parse(runQuery(['stats', '--json'], new GraphSession(toTree)).stdout).answer as { cycles: number; typeOnlyClosedCycles: number }
  eq(a.cycles, 2, 'stats cycles = runtime')
  eq(a.typeOnlyClosedCycles, 1, 'stats typeOnlyClosedCycles')
})
check('O1 ratchet gates on runtime cycles; self-diff passes with the split visible', () => {
  const basePath = path.join(WORK, 'o1-base.json')
  fs.writeFileSync(basePath, JSON.stringify(toGraph))
  const r = runQuery(['diff', basePath, '--json'], new GraphSession(toTree))
  eq(r.exit, 0, 'self-diff exits 0')
  const a = JSON.parse(r.stdout).answer as { ratchet: { pass: boolean; cycles: { old: number; new: number }; cyclesTypeOnlyClosed: { old: number; new: number }; baselineUnsplit: boolean } }
  ok(a.ratchet.pass, 'self-diff ratchet passes')
  eq(a.ratchet.cycles, { old: 2, new: 2 }, 'ratchet compares RUNTIME counts')
  eq(a.ratchet.cyclesTypeOnlyClosed, { old: 1, new: 1 }, 'benign counts surfaced separately')
  eq(a.ratchet.baselineUnsplit, false, 'a split baseline is recognized')
})
check('O1 unsplit baseline gates LIKE-FOR-LIKE (full vs full) and says so', () => {
  const oldStyle = JSON.parse(JSON.stringify(toGraph)) as { meta: Record<string, unknown> }
  delete oldStyle.meta.runtimeCycles
  const basePath = path.join(WORK, 'o1-base-unsplit.json')
  fs.writeFileSync(basePath, JSON.stringify(oldStyle))
  const rj = runQuery(['diff', basePath, '--json'], new GraphSession(toTree))
  const a = JSON.parse(rj.stdout).answer as { ratchet: { pass: boolean; cycles: { old: number; new: number }; baselineUnsplit: boolean } }
  eq(a.ratchet.baselineUnsplit, true, 'unsplit baseline flagged')
  eq(a.ratchet.cycles, { old: 3, new: 3 }, 'gated full-vs-full: pre-split semantics for the transition diff')
  ok(a.ratchet.pass, 'an unchanged tree never regresses across the upgrade')
  const rt = runQuery(['diff', basePath], new GraphSession(toTree))
  ok(rt.stdout.includes('gated full-vs-full'), 'text names the like-for-like gate, got: ' + rt.stdout)
})
check('O1 merge topology: type-only bridges merging value cycles must not false-block the upgrade diff', () => {
  // Fleet-found defect: full SCC {a,b,c,d} = 1 entry, runtime = 2 ({a,b},{c,d}) — the naive runtime-vs-full
  // fallback read 1 -> 2 as a regression and exited 4 on an UNCHANGED tree. Like-for-like gates 1 -> 1.
  const brTree = mkTree('bridged', {
    'src/ba.ts': "import { bbv } from './bb'\nexport const bav: number = bbv\n",
    'src/bb.ts': "import { bav } from './ba'\nimport type { TC } from './bc'\nexport const bbv: number = 1\nexport type TB = { c: TC }\nexport const useA = (): number => bav\n",
    'src/bc.ts': "import { bdv } from './bd'\nexport const bcv: number = bdv\nexport type TC = { n: number }\n",
    'src/bd.ts': "import { bcv } from './bd-helper'\nimport type { TB } from './bb'\nexport const bdv: number = 1\nexport type TD = { b: TB }\nexport const useC = (): number => bcv\n",
    'src/bd-helper.ts': "import { bcv as inner } from './bc'\nexport const bcv: number = inner\n",
  })
  buildTree(brTree)
  const brGraph = readGraph(path.join(brTree, '.webway'))
  const unsplit = JSON.parse(JSON.stringify(brGraph)) as { meta: Record<string, unknown> }
  delete unsplit.meta.runtimeCycles
  const basePath = path.join(WORK, 'o1-bridged-base.json')
  fs.writeFileSync(basePath, JSON.stringify(unsplit))
  const r = runQuery(['diff', basePath, '--ratchet', '--json'], new GraphSession(brTree))
  eq(r.exit, 0, 'an unchanged tree must never exit 4 across the 0.5.0 -> 0.6.0 baseline transition, stderr: ' + r.stderr)
  const a = JSON.parse(r.stdout).answer as { ratchet: { pass: boolean; cycles: { old: number; new: number } } }
  ok(a.ratchet.pass, 'like-for-like passes')
  eq(a.ratchet.cycles.old, a.ratchet.cycles.new, 'full-vs-full counts are equal on an unchanged tree')
})
check('O1 malformed runtimeCycles in a baseline degrades to the unsplit gate, never a TypeError', () => {
  const junk = JSON.parse(JSON.stringify(toGraph)) as { meta: Record<string, unknown> }
  junk.meta.runtimeCycles = 'hello'
  const basePath = path.join(WORK, 'o1-junk-base.json')
  fs.writeFileSync(basePath, JSON.stringify(junk))
  const r = runQuery(['diff', basePath, '--json'], new GraphSession(toTree))
  eq(r.exit, 0, 'no crash on junk, stderr: ' + r.stderr)
  const a = JSON.parse(r.stdout).answer as { ratchet: { pass: boolean; baselineUnsplit: boolean } }
  eq(a.ratchet.baselineUnsplit, true, 'junk reads as unsplit')
  ok(a.ratchet.pass, 'and gates like-for-like')
})
check('O1 warm == cold with runtimeCycles in the graph (byte-identity survives the second SCC pass)', () => {
  warmVsCold(toTree, 'o1-typeonly')
})

process.stdout.write('\nrank verb (0.6.0 O2):\n')
// A real two-commit git repo over a fixture copy. Build happens at the BASE commit, then core.ts changes and a
// brand-new file arrives in the second commit: rank --since must rank the in-graph change and surface the unseen
// file as NOT IN GRAPH — never silently drop it. The bad-ref row proves the lifted changedSet kept impact's taxonomy.
const rkTree = mkTree('rank')
const rkGitEnv = { ...process.env, GIT_AUTHOR_NAME: 'webway', GIT_AUTHOR_EMAIL: 'webway@example.com', GIT_COMMITTER_NAME: 'webway', GIT_COMMITTER_EMAIL: 'webway@example.com' }
const rkGit = (args: string[]): void => { execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: rkTree, stdio: 'pipe', env: rkGitEnv }) }
rkGit(['init', '-b', 'main'])
rkGit(['add', '-A'])
rkGit(['commit', '-m', 'base'])
buildTree(rkTree) // graph pinned at the base commit
fs.appendFileSync(path.join(rkTree, 'src/core.ts'), '\nexport const rankProbe = 1\n')
fs.writeFileSync(path.join(rkTree, 'src/rank-fresh.ts'), 'export const freshRank = 1\n')
rkGit(['add', '-A'])
rkGit(['commit', '-m', 'probe'])

check('O2 rank --since: the in-graph change ranked with node-equal importance; the unseen file surfaced', () => {
  const r = runQuery(['rank', '--since', 'HEAD~1', '--json'], new GraphSession(rkTree))
  eq(r.exit, 0, 'rank exits 0, stderr: ' + r.stderr)
  const a = JSON.parse(r.stdout).answer as { mode: string; ranked: Array<{ id: string; importance: number; tested: boolean }>; notInGraph: string[] }
  eq(a.mode, 'since HEAD~1', 'mode names the ref')
  eq(a.ranked.map((x) => x.id), ['src/core.ts'], 'the in-graph changed file is ranked')
  const rkIx = core.indexGraph(readGraph(path.join(rkTree, '.webway')))
  eq(a.ranked[0]!.importance, core.importance(rkIx, 'src/core.ts'), 'rank importance equals importance()')
  eq(a.ranked[0]!.tested, true, 'core.ts is file-tested in the fixture')
  eq(a.notInGraph, ['src/rank-fresh.ts'], 'the post-build file lands in notInGraph, not dropped')
})
check('context --since reuses the complete diff scope and keeps unseen files explicit', () => {
  const r = runQuery(['context', '--since', 'HEAD~1', '--budget-bytes', '100000', '--json'], new GraphSession(rkTree))
  eq(r.exit, 0, 'context since exits 0, stderr: ' + r.stderr)
  const a = JSON.parse(r.stdout).answer
  eq(a.scope.mode, 'since HEAD~1', 'mode names the ref')
  ok(a.scope.seeds.some((seed: { id: string }) => seed.id === 'src/core.ts'), 'known changed file is a seed')
  eq(a.scope.unknown, ['src/rank-fresh.ts'], 'new file is explicit instead of silently dropped')
})
check('context --since verifies option-shaped refs before git diff', () => {
  const r = runQuery(['context', '--since', '-R', '--budget-bytes', '100000'], new GraphSession(rkTree))
  eq(r.exit, 1, 'option-shaped unknown ref exits 1 instead of becoming a git option')
  ok(r.stderr.includes('unknown git ref: -R'), 'error names the untrusted ref')
})
check('O2 rank text face: headline, tested column, NOT IN GRAPH row, discipline line', () => {
  const r = runQuery(['rank', '--since', 'HEAD~1'], new GraphSession(rkTree))
  ok(r.stdout.includes('RANK (since HEAD~1): 1 changed source files in graph'), 'headline, got: ' + r.stdout)
  ok(r.stdout.includes('tested') && r.stdout.includes('src/core.ts'), 'row carries tested + id')
  ok(r.stdout.includes('NOT IN GRAPH') && r.stdout.includes('src/rank-fresh.ts'), 'not-in-graph surfaced')
  ok(r.stdout.includes('Deep-read high-importance UNTESTED first'), 'the reading-order hint rides the output')
})
check('O2 machine face: empty change set still emits the json envelope (rank + impact), never bare text', () => {
  // vs HEAD the rkTree is clean (both edits are committed): the empty path must stay machine-parseable —
  // review JSON.parses it and MCP wraps it expecting the envelope.
  const r = JSON.parse(runQuery(['rank', '--since', 'HEAD', '--json'], new GraphSession(rkTree)).stdout) as { answer: { mode: string; ranked: unknown[]; notInGraph: unknown[] } }
  eq(r.answer.ranked, [], 'rank empty envelope')
  eq(r.answer.mode, 'since HEAD', 'rank empty mode')
  const i = JSON.parse(runQuery(['impact', '--since', 'HEAD', '--json'], new GraphSession(rkTree)).stdout) as { answer: { seeds: unknown[]; affected: unknown[]; tests: unknown[] } }
  eq(i.answer.seeds, [], 'impact empty envelope')
})
check('O2 rank --since <bad-ref> keeps the impact error taxonomy (unknown ref, exit 1)', () => {
  const r = runQuery(['rank', '--since', 'definitely-not-a-ref'], new GraphSession(rkTree))
  eq(r.exit, 1, 'exit 1')
  ok(r.stderr.includes('unknown git ref: definitely-not-a-ref'), 'stderr names the ref, got: ' + r.stderr)
})

process.stdout.write('\ndead --preset next (0.6.0 O3):\n')
// A Next-shaped tree: App Router convention files, a pages/ file, root middleware — plus lib/app/helper.ts, the
// guard that only FIRST-SEGMENT app/ dirs are convention (a helper under lib/app must stay a candidate). The
// package.json is overwritten with no entrypoint fields, mirroring the field repo where dead over-claimed 37/51.
const nxTree = mkTree('nextpreset', {
  'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', target: 'es2020', strict: false, noEmit: true, skipLibCheck: true }, include: ['src/**/*.ts', 'test/**/*.ts', 'app/**/*.ts', 'pages/**/*.ts', 'lib/**/*.ts', '*.ts'] }),
  'package.json': JSON.stringify({ name: 'next-fixture', private: true }),
  'app/x/route.ts': 'export const GET = (): number => 1\n',
  'app/x/page.ts': "export const dynamic = 'force-static'\nexport const revalidate = 60\n",
  'pages/old.ts': 'export const getStaticProps = (): number => 1\n',
  'middleware.ts': 'export const middleware = (): number => 1\n',
  'lib/app/helper.ts': 'export const trulyDead = (): number => 1\n',
})
buildTree(nxTree)
type DeadAnswer = { candidates: Array<{ id: string }>; presetExcluded: string[]; preset: string | null; caveats: string[] }
const deadIds = (a: DeadAnswer): string[] => a.candidates.map((c) => c.id)

check('O3 without preset: convention exports are honest candidates (the baseline over-claim)', () => {
  const a = JSON.parse(runQuery(['dead', '--json'], new GraphSession(nxTree)).stdout).answer as DeadAnswer
  for (const id of ['app/x/route.ts#GET', 'app/x/page.ts#dynamic', 'pages/old.ts#getStaticProps', 'middleware.ts#middleware', 'lib/app/helper.ts#trulyDead']) ok(deadIds(a).includes(id), 'baseline candidate missing: ' + id)
  eq(a.preset, null, 'no preset active')
  eq(a.presetExcluded, [], 'nothing preset-excluded')
})
check('O3 --preset next: convention files excluded, lib/app guard survives, caveat present', () => {
  const r = runQuery(['dead', '--preset', 'next', '--json'], new GraphSession(nxTree))
  eq(r.exit, 0, 'exit 0, stderr: ' + r.stderr)
  const a = JSON.parse(r.stdout).answer as DeadAnswer
  // EXACT set, not inclusion: an over-excluding preset (eating non-convention ids) must fail here.
  eq([...a.presetExcluded].sort(), ['app/x/page.ts#dynamic', 'app/x/page.ts#revalidate', 'app/x/route.ts#GET', 'middleware.ts#middleware', 'pages/old.ts#getStaticProps'], 'the preset excludes EXACTLY the convention exports')
  ok(deadIds(a).includes('lib/app/helper.ts#trulyDead'), 'lib/app/helper.ts stays a candidate — non-first-segment app/ is not convention')
  ok(!deadIds(a).includes('app/x/route.ts#GET'), 'excluded ids leave the candidate list')
  eq(a.preset, 'next', 'preset echoed')
  ok(a.caveats.some((c) => c.includes('genuinely dead helper inside one is not reported')), 'the wholesale-exclusion caveat rides along')
})
check('O3 text face names the convention bucket', () => {
  const r = runQuery(['dead', '--preset', 'next'], new GraphSession(nxTree))
  ok(r.stdout.includes('framework convention (next)'), 'EXCLUDED line names the preset bucket, got: ' + r.stdout)
  ok(r.stdout.includes('app/x/route.ts#GET (framework convention)'), 'excluded ids listed with the label')
})
check('O3 flag errors: missing value and unknown preset both exit 1 with guidance', () => {
  const miss = runQuery(['dead', '--preset'], new GraphSession(nxTree))
  eq(miss.exit, 1, 'missing value exits 1')
  ok(miss.stderr.includes('needs a preset name (available: next)'), 'names the available preset, got: ' + miss.stderr)
  const bogus = runQuery(['dead', '--preset', 'bogus'], new GraphSession(nxTree))
  eq(bogus.exit, 1, 'unknown preset exits 1')
  ok(bogus.stderr.includes('unknown preset: bogus (available: next)'), 'names the bad preset, got: ' + bogus.stderr)
})

process.stdout.write('\nreview evidence bundle (0.6.0 O5):\n')
// review composes rank/diff/dead/untested through runQuery and writes the artifact pairs — run through the real
// CLI entry (spawn) so the query.ts dispatch line is exercised too. rkTree already carries the two-commit
// history; the env probe is appended post-build (the scan reads CURRENT tree bytes of changed files).
fs.appendFileSync(path.join(rkTree, 'src/core.ts'), '\nexport const probeEnv = process.env.WEBWAY_TEST_PROBE\n')
const rvBase = path.join(WORK, 'o5-base.json')
fs.copyFileSync(path.join(rkTree, '.webway', 'webway.json'), rvBase)
const rvOut = path.join(WORK, 'o5-evidence')

check('O5 review writes the full bundle: 11 artifacts, verdict + discipline in INDEX, env probe inventoried', () => {
  const r = spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'review', '--base', rvBase, '--since', 'HEAD~1', '--out', rvOut], { cwd: rkTree, encoding: 'utf8' })
  eq(r.status, 0, 'review exits 0, stderr: ' + r.stderr)
  for (const f of ['rank.json', 'rank.md', 'ratchet.json', 'ratchet.md', 'dead.json', 'dead.md', 'untested-changed.json', 'untested-changed.md', 'env-reads.json', 'env-reads.md', 'INDEX.md']) ok(fs.existsSync(path.join(rvOut, f)), 'missing artifact: ' + f)
  const index = fs.readFileSync(path.join(rvOut, 'INDEX.md'), 'utf8')
  ok(index.includes('Tool discipline'), 'INDEX carries the measured usage rules')
  ok(index.includes('RATCHET PASS'), 'INDEX pins the verdict VALUE (a self-baseline must pass), got: ' + index.split('\n')[3])
  const rankJson = JSON.parse(fs.readFileSync(path.join(rvOut, 'rank.json'), 'utf8')) as { answer: { ranked: Array<{ id: string }> } }
  ok(rankJson.answer.ranked.some((x) => x.id === 'src/core.ts'), 'rank artifact carries the changed file')
  const env = JSON.parse(fs.readFileSync(path.join(rvOut, 'env-reads.json'), 'utf8')) as { answer: Array<{ name: string; files: string[] }> }
  ok(env.answer.some((e) => e.name === 'WEBWAY_TEST_PROBE' && e.files.includes('src/core.ts')), 'the planted env read is inventoried, got: ' + JSON.stringify(env.answer))
  const uc = JSON.parse(fs.readFileSync(path.join(rvOut, 'untested-changed.json'), 'utf8')) as { answer: { none: string[]; fileOnlyImport: string[] } }
  for (const id of [...uc.answer.none, ...uc.answer.fileOnlyImport]) ok(id.startsWith('src/core.ts') || id.startsWith('src/rank-fresh.ts'), 'untested×changed stays inside the changed set, leaked: ' + id)
})
check('O5 review without required flags exits 1 with usage', () => {
  const r = spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'review', '--since', 'HEAD~1'], { cwd: rkTree, encoding: 'utf8' })
  eq(r.status, 1, 'exit 1, got ' + r.status)
  ok(r.stderr.includes('review needs --base'), 'usage line, got: ' + r.stderr)
})
check('O5 review treats missing cycle metadata as unknown instead of crashing or inventing zero', () => {
  const base = JSON.parse(fs.readFileSync(rvBase, 'utf8')) as { meta: Record<string, unknown> }
  delete base.meta.cycles
  delete base.meta.runtimeCycles
  const noCycles = path.join(WORK, 'o5-base-no-cycles.json')
  fs.writeFileSync(noCycles, JSON.stringify(base))
  const out = path.join(WORK, 'o5-evidence-no-cycles')
  const r = spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'review', '--base', noCycles, '--since', 'HEAD~1', '--out', out], { cwd: rkTree, encoding: 'utf8' })
  eq(r.status, 0, 'review exits 0 when the cycle ratchet arm is unknowable, stderr: ' + r.stderr)
  const index = fs.readFileSync(path.join(out, 'INDEX.md'), 'utf8')
  ok(index.includes('cycles skipped/unknown'), 'INDEX preserves unknown cycle knowledge, got: ' + index.split('\n')[3])
  const ratchet = JSON.parse(fs.readFileSync(path.join(out, 'ratchet.json'), 'utf8')) as { answer: { ratchet: { cycles: unknown; cyclesTypeOnlyClosed: unknown } } }
  eq(ratchet.answer.ratchet.cycles, null, 'runtime cycle delta stays null')
  eq(ratchet.answer.ratchet.cyclesTypeOnlyClosed, null, 'type-only cycle delta stays null')
})
process.stdout.write('\nforeign-extractor contract (language track):\n')
// The conformance-kit seed: a hand-authored graph over a fake PYTHON tree — no tsconfig anywhere — proving the
// reader stack is language-agnostic end to end: root resolution finds the graph, validate accepts it, the verbs
// answer over it, manifest LAGS stays live byte-based, and the schema check still refuses like a gate should.
const pyTree = path.join(WORK, 'py-foreign')
fs.mkdirSync(path.join(pyTree, 'pkg'), { recursive: true })
fs.mkdirSync(path.join(pyTree, 'tests'), { recursive: true })
fs.mkdirSync(path.join(pyTree, '.webway'), { recursive: true })
fs.writeFileSync(path.join(pyTree, 'pkg/util.py'), 'def helper():\n    return 1\n')
fs.writeFileSync(path.join(pyTree, 'pkg/app.py'), 'from . import util\n\ndef main():\n    return util.helper()\n')
fs.writeFileSync(path.join(pyTree, 'tests/test_app.py'), 'from pkg import app\n\ndef test_main():\n    assert app.main() == 1\n')
const pyNode = (id: string, kind: string, extra: Record<string, unknown>): Record<string, unknown> => {
  const hash = id.lastIndexOf('#')
  const file = hash >= 0 ? id.slice(0, hash) : id
  const name = hash >= 0 ? id.slice(hash + 1) : id.slice(id.lastIndexOf('/') + 1)
  const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : ''
  return { id, kind, name, file, dir, module: dir, line: 1, exported: false, isTest: false, tested: false, testedHow: 'none', ...extra }
}
const pyGraph = {
  meta: {
    root: pyTree,
    schemaVersion: 7,
    builtAt: '2026-07-06T00:00:00.000Z',
    note: 'hand-authored conformance fixture: imports + file tests exact, calls inferred (SPEC.md seed)',
    extractor: { name: 'hand-python', version: '0.0.1', sourceExts: ['.py'] },
    manifest: buildManifest(pyTree, ['pkg/app.py', 'pkg/util.py', 'tests/test_app.py']),
    cycles: [],
    runtimeCycles: [],
  },
  nodes: [
    pyNode('pkg/app.py', 'file', { tested: true, testedHow: 'file' }),
    pyNode('pkg/app.py#main', 'function', { line: 3, exported: true, tested: true, testedHow: 'file' }),
    pyNode('pkg/util.py', 'file', {}),
    pyNode('pkg/util.py#helper', 'function', { exported: true }),
    pyNode('tests/test_app.py', 'test', { isTest: true }),
  ],
  edges: [
    { from: 'pkg/app.py', to: 'pkg/util.py', kind: 'imports', confidence: 'exact' },
    { from: 'pkg/app.py#main', to: 'pkg/util.py#helper', kind: 'calls', confidence: 'inferred' },
    { from: 'tests/test_app.py', to: 'pkg/app.py', kind: 'tests', confidence: 'exact' },
  ],
  adjacency: {
    'pkg/app.py': { dependsOn: ['pkg/util.py'], dependedOnBy: ['tests/test_app.py'] },
    'pkg/app.py#main': { dependsOn: ['pkg/util.py#helper'], dependedOnBy: [] },
    'pkg/util.py': { dependsOn: [], dependedOnBy: ['pkg/app.py'] },
    'pkg/util.py#helper': { dependsOn: [], dependedOnBy: ['pkg/app.py#main'] },
    'tests/test_app.py': { dependsOn: ['pkg/app.py'], dependedOnBy: [] },
  },
}
const pyGraphPath = path.join(pyTree, '.webway', 'webway.json')
fs.writeFileSync(pyGraphPath, JSON.stringify(pyGraph))
const pyCli = (args: string[], cwd: string) => spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), ...args], { cwd, encoding: 'utf8' })

check('F1 validate accepts the hand-authored foreign graph (standalone, run from a neutral dir)', () => {
  const r = pyCli(['validate', pyGraphPath, '--json'], WORK) // WORK has no tsconfig and no graph — validate needs neither
  eq(r.status, 0, 'exit 0, stderr: ' + r.stderr)
  const a = JSON.parse(r.stdout).answer as { ok: boolean; errors: string[]; warns: string[] }
  eq(a.errors, [], 'zero conformance errors')
  ok(a.ok, 'CONFORMING')
})
check('F2 the verbs answer over a Python graph from inside a tsconfig-less tree', () => {
  const s = pyCli(['stats', '--json'], pyTree)
  eq(s.status, 0, 'stats exits 0, stderr: ' + s.stderr)
  ok(s.stderr.includes('# webway fresh') && s.stderr.includes('extractor-owned: hand-python@0.0.1'), 'banner names the producer, got: ' + s.stderr)
  eq(JSON.parse(s.stdout).answer.schemaVersion, 7, 'stats reads the graph')
  const b = pyCli(['blast', 'helper', '--json'], pyTree)
  const blastAns = JSON.parse(b.stdout).answer as { direct: Array<{ id: string; confidence?: string }>; directCount: number }
  eq(blastAns.direct.map((d) => d.id), ['pkg/app.py#main'], 'blast walks the python calls edge')
  const u = pyCli(['untested', '--json'], pyTree)
  const uAns = JSON.parse(u.stdout).answer as { none: string[]; fileOnlyImport: string[] }
  eq(uAns.none, ['pkg/util.py#helper'], 'untested none-tier over python nodes')
  eq(uAns.fileOnlyImport, ['pkg/app.py#main'], 'file-incidental tier over python nodes')
})
check('F3 manifest LAGS stays live for a foreign graph (byte-based, language-agnostic)', () => {
  fs.appendFileSync(path.join(pyTree, 'pkg/util.py'), '\n# drift\n')
  const r = pyCli(['stats'], pyTree)
  eq(r.status, 0, 'LAGS warns, never refuses (continuity is the producer’s)')
  ok(r.stderr.includes('LAGS') && r.stderr.includes('pkg/util.py'), 'LAGS names the drifted file, got: ' + r.stderr)
  ok(r.stderr.includes('re-run the producing extractor (hand-python@0.0.1)'), 'refresh advice points at the producer, got: ' + r.stderr)
})
check('F4 a foreign graph on the wrong contract version is refused (exit 3)', () => {
  const old = JSON.parse(fs.readFileSync(pyGraphPath, 'utf8')) as { meta: Record<string, unknown> }
  old.meta.schemaVersion = 6
  const p6 = path.join(pyTree, '.webway', 'webway-v6.json')
  fs.writeFileSync(p6, JSON.stringify(old)) // separate file: swap in, assert, swap back
  const orig = fs.readFileSync(pyGraphPath, 'utf8')
  fs.writeFileSync(pyGraphPath, JSON.stringify(old))
  const r = pyCli(['blast', 'helper'], pyTree)
  eq(r.status, 3, 'refused')
  ok(r.stderr.includes('graph schema v6') && r.stderr.includes('extractor-owned graph: hand-python@0.0.1'), 'refusal names version + producer, got: ' + r.stderr)
  fs.writeFileSync(pyGraphPath, orig)
})
check('F5 validate catches lying graphs: ghost edge, tested lie, duplicate id — and only warns on unsorted', () => {
  const base = JSON.parse(fs.readFileSync(pyGraphPath, 'utf8')) as { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> }
  const tamper = (mut: (g: typeof base) => void): { status: number; errors: string[]; ok: boolean } => {
    const c = JSON.parse(JSON.stringify(base)) as typeof base
    mut(c)
    const p = path.join(WORK, 'py-tampered.json')
    fs.writeFileSync(p, JSON.stringify(c))
    const r = pyCli(['validate', p, '--json'], WORK)
    const a = JSON.parse(r.stdout).answer as { ok: boolean; errors: string[] }
    return { status: r.status ?? -1, errors: a.errors, ok: a.ok }
  }
  const ghost = tamper((c) => { c.edges.push({ from: 'pkg/app.py', to: 'pkg/ghost.py', kind: 'imports', confidence: 'exact' }) })
  eq(ghost.status, 1, 'ghost endpoint is an ERROR')
  ok(ghost.errors.some((e) => e.includes('do not exist')), 'names the referential break')
  const lie = tamper((c) => { c.nodes[3]!.tested = true }) // helper: tested=true but testedHow none
  eq(lie.status, 1, 'tested/testedHow incoherence is an ERROR')
  ok(lie.errors.some((e) => e.includes('lies about testing')), 'names the lie')
  const dup = tamper((c) => { c.nodes.push({ ...c.nodes[0]! }) })
  eq(dup.status, 1, 'duplicate id is an ERROR')
  const unsorted = tamper((c) => { c.edges.reverse() })
  eq(unsorted.status, 0, 'non-canonical order is a WARN, not an error (adjacency consistency is order-independent)')
  ok(unsorted.ok, 'still CONFORMING when merely unsorted')
})
check('F5b portable SHA manifests remain fresh, detect drift, and validate alongside optimized stamps', () => {
  const graphOrig = fs.readFileSync(pyGraphPath, 'utf8')
  const appPath = path.join(pyTree, 'pkg/app.py')
  const appOrig = fs.readFileSync(appPath, 'utf8')
  try {
    const g = JSON.parse(graphOrig) as { meta: Record<string, unknown> }
    const stamped = buildManifest(pyTree, ['pkg/app.py', 'pkg/util.py', 'tests/test_app.py'])
    g.meta.manifest = Object.fromEntries(Object.entries(stamped).map(([id, entry]) => [id, typeof entry === 'string' ? entry : entry.sha]))
    fs.writeFileSync(pyGraphPath, JSON.stringify(g))
    const valid = pyCli(['validate', pyGraphPath, '--json'], WORK)
    eq(valid.status, 0, 'portable manifest validates, stdout: ' + valid.stdout)
    const fresh = pyCli(['stats'], pyTree)
    ok(fresh.stderr.includes('# webway fresh'), 'portable hashes can prove the current bytes fresh, got: ' + fresh.stderr)
    fs.appendFileSync(appPath, '\n# portable-drift\n')
    const lag = pyCli(['stats'], pyTree)
    ok(lag.stderr.includes('LAGS') && lag.stderr.includes('pkg/app.py'), 'portable hash detects byte drift, got: ' + lag.stderr)
  } finally {
    fs.writeFileSync(appPath, appOrig)
    fs.writeFileSync(pyGraphPath, graphOrig)
  }
})
check('F5c validate rejects malformed manifests and every adjacency divergence consumers would trust', () => {
  const base = JSON.parse(fs.readFileSync(pyGraphPath, 'utf8')) as {
    meta: { manifest: Record<string, unknown> }
    adjacency: Record<string, { dependsOn: unknown; dependedOnBy: unknown }>
  }
  const validateTamper = (name: string, mutate: (g: typeof base) => void): string[] => {
    const g = JSON.parse(JSON.stringify(base)) as typeof base
    mutate(g)
    const p = path.join(WORK, 'f5c-' + name + '.json')
    fs.writeFileSync(p, JSON.stringify(g))
    const r = pyCli(['validate', p, '--json'], WORK)
    eq(r.status, 1, name + ' must be rejected')
    return (JSON.parse(r.stdout).answer as { errors: string[] }).errors
  }

  const malformed = validateTamper('manifest', (g) => { g.meta.manifest['pkg/app.py'] = 'ABC' })
  ok(malformed.some((e) => e.includes('manifest') && e.includes('malformed')), 'malformed/uppercase SHA is named')

  const phantom = validateTamper('phantom', (g) => {
    ;(g.adjacency['pkg/app.py']!.dependsOn as string[]).push('tests/test_app.py')
  })
  ok(phantom.some((e) => e.includes('phantom adjacency')), 'extra existing-node relation is rejected')

  const nonNode = validateTamper('non-node', (g) => {
    ;(g.adjacency['pkg/app.py']!.dependsOn as string[]).push('pkg/ghost.py')
  })
  ok(nonNode.some((e) => e.includes('target') && e.includes('not node ids')), 'non-node adjacency value is rejected')

  const missing = validateTamper('missing', (g) => {
    g.adjacency['pkg/app.py']!.dependedOnBy = []
  })
  ok(missing.some((e) => e.includes('missing from adjacency')), 'missing reverse relation is rejected')

  const duplicate = validateTamper('duplicate', (g) => {
    ;(g.adjacency['pkg/app.py']!.dependsOn as string[]).push('pkg/util.py')
  })
  ok(duplicate.some((e) => e.includes('duplicate adjacency')), 'duplicate adjacency value is rejected')

  const malformedArray = validateTamper('array', (g) => {
    g.adjacency['pkg/app.py']!.dependsOn = 'pkg/util.py'
  })
  ok(malformedArray.some((e) => e.includes('array') && e.includes('malformed')), 'non-array direction is rejected')
})
check('F6 no manifest -> continuity UNKNOWN, never fresh (the gate must not claim what it cannot know)', () => {
  const g = JSON.parse(fs.readFileSync(pyGraphPath, 'utf8')) as { meta: Record<string, unknown> }
  const orig = fs.readFileSync(pyGraphPath, 'utf8')
  delete g.meta.manifest
  fs.writeFileSync(pyGraphPath, JSON.stringify(g))
  const r = pyCli(['stats', '--json'], pyTree)
  eq(r.status, 0, 'verbs still answer (exit 0), stderr: ' + r.stderr)
  ok(r.stderr.includes('# webway UNKNOWN') && r.stderr.includes('no manifest'), 'UNKNOWN banner names the gap, got: ' + r.stderr)
  ok(!r.stderr.includes('# webway fresh'), 'and it is never called fresh')
  const fr = JSON.parse(r.stdout).freshness as { fresh: boolean; continuity: string }
  eq(fr.fresh, false, 'the machine envelope carries fresh:false')
  eq(fr.continuity, 'unknown', 'the envelope names the continuity mode')
  fs.writeFileSync(pyGraphPath, orig)
})
check('F6b an unidentified graph (no key, no extractor) is refused fail-closed with SPEC guidance', () => {
  const g = JSON.parse(fs.readFileSync(pyGraphPath, 'utf8')) as { meta: Record<string, unknown> }
  const orig = fs.readFileSync(pyGraphPath, 'utf8')
  delete g.meta.extractor
  fs.writeFileSync(pyGraphPath, JSON.stringify(g))
  const r = pyCli(['blast', 'helper'], pyTree)
  eq(r.status, 3, 'refused (native path would have printed a misleading webway-build hint)')
  ok(r.stderr.includes("neither webway's continuity key nor a meta.extractor identity"), 'names the missing identity, got: ' + r.stderr)
  ok(r.stderr.includes('SPEC.md'), 'points at the contract')
  fs.writeFileSync(pyGraphPath, orig)
})
check('F7 cycles ABSENT reads as unknown, not none (absence of data is not absence of cycles)', () => {
  const g = JSON.parse(fs.readFileSync(pyGraphPath, 'utf8')) as { meta: Record<string, unknown> }
  const orig = fs.readFileSync(pyGraphPath, 'utf8')
  delete g.meta.cycles
  delete g.meta.runtimeCycles
  fs.writeFileSync(pyGraphPath, JSON.stringify(g))
  const t = pyCli(['cycles'], pyTree)
  ok(t.stdout.includes('DEPENDENCY CYCLES: unknown (this producer did not compute SCCs)'), 'text says unknown, got: ' + t.stdout)
  const j = JSON.parse(pyCli(['cycles', '--json'], pyTree).stdout).answer as { unknown?: boolean }
  eq(j.unknown, true, 'json flags unknown')
  const s = JSON.parse(pyCli(['stats', '--json'], pyTree).stdout).answer as { cycles: unknown }
  eq(s.cycles, 'unknown', 'stats says unknown')
  fs.writeFileSync(pyGraphPath, orig)
})
check('F9 rulesFiles: config drift escalates LAGS to the exit-3 refusal, through the same byte machinery', () => {
  const orig = fs.readFileSync(pyGraphPath, 'utf8')
  fs.writeFileSync(path.join(pyTree, 'pyproject.toml'), '[tool.hand-python]\nversion = 1\n')
  const g = JSON.parse(orig) as { meta: Record<string, unknown> }
  ;(g.meta.extractor as Record<string, unknown>).rulesFiles = ['pyproject.toml']
  g.meta.manifest = buildManifest(pyTree, ['pkg/app.py', 'pkg/util.py', 'tests/test_app.py', 'pyproject.toml'])
  fs.writeFileSync(pyGraphPath, JSON.stringify(g))
  const before = pyCli(['stats'], pyTree)
  eq(before.status, 0, 'config unchanged: still served')
  fs.appendFileSync(path.join(pyTree, 'pyproject.toml'), 'drift = true\n')
  const after = pyCli(['blast', 'helper'], pyTree)
  eq(after.status, 3, 'config drift refuses like a continuity break')
  ok(after.stderr.includes('extractor config changed (pyproject.toml)') && after.stderr.includes('hand-python'), 'names the file and the producer, got: ' + after.stderr)
  fs.writeFileSync(pyGraphPath, orig)
})
check('F10 adjacency is derivable: an adjacency-less graph answers byte-identically', () => {
  const orig = fs.readFileSync(pyGraphPath, 'utf8')
  const withAdj = pyCli(['blast', 'helper', '--json'], pyTree)
  const g = JSON.parse(orig) as Record<string, unknown>
  delete g.adjacency
  fs.writeFileSync(pyGraphPath, JSON.stringify(g))
  const withoutAdj = pyCli(['blast', 'helper', '--json'], pyTree)
  eq(withoutAdj.status, withAdj.status, 'same exit')
  eq(withoutAdj.stdout, withAdj.stdout, 'the derived adjacency reproduces the shipped one byte-for-byte')
  fs.writeFileSync(pyGraphPath, orig)
})
check('F11 the builtin producer name is reserved: an imposter without the key is a validate ERROR', () => {
  const g = JSON.parse(fs.readFileSync(pyGraphPath, 'utf8')) as { meta: Record<string, unknown> }
  ;(g.meta.extractor as Record<string, unknown>).name = 'webway-ts'
  const p = path.join(WORK, 'py-imposter.json')
  fs.writeFileSync(p, JSON.stringify(g))
  const r = pyCli(['validate', p, '--json'], WORK)
  eq(r.status, 1, 'imposter rejected')
  ok((JSON.parse(r.stdout).answer as { errors: string[] }).errors.some((e) => e.includes('reserved')), 'names the reserved-name rule')
})
check('F12 a wrong-shape graph degrades to a named check, never a stack trace', () => {
  const orig = fs.readFileSync(pyGraphPath, 'utf8')
  fs.writeFileSync(pyGraphPath, JSON.stringify({ meta: {}, nodes: 'nope', edges: [] }))
  const r = pyCli(['blast', 'helper'], pyTree)
  eq(r.status, 1, 'unusable file is exit 1')
  ok(r.stderr.includes('webway validate'), 'points at the conformance checker, got: ' + r.stderr)
  ok(!r.stderr.includes('    at '), 'no stack trace leaks to the CLI face')
  fs.writeFileSync(pyGraphPath, orig)
})
check('F13 zero test edges reads as unknown test knowledge, not "nothing to run"', () => {
  const orig = fs.readFileSync(pyGraphPath, 'utf8')
  const g = JSON.parse(orig) as { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>>; adjacency: Record<string, unknown> }
  g.edges = g.edges.filter((e) => e.kind !== 'tests')
  delete (g.adjacency as Record<string, unknown>)['tests/test_app.py']
  ;(g.adjacency['pkg/app.py'] as { dependedOnBy: string[] }).dependedOnBy = []
  for (const n of g.nodes) { if (n.tested === true) { n.tested = false; n.testedHow = 'none' } }
  fs.writeFileSync(pyGraphPath, JSON.stringify(g))
  const u = pyCli(['untested'], pyTree)
  ok(u.stdout.includes('no test edges — test knowledge unknown, not proven absent'), 'untested carries the note, got: ' + u.stdout)
  const t = pyCli(['tests', 'helper'], pyTree)
  ok(t.stdout.includes('no test edges — test knowledge unknown'), 'tests carries the note')
  fs.writeFileSync(pyGraphPath, orig)
})
check('F8 rank honors meta.extractor.sourceExts — a .py diff is not dropped by the TS filter', () => {
  const gitEnvPy = { ...process.env, GIT_AUTHOR_NAME: 'webway', GIT_AUTHOR_EMAIL: 'webway@example.com', GIT_COMMITTER_NAME: 'webway', GIT_COMMITTER_EMAIL: 'webway@example.com' }
  const pyGit = (args: string[]): void => { execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: pyTree, stdio: 'pipe', env: gitEnvPy }) }
  pyGit(['init', '-b', 'main'])
  pyGit(['add', '-A'])
  pyGit(['commit', '-m', 'base'])
  fs.appendFileSync(path.join(pyTree, 'pkg/util.py'), '\n# probe\n')
  pyGit(['add', '-A'])
  pyGit(['commit', '-m', 'probe'])
  const r = pyCli(['rank', '--since', 'HEAD~1', '--json'], pyTree)
  eq(r.status, 0, 'rank exits 0 over a python graph, stderr: ' + r.stderr)
  const a = JSON.parse(r.stdout).answer as { ranked: Array<{ id: string; importance: number }> }
  eq(a.ranked.map((x) => x.id), ['pkg/util.py'], 'the .py change is ranked (importance from the python graph)')
  eq(a.ranked[0]!.importance, 1, 'one python code file depends on util')
})

check('O5 stale-graph honesty: a continuity break stops review at the gate (exit 3, no INDEX)', () => {
  const gpath = path.join(nxTree, '.webway', 'webway.json')
  const orig = fs.readFileSync(gpath, 'utf8')
  try {
    const g = JSON.parse(orig) as { meta: Record<string, unknown> }
    g.meta.continuityKey = 'broken-by-o5'
    fs.writeFileSync(gpath, JSON.stringify(g))
    const out5 = path.join(WORK, 'o5-broken')
    const r = spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), 'review', '--base', rvBase, '--since', 'HEAD', '--out', out5], { cwd: nxTree, encoding: 'utf8' })
    eq(r.status, 3, 'the gate refuses through review, stderr: ' + r.stderr)
    ok(!fs.existsSync(path.join(out5, 'INDEX.md')), 'no INDEX written past the failure')
  } finally {
    fs.writeFileSync(gpath, orig) // an assertion failure must not strand the tree broken for later checks
  }
})

process.stdout.write('\npython reference extractor (Tier-0, language track):\n')
// A REAL produced non-TS graph, end to end: build-python over a pytest-shaped tree, conformance-validated,
// queried, gated. This is the "webway supports Python" proof — file granularity, imports exact, honest note.
const pyxTree = path.join(WORK, 'pyx')
const pyxWrite = (rel: string, content: string): void => {
  const p = path.join(pyxTree, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
}
pyxWrite('pyproject.toml', '[project]\nname = "pyx"\n')
pyxWrite('pkg/__init__.py', '')
pyxWrite('pkg/app.py', 'from . import util\nfrom pkg.helpers import fmt\n\ndef main():\n    return util.helper() + fmt()\n')
pyxWrite('pkg/util.py', 'def helper():\n    return 1\n')
pyxWrite('pkg/helpers.py', 'def fmt():\n    return 2\n')
pyxWrite('pkg/cycle_x.py', 'import pkg.cycle_y\nX = 1\n')
pyxWrite('pkg/cycle_y.py', 'import pkg.cycle_x\nY = 1\n')
pyxWrite('pkg/doc.py', '"""example, not code:\nimport pkg.util\n"""\nVALUE = 1\n')
pyxWrite('tests/test_app.py', 'from pkg import app\n\ndef test_main():\n    assert app.main() == 3\n')
pyxWrite('.venv/site.py', 'EXCLUDED = 1\n')
pyxWrite('pkg/__pycache__/junk.py', 'EXCLUDED = 1\n')
const pyxBuild = (outEnv?: string) => spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build-python.ts'), pyxTree], { encoding: 'utf8', env: outEnv ? { ...process.env, WEBWAY_OUT: outEnv } : { ...env2NoOut } })
const pyxCli = (args: string[]) => spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), ...args], { cwd: pyxTree, encoding: 'utf8' })

check('P1 build-python: excludes venv/__pycache__, resolves imports incl. relative + from-submodule, skips docstrings', () => {
  const r = pyxBuild()
  eq(r.status, 0, 'build exits 0, stderr: ' + r.stderr)
  const g = readGraph(path.join(pyxTree, '.webway')) as { nodes: Array<{ id: string }>; edges: Array<{ from: string; to: string; kind: string; confidence: string }>; meta: Record<string, unknown> }
  const nodeIds = g.nodes.map((n) => n.id)
  ok(!nodeIds.some((id) => id.includes('.venv') || id.includes('__pycache__')), 'noise dirs excluded, got: ' + nodeIds.join(','))
  const has = (from: string, to: string, kind: string): boolean => g.edges.some((e) => e.from === from && e.to === to && e.kind === kind && e.confidence === 'exact')
  ok(has('pkg/app.py', 'pkg/util.py', 'imports'), 'from . import util -> resolved relative submodule')
  ok(has('pkg/app.py', 'pkg/helpers.py', 'imports'), 'from pkg.helpers import fmt -> resolved absolute module')
  ok(has('tests/test_app.py', 'pkg/app.py', 'tests'), 'a test file imports become tests edges')
  ok(!g.edges.some((e) => e.from === 'pkg/doc.py'), 'docstring import text emits NO edge (no false exact)')
  const cyc = (g.meta.cycles as string[][]).map((c) => [...c].sort())
  eq(cyc, [['pkg/cycle_x.py', 'pkg/cycle_y.py']], 'the import cycle is detected')
  eq(g.meta.runtimeCycles, g.meta.cycles, 'python cycles are all runtime cycles')
  ok(fs.existsSync(path.join(pyxTree, '.webway', 'webway.html')), 'the project viewer ships for python too')
})
check('P2 the produced graph is CONFORMING (0 errors) against SPEC.md via validate', () => {
  const r = pyxCli(['validate', path.join(pyxTree, '.webway', 'webway.json'), '--json'])
  eq(r.status, 0, 'exit 0, stderr: ' + r.stderr)
  const a = JSON.parse(r.stdout).answer as { ok: boolean; errors: string[] }
  eq(a.errors, [], 'a real produced graph passes its own contract')
})
check('P3 the change-loop verbs answer over the python graph', () => {
  const b = pyxCli(['blast', 'pkg/util.py', '--json'])
  eq(b.status, 0, 'blast exits 0, stderr: ' + b.stderr)
  const blastAns = JSON.parse(b.stdout).answer as { direct: Array<{ id: string }>; tests: Array<{ id: string }> }
  eq(blastAns.direct.map((d) => d.id), ['pkg/app.py'], 'blast walks the python import edge')
  ok(blastAns.tests.some((t) => t.id === 'tests/test_app.py'), 'the affected pytest file is named (transitively via app)')
  const c = pyxCli(['cycles', '--json'])
  const cAns = JSON.parse(c.stdout).answer as { runtime: string[][]; typeOnlyClosed: string[][] }
  eq(cAns.runtime.length, 1, 'cycles verb reads the python SCC')
  eq(cAns.typeOnlyClosed, [], 'nothing falsely benign')
})
check('P4 the gate lives: extractor-owned fresh, LAGS on drift, exit 3 on config change', () => {
  const fresh = pyxCli(['stats'])
  ok(fresh.stderr.includes('# webway fresh') && fresh.stderr.includes('extractor-owned: webway-python@'), 'fresh banner names the producer, got: ' + fresh.stderr)
  fs.appendFileSync(path.join(pyxTree, 'pkg/util.py'), '\n# drift\n')
  const lag = pyxCli(['stats'])
  ok(lag.stderr.includes('LAGS') && lag.stderr.includes('pkg/util.py'), 'LAGS names the drifted file')
  const cfgOrig = fs.readFileSync(path.join(pyxTree, 'pyproject.toml'), 'utf8')
  fs.appendFileSync(path.join(pyxTree, 'pyproject.toml'), 'drift = true\n')
  const refused = pyxCli(['blast', 'pkg/util.py'])
  eq(refused.status, 3, 'rulesFiles drift refuses')
  ok(refused.stderr.includes('extractor config changed (pyproject.toml)'), 'names the config file, got: ' + refused.stderr)
  fs.writeFileSync(path.join(pyxTree, 'pyproject.toml'), cfgOrig)
})
check('P5 build-python is deterministic (two builds byte-identical minus builtAt)', () => {
  const out2 = path.join(WORK, 'pyx-out2')
  fs.mkdirSync(out2, { recursive: true })
  eq(pyxBuild(out2).status, 0, 'second build exits 0')
  const a = readGraph(path.join(pyxTree, '.webway')) as { meta: Record<string, unknown> }
  const b = readGraph(out2) as { meta: Record<string, unknown> }
  // The first build predates P4's util.py drift only in manifest stamps — rebuildable check: compare structure
  // minus builtAt and manifest (P4 mutated util.py bytes after build 1; build 2 sees the drifted tree).
  delete a.meta.builtAt; delete b.meta.builtAt; delete a.meta.manifest; delete b.meta.manifest
  eq(stableStringify(a), stableStringify(b), 'same tree structure -> byte-identical graph (modulo builtAt/manifest)')
})

process.stdout.write('\ngo reference extractor (Tier-0, language track):\n')
// Go's import unit is the PACKAGE: an edge lands on every non-test file of the imported dir. In-package
// _test.go files test their package without importing it — the convention is made explicit as tests edges.
const goxTree = path.join(WORK, 'gox')
const goxWrite = (rel: string, content: string): void => {
  const p = path.join(goxTree, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
}
goxWrite('go.mod', 'module example.com/demo\n\ngo 1.22\n')
goxWrite('main.go', 'package main\n\nimport (\n\t"fmt"\n\t"example.com/demo/svc"\n)\n\nfunc main() {\n\tfmt.Println(svc.Fetch())\n}\n')
goxWrite('svc/db.go', 'package svc\n\nfunc Fetch() int {\n\treturn 1\n}\n')
goxWrite('svc/api.go', 'package svc\n\nimport "example.com/demo/util"\n\nfunc Handle() string {\n\treturn util.Format(Fetch())\n}\n')
goxWrite('util/format.go', 'package util\n\n/* header comment mentioning\nimport "example.com/demo/svc"\nmust emit nothing */\n// import "example.com/demo/svc" — nor this\n\nimport "fmt"\n\nfunc Format(n int) string {\n\treturn fmt.Sprint(n)\n}\n')
goxWrite('svc/db_test.go', 'package svc\n\nimport (\n\t"testing"\n\t"example.com/demo/util"\n)\n\nfunc TestFetch(t *testing.T) {\n\tif util.Format(Fetch()) != "1" {\n\t\tt.Fail()\n\t}\n}\n')
goxWrite('svc/external_test.go', 'package svc_test\n\nimport "testing"\n\nfunc TestExternalHarness(t *testing.T) {\n\tt.Helper()\n}\n')
goxWrite('vendor/junk/x.go', 'package junk\n')
goxWrite('svc/testdata/fixture.go', 'package fixture\n')
const goxBuild = (out?: string) => spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'build-go.ts'), goxTree], { encoding: 'utf8', env: out ? { ...process.env, WEBWAY_OUT: out } : { ...env2NoOut } })
const goxCli = (args: string[]) => spawnSync(tsxBin, [path.join(TOOL_DIR, 'src', 'query.ts'), ...args], { cwd: goxTree, encoding: 'utf8' })

check('G1 build-go: package-dir edge fan, external/stdlib emit nothing, comments inert, vendor/testdata skipped', () => {
  const r = goxBuild()
  eq(r.status, 0, 'build exits 0, stderr: ' + r.stderr)
  const g = readGraph(path.join(goxTree, '.webway')) as { nodes: Array<{ id: string }>; edges: Array<{ from: string; to: string; kind: string; confidence: string }>; meta: Record<string, unknown> }
  const ids = g.nodes.map((n) => n.id)
  ok(!ids.some((id) => id.startsWith('vendor/') || id.includes('/testdata/')), 'vendor/testdata excluded, got: ' + ids.join(','))
  const has = (from: string, to: string, kind: string): boolean => g.edges.some((e) => e.from === from && e.to === to && e.kind === kind && e.confidence === 'exact')
  ok(has('main.go', 'svc/db.go', 'imports') && has('main.go', 'svc/api.go', 'imports'), 'importing a package fans to every file of its dir')
  ok(has('svc/api.go', 'util/format.go', 'imports'), 'cross-package import resolved under the module path')
  ok(!g.edges.some((e) => e.from === 'util/format.go' && e.to.startsWith('svc/')), 'comment-text imports emit nothing')
  ok(has('svc/db_test.go', 'svc/db.go', 'tests') && has('svc/db_test.go', 'svc/api.go', 'tests'), 'in-package test exercises its own package (no import needed)')
  ok(has('svc/db_test.go', 'util/format.go', 'tests'), 'a test file import becomes a tests edge')
  ok(!g.edges.some((e) => e.from === 'svc/external_test.go' && (e.to === 'svc/db.go' || e.to === 'svc/api.go')), 'external package tests do not gain false implicit sibling coverage')
  eq(g.meta.cycles, [], 'no cycles (they are illegal in Go)')
  eq(g.meta.runtimeCycles, g.meta.cycles, 'runtimeCycles mirrors cycles')
})
check('G2 the produced Go graph is CONFORMING (0 errors) against SPEC.md', () => {
  const r = goxCli(['validate', path.join(goxTree, '.webway', 'webway.json'), '--json'])
  eq(r.status, 0, 'exit 0, stderr: ' + r.stderr)
  eq((JSON.parse(r.stdout).answer as { errors: string[] }).errors, [], 'zero conformance errors')
})
check('G3 the change-loop verbs answer over the Go graph', () => {
  const b = goxCli(['blast', 'util/format.go', '--json'])
  eq(b.status, 0, 'blast exits 0, stderr: ' + b.stderr)
  const a = JSON.parse(b.stdout).answer as { direct: Array<{ id: string }>; transitive: Array<{ id: string }>; tests: Array<{ id: string }> }
  eq(a.direct.map((d) => d.id), ['svc/api.go'], 'direct dependent via the import edge')
  ok(a.transitive.some((t) => t.id === 'main.go'), 'main.go reached transitively through the package fan')
  ok(a.tests.some((t) => t.id === 'svc/db_test.go'), 'the Go test to run is named')
})
check('G4 the gate lives on Go: extractor-owned fresh, LAGS, go.mod change refuses', () => {
  const fresh = goxCli(['stats'])
  ok(fresh.stderr.includes('# webway fresh') && fresh.stderr.includes('extractor-owned: webway-go@'), 'fresh banner names the producer, got: ' + fresh.stderr)
  fs.appendFileSync(path.join(goxTree, 'svc/db.go'), '\n// drift\n')
  ok(goxCli(['stats']).stderr.includes('LAGS'), 'LAGS on source drift')
  const modOrig = fs.readFileSync(path.join(goxTree, 'go.mod'), 'utf8')
  fs.appendFileSync(path.join(goxTree, 'go.mod'), '\n// drift\n')
  const refused = goxCli(['blast', 'util/format.go'])
  eq(refused.status, 3, 'go.mod drift refuses (rulesFiles)')
  ok(refused.stderr.includes('extractor config changed (go.mod)'), 'names go.mod, got: ' + refused.stderr)
  fs.writeFileSync(path.join(goxTree, 'go.mod'), modOrig)
})
check('G5 build-go is deterministic', () => {
  const out2 = path.join(WORK, 'gox-out2')
  fs.mkdirSync(out2, { recursive: true })
  eq(goxBuild(out2).status, 0, 'second build exits 0')
  const a = readGraph(path.join(goxTree, '.webway')) as { meta: Record<string, unknown> }
  const b = readGraph(out2) as { meta: Record<string, unknown> }
  delete a.meta.builtAt; delete b.meta.builtAt; delete a.meta.manifest; delete b.meta.manifest
  eq(stableStringify(a), stableStringify(b), 'same tree -> identical structure (modulo builtAt/manifest stamps)')
})

fs.rmSync(WORK, { recursive: true, force: true })
process.stdout.write('\n' + (fail === 0 ? 'PASS' : 'FAIL') + ' — ' + pass + ' passed, ' + fail + ' failed\n')
process.exit(fail === 0 ? 0 : 1)
