// One bounded, machine-readable task orientation packet. The compiler is deliberately pure: callers own the
// single GraphSession snapshot, structural freshness gate, diff enumeration, and Flow Atlas load. This module
// only combines those already-verified facts; it never reads source text or guesses intent from natural language.
import * as core from './graph-core.mjs'
import {
  graphArtifactFingerprint,
  type ApplicationFlow,
  type FlowEffect,
  type FlowFact,
  type FlowGap,
  type FlowLoadResult,
  type FlowTrigger,
} from './flow'
import type { FreshnessReport } from './freshness'
import type { Confidence, EdgeKind, GEdge, GNode } from './schema'
import type { GraphIndex } from './graph-core'

export interface ContextPacketRequest {
  mode: string
  ids: string[]
  maxDepth: number
  budgetBytes: number
}

export interface ContextPacketResult {
  status: 'ok' | 'budget_too_small'
  json: string
  usedBytes: number
  minimumRequiredBytes: number
}

type Hop = {
  from: string
  to: string
  kind: EdgeKind | 'unknown'
  confidence: Confidence
  typeOnly?: true
}

type Reach = {
  id: string
  depth: number
  importance: number
  confidence: Confidence
  via?: string
  typeOnly?: true
  path: Hop[]
}

type ReachState = {
  id: string
  depth: number
  parent?: string
  hop?: Hop
  inferredHops: number
  typeOnlyHops: number
  orderKey: string
}
type Traversal = { code: Reach[]; tests: Reach[]; boundaryCodeIds: string[]; boundaryTestCount: number }

type EntryItem = {
  trigger: FlowTrigger
  relation: Omit<Reach, 'importance'> | { id: string; depth: 0; confidence: 'exact'; path: [] }
  facts: FlowFact[]
  gaps: FlowGap[]
}

type FlowScopeRelation = {
  scope: 'seed' | 'dependent' | 'dependency'
  id: string
  depth: number
  confidence: Confidence
  via?: string
  typeOnly?: true
  path: Hop[]
}

type FlowStory = {
  flow: ApplicationFlow
  trigger: FlowTrigger
  terminalEffects: FlowEffect[]
  facts: FlowFact[]
  gaps: FlowGap[]
  matchedSteps: Array<{ index: number; nodeId: string; role: string; relation: FlowScopeRelation }>
}

type OptionalAtom =
  | { section: 'dependents'; item: Reach }
  | { section: 'dependencies'; item: Reach }
  | { section: 'entries'; item: EntryItem }
  | { section: 'stories'; item: FlowStory }

const compareId = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0
const uniqueSorted = (values: string[]): string[] => [...new Set(values)].sort(compareId)

// Undefined object properties are omitted exactly like JSON.stringify; object keys and all caller-owned arrays
// are canonicalized separately. Keeping this serializer here makes the byte budget an executable invariant.
export const canonicalContextJson = (value: unknown): string => {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map((item) => item === undefined ? 'null' : canonicalContextJson(item)).join(',') + ']'
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    return '{' + Object.keys(obj).filter((key) => obj[key] !== undefined).sort(compareId)
      .map((key) => JSON.stringify(key) + ':' + canonicalContextJson(obj[key])).join(',') + '}'
  }
  return 'null'
}

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8')

// One hop must describe ONE edge that actually exists. For parallel variants prefer a runtime edge first (so a
// real runtime relationship is never mislabeled compile-only), then exact evidence, then kind. This deliberately
// underclaims an exact type-only + inferred runtime pair as inferred runtime rather than fabricating exact runtime.
const edgeIndex = (edges: GEdge[]): Map<string, { kind: EdgeKind; confidence: Confidence; typeOnly: boolean }> => {
  const grouped = new Map<string, GEdge[]>()
  for (const edge of edges) {
    const key = edge.from + '>' + edge.to
    const list = grouped.get(key) ?? []
    list.push(edge)
    grouped.set(key, list)
  }
  const out = new Map<string, { kind: EdgeKind; confidence: Confidence; typeOnly: boolean }>()
  for (const [key, list] of grouped) {
    const selected = [...list].sort((a, b) => {
      const runtime = Number(!!a.typeOnly) - Number(!!b.typeOnly)
      if (runtime) return runtime
      const confidence = a.confidence === b.confidence ? 0 : a.confidence === 'exact' ? -1 : 1
      return confidence || compareId(a.kind, b.kind)
    })[0]!
    out.set(key, { kind: selected.kind, confidence: selected.confidence, typeOnly: selected.typeOnly === true })
  }
  return out
}

const compareReach = (a: Reach, b: Reach): number =>
  a.depth - b.depth || b.importance - a.importance || (a.confidence === b.confidence ? compareId(a.id, b.id) : a.confidence === 'exact' ? -1 : 1)

const compareState = (a: ReachState, b: ReachState): number =>
  a.inferredHops - b.inferredHops || a.typeOnlyHops - b.typeOnlyHops || compareId(a.orderKey, b.orderKey) || compareId(a.id, b.id)

const reconstructPath = (state: ReachState, states: Map<string, ReachState>, dir: 'dependedOnBy' | 'dependsOn'): Hop[] => {
  const path: Hop[] = []
  let current: ReachState | undefined = state
  while (current?.hop && current.parent !== undefined) {
    if (dir === 'dependedOnBy') path.push(current.hop)
    else path.unshift(current.hop)
    current = states.get(current.parent)
  }
  return path
}

const relationRow = (ix: GraphIndex, state: ReachState, states: Map<string, ReachState>, dir: 'dependedOnBy' | 'dependsOn'): Reach => ({
  id: state.id,
  depth: state.depth,
  importance: core.importance(ix, state.id),
  ...(state.parent === undefined ? {} : { via: state.parent }),
  confidence: state.inferredHops === 0 ? 'exact' : 'inferred',
  ...(state.typeOnlyHops > 0 ? { typeOnly: true } : {}),
  path: reconstructPath(state, states, dir),
})

const traverse = (ix: GraphIndex, requestedSeeds: string[], dir: 'dependedOnBy' | 'dependsOn', pairs: ReturnType<typeof edgeIndex>, maxDepth: number): Traversal => {
  const expanded = new Set<string>()
  for (const id of requestedSeeds) {
    expanded.add(id)
    if (!id.includes('#')) for (const symbol of (ix.symbolsByFile.get(id) ?? [])) expanded.add(symbol)
  }

  const states = new Map<string, ReachState>()
  for (const id of [...expanded].sort(compareId)) states.set(id, { id, depth: 0, inferredHops: 0, typeOnlyHops: 0, orderKey: id })
  const codeStates: ReachState[] = []
  const testStates: ReachState[] = []
  const seenTests = new Set<string>()
  let frontier = [...states.values()]
  let boundaryCodeIds: string[] = []
  let boundaryTestCount = 0

  // Visit at most maxDepth plus ONE counted boundary layer. Paths stay as parent pointers during traversal and
  // are reconstructed only for in-scope rows; nothing beyond the declared boundary is explored.
  for (let depth = 1; depth <= maxDepth + 1 && frontier.length; depth++) {
    const codeCandidates = new Map<string, ReachState>()
    const testCandidates = new Map<string, ReachState>()
    for (const current of [...frontier].sort(compareState)) {
      const neighbours = [...(ix.adj[current.id]?.[dir] ?? [])].sort(compareId)
      for (const neighbour of neighbours) {
        if (expanded.has(neighbour) || states.has(neighbour) || seenTests.has(neighbour)) continue
        const from = dir === 'dependedOnBy' ? neighbour : current.id
        const to = dir === 'dependedOnBy' ? current.id : neighbour
        const fact = pairs.get(from + '>' + to)
        const hop: Hop = {
          from,
          to,
          kind: fact?.kind ?? 'unknown',
          confidence: fact?.confidence ?? 'inferred',
          ...(fact?.typeOnly ? { typeOnly: true } : {}),
        }
        const candidate: ReachState = {
          id: neighbour,
          depth,
          parent: current.id,
          hop,
          inferredHops: current.inferredHops + (hop.confidence === 'inferred' ? 1 : 0),
          typeOnlyHops: current.typeOnlyHops + (hop.typeOnly ? 1 : 0),
          orderKey: current.orderKey + '\u0000' + neighbour + '\u0000' + hop.kind + '\u0000' + hop.confidence + '\u0000' + String(!!hop.typeOnly),
        }
        const node = ix.byId.get(neighbour)
        const target = node?.isTest && dir === 'dependedOnBy' ? testCandidates : codeCandidates
        if (node?.isTest && dir !== 'dependedOnBy') continue
        const previous = target.get(neighbour)
        if (!previous || compareState(candidate, previous) < 0) target.set(neighbour, candidate)
      }
    }

    const selectedCode = [...codeCandidates.values()].sort(compareState)
    const selectedTests = [...testCandidates.values()].sort(compareState)
    for (const test of selectedTests) seenTests.add(test.id)
    if (depth > maxDepth) {
      boundaryCodeIds = selectedCode.map((state) => state.id).sort(compareId)
      boundaryTestCount = selectedTests.length
      break
    }
    for (const state of selectedCode) states.set(state.id, state)
    // Test files can themselves be imported by deeper tests (source <- test helper <- real test). Keep their
    // parent state and continue the reverse frontier through them, while still classifying them only as tests.
    for (const state of selectedTests) states.set(state.id, state)
    codeStates.push(...selectedCode)
    testStates.push(...selectedTests)
    frontier = dir === 'dependedOnBy' ? [...selectedCode, ...selectedTests] : selectedCode
  }

  return {
    code: codeStates.map((state) => relationRow(ix, state, states, dir)).sort(compareReach),
    tests: testStates.map((state) => relationRow(ix, state, states, dir)).sort(compareReach),
    boundaryCodeIds,
    boundaryTestCount,
  }
}

const nodeRow = (ix: GraphIndex, node: GNode): Record<string, unknown> => ({
  id: node.id,
  file: node.file,
  kind: node.kind,
  line: node.line,
  ...(node.endLine === undefined ? {} : { endLine: node.endLine }),
  module: node.module,
  testedHow: node.testedHow,
  importance: core.importance(ix, node.id),
})

const scopeRelation = (scope: 'dependent' | 'dependency', row: Reach): FlowScopeRelation => ({
  scope,
  id: row.id,
  depth: row.depth,
  confidence: row.confidence,
  ...(row.via === undefined ? {} : { via: row.via }),
  ...(row.typeOnly ? { typeOnly: true } : {}),
  path: row.path,
})

const compareScopeRelation = (a: FlowScopeRelation, b: FlowScopeRelation): number =>
  a.depth - b.depth
  || (a.confidence === b.confidence ? 0 : a.confidence === 'exact' ? -1 : 1)
  || compareId(a.scope, b.scope)
  || compareId(canonicalContextJson(a.path), canonicalContextJson(b.path))

const driftSlice = (files: string[]): { files: string[]; total: number; omitted: number } => {
  const sorted = uniqueSorted(files)
  return { files: sorted.slice(0, 10), total: sorted.length, omitted: Math.max(0, sorted.length - 10) }
}

const packetFreshness = (ix: GraphIndex, freshness: FreshnessReport): Record<string, unknown> => ({
  fresh: freshness.fresh,
  mustRebuild: freshness.mustRebuild,
  builtAt: typeof ix.graph.meta?.builtAt === 'string' ? ix.graph.meta.builtAt : null,
  continuity: freshness.continuity ?? null,
  changed: freshness.changed.length,
  added: freshness.added.length,
  deleted: freshness.deleted.length,
  changedFiles: uniqueSorted(freshness.changed).slice(0, 10),
  reason: freshness.reason ?? null,
})

const settleUsage = (envelope: Record<string, unknown>): { json: string; usedBytes: number } => {
  const answer = envelope.answer as Record<string, unknown>
  const budget = answer.budget as Record<string, unknown>
  let used = 0
  let json = ''
  for (let i = 0; i < 12; i++) {
    budget.usedBytes = used
    json = canonicalContextJson(envelope)
    const next = bytes(json)
    if (next === used) return { json, usedBytes: next }
    used = next
  }
  budget.usedBytes = used
  json = canonicalContextJson(envelope)
  return { json, usedBytes: bytes(json) }
}

export const compileContextPacket = (
  ix: GraphIndex,
  freshness: FreshnessReport,
  flowLoad: FlowLoadResult,
  request: ContextPacketRequest,
): ContextPacketResult => {
  const requested = uniqueSorted(request.ids)
  const seeds = requested.filter((id) => ix.byId.has(id))
  const unknown = requested.filter((id) => !ix.byId.has(id))
  const pairs = edgeIndex(ix.graph.edges)
  const reverse = traverse(ix, seeds, 'dependedOnBy', pairs, request.maxDepth)
  const forward = traverse(ix, seeds, 'dependsOn', pairs, request.maxDepth)
  const eligibleDependents = reverse.code
  const eligibleDependencies = forward.code
  const graphHasTestKnowledge = ix.graph.edges.some((edge) => edge.kind === 'tests')
  const eligibleTests = reverse.tests

  const affectedById = new Map(reverse.code.map((row) => [row.id, row]))
  const dependencyById = new Map(forward.code.map((row) => [row.id, row]))
  const seedExpansion = new Set<string>(seeds)
  for (const seed of seeds) if (!seed.includes('#')) for (const symbol of (ix.symbolsByFile.get(seed) ?? [])) seedExpansion.add(symbol)
  const relationForNode = (id: string): FlowScopeRelation | null => {
    if (seedExpansion.has(id)) return { scope: 'seed', id, depth: 0, confidence: 'exact', path: [] }
    const candidates: FlowScopeRelation[] = []
    const dependent = affectedById.get(id)
    const dependency = dependencyById.get(id)
    if (dependent) candidates.push(scopeRelation('dependent', dependent))
    if (dependency) candidates.push(scopeRelation('dependency', dependency))
    return candidates.sort(compareScopeRelation)[0] ?? null
  }

  let entryCandidates: EntryItem[] = []
  let boundaryEntryCount = 0
  let storyCandidates: FlowStory[] = []
  let boundaryStoryCount = 0
  let flowBase: Record<string, unknown>
  if (flowLoad.status === 'available') {
    const atlas = flowLoad.atlas
    const facts = new Map(atlas.facts.map((fact) => [fact.id, fact]))
    const gaps = new Map(atlas.gaps.map((gap) => [gap.id, gap]))
    const triggers = new Map(atlas.triggers.map((trigger) => [trigger.id, trigger]))
    const effects = new Map(atlas.effects.map((effect) => [effect.id, effect]))
    const boundaryEntries = new Set(reverse.boundaryCodeIds)
    const boundaryFlowNodes = new Set([...reverse.boundaryCodeIds, ...forward.boundaryCodeIds])
    boundaryEntryCount = atlas.triggers.filter((trigger) => !!trigger.entryNodeId && boundaryEntries.has(trigger.entryNodeId)).length
    entryCandidates = atlas.triggers.flatMap((trigger): EntryItem[] => {
      const id = trigger.entryNodeId
      if (!id) return []
      const reached = affectedById.get(id)
      if (!reached && !seedExpansion.has(id)) return []
      const canonicalTrigger: FlowTrigger = { ...trigger, factIds: uniqueSorted(trigger.factIds), gapIds: uniqueSorted(trigger.gapIds) }
      const relation: EntryItem['relation'] = reached
        ? { id: reached.id, depth: reached.depth, confidence: reached.confidence, ...(reached.via === undefined ? {} : { via: reached.via }), ...(reached.typeOnly ? { typeOnly: true } : {}), path: reached.path }
        : { id, depth: 0, confidence: 'exact', path: [] }
      return [{
        trigger: canonicalTrigger,
        relation,
        facts: canonicalTrigger.factIds.map((factId) => facts.get(factId)).filter((fact): fact is FlowFact => !!fact).sort((a, b) => compareId(a.id, b.id)),
        gaps: canonicalTrigger.gapIds.map((gapId) => gaps.get(gapId)).filter((gap): gap is FlowGap => !!gap).sort((a, b) => compareId(a.id, b.id)),
      }]
    }).sort((a, b) => a.relation.depth - b.relation.depth || compareId(a.trigger.id, b.trigger.id))
    storyCandidates = atlas.flows.flatMap((applicationFlow): FlowStory[] => {
      const matchedSteps = applicationFlow.steps.flatMap((step, index) => {
        const relation = relationForNode(step.nodeId)
        return relation ? [{ index, nodeId: step.nodeId, role: step.role, relation }] : []
      })
      if (!matchedSteps.length) return []
      const trigger = triggers.get(applicationFlow.triggerId)
      const terminalEffects = applicationFlow.terminalEffectIds.map((id) => effects.get(id)).filter((effect): effect is FlowEffect => !!effect)
      if (!trigger || terminalEffects.length !== applicationFlow.terminalEffectIds.length) return []

      const canonicalTrigger: FlowTrigger = { ...trigger, factIds: uniqueSorted(trigger.factIds), gapIds: uniqueSorted(trigger.gapIds) }
      const canonicalEffects = terminalEffects.map((effect) => ({ ...effect, factIds: uniqueSorted(effect.factIds) }))
        .sort((a, b) => compareId(a.id, b.id))
      const canonicalFlow: ApplicationFlow = {
        ...applicationFlow,
        terminalEffectIds: uniqueSorted(applicationFlow.terminalEffectIds),
        factIds: uniqueSorted(applicationFlow.factIds),
        // Step order is authored runtime meaning. Copy it, but never sort it.
        steps: applicationFlow.steps.map((step) => ({ ...step })),
        gapIds: uniqueSorted(applicationFlow.gapIds),
      }
      const factIds = uniqueSorted([
        ...canonicalTrigger.factIds,
        ...canonicalEffects.flatMap((effect) => effect.factIds),
        ...canonicalFlow.factIds,
        ...canonicalFlow.steps.map((step) => step.viaFactId),
      ])
      const subjectIds = new Set([canonicalTrigger.id, canonicalFlow.id, ...canonicalEffects.map((effect) => effect.id)])
      const explicitGapIds = new Set([...canonicalTrigger.gapIds, ...canonicalFlow.gapIds])
      const supportingGaps = atlas.gaps.filter((gap) => explicitGapIds.has(gap.id) || (!!gap.subjectId && subjectIds.has(gap.subjectId)))
        .sort((a, b) => compareId(a.id, b.id))
      return [{
        flow: canonicalFlow,
        trigger: canonicalTrigger,
        terminalEffects: canonicalEffects,
        facts: factIds.map((id) => facts.get(id)).filter((fact): fact is FlowFact => !!fact).sort((a, b) => compareId(a.id, b.id)),
        gaps: supportingGaps,
        matchedSteps,
      }]
    }).sort((a, b) => {
      const aDepth = Math.min(...a.matchedSteps.map((step) => step.relation.depth))
      const bDepth = Math.min(...b.matchedSteps.map((step) => step.relation.depth))
      return aDepth - bDepth || compareId(a.flow.id, b.flow.id)
    })
    const inScopeStoryIds = new Set(storyCandidates.map((story) => story.flow.id))
    boundaryStoryCount = atlas.flows.filter((flow) => !inScopeStoryIds.has(flow.id) && flow.steps.some((step) => boundaryFlowNodes.has(step.nodeId))).length
    flowBase = {
      status: 'available',
      artifactFingerprint: atlas.artifactFingerprint,
      schemaVersion: atlas.schemaVersion,
      coverage: atlas.coverage,
      selection: {
        projectEntries: atlas.triggers.length,
        matchedThroughBoundary: entryCandidates.length + boundaryEntryCount,
        inScopeEntries: entryCandidates.length,
        depthBoundaryEntries: boundaryEntryCount,
        projectFlows: atlas.flows.length,
        matchedFlowsThroughBoundary: storyCandidates.length + boundaryStoryCount,
        inScopeFlows: storyCandidates.length,
        depthBoundaryFlows: boundaryStoryCount,
      },
    }
  } else {
    // A stale/invalid overlay contributes no coverage, trigger, fact, or gap bytes. Its status and reason are the
    // only safe semantic claims; structural context remains independently usable.
    flowBase = { status: flowLoad.status, reason: flowLoad.reason, coverage: null, selection: null }
  }

  const seedRows = seeds.map((id) => nodeRow(ix, ix.byId.get(id)!))
  const tests = graphHasTestKnowledge ? eligibleTests : []
  const outerFreshness = packetFreshness(ix, freshness)
  // The overlay's stamp comes from the same shared order-insensitive function, so a verified pairing can never
  // publish two different fingerprints for one build.
  const structuralFingerprint = graphArtifactFingerprint(ix.graph)

  const makeEnvelope = (
    status: 'ok' | 'budget_too_small',
    dependents: Reach[],
    dependencies: Reach[],
    entries: EntryItem[],
    stories: FlowStory[],
    minimumRequiredBytes: number,
  ): Record<string, unknown> => {
    const omissions: Array<Record<string, unknown>> = []
    if (dependents.length < eligibleDependents.length) omissions.push({ section: 'dependents', reason: 'budget', included: dependents.length, total: eligibleDependents.length, omitted: eligibleDependents.length - dependents.length })
    if (reverse.boundaryCodeIds.length) omissions.push({ section: 'dependents', reason: 'depth', boundary: 'next_depth_only', deeper: 'unscanned', included: eligibleDependents.length, total: eligibleDependents.length + reverse.boundaryCodeIds.length, omitted: reverse.boundaryCodeIds.length })
    if (dependencies.length < eligibleDependencies.length) omissions.push({ section: 'dependencies', reason: 'budget', included: dependencies.length, total: eligibleDependencies.length, omitted: eligibleDependencies.length - dependencies.length })
    if (forward.boundaryCodeIds.length) omissions.push({ section: 'dependencies', reason: 'depth', boundary: 'next_depth_only', deeper: 'unscanned', included: eligibleDependencies.length, total: eligibleDependencies.length + forward.boundaryCodeIds.length, omitted: forward.boundaryCodeIds.length })
    if (graphHasTestKnowledge && reverse.boundaryTestCount) omissions.push({ section: 'tests', reason: 'depth', boundary: 'next_depth_only', deeper: 'unscanned', included: eligibleTests.length, total: eligibleTests.length + reverse.boundaryTestCount, omitted: reverse.boundaryTestCount })
    if (entries.length < entryCandidates.length) omissions.push({ section: 'flow.entries', reason: 'budget', included: entries.length, total: entryCandidates.length, omitted: entryCandidates.length - entries.length })
    if (boundaryEntryCount) omissions.push({ section: 'flow.entries', reason: 'depth', boundary: 'next_depth_only', deeper: 'unscanned', included: entryCandidates.length, total: entryCandidates.length + boundaryEntryCount, omitted: boundaryEntryCount })
    if (stories.length < storyCandidates.length) omissions.push({ section: 'flow.stories', reason: 'budget', included: stories.length, total: storyCandidates.length, omitted: storyCandidates.length - stories.length })
    if (boundaryStoryCount) omissions.push({ section: 'flow.stories', reason: 'depth', boundary: 'next_depth_only', deeper: 'unscanned', included: storyCandidates.length, total: storyCandidates.length + boundaryStoryCount, omitted: boundaryStoryCount })

    return {
      v: 1,
      freshness: outerFreshness,
      answer: {
        status,
        budget: { unit: 'utf8_bytes', limitBytes: request.budgetBytes, minimumRequiredBytes, usedBytes: 0 },
        graph: {
          artifactFingerprint: structuralFingerprint,
          schemaVersion: ix.graph.meta?.schemaVersion ?? null,
          drift: {
            changed: driftSlice(freshness.changed),
            added: driftSlice(freshness.added),
            deleted: driftSlice(freshness.deleted),
          },
          testKnowledge: graphHasTestKnowledge ? 'available' : 'unknown',
        },
        scope: { mode: request.mode, requested, seeds: seedRows, unknown },
        context: { maxDepth: request.maxDepth, dependents, dependencies },
        tests: {
          status: graphHasTestKnowledge ? 'available' : 'unknown',
          selection: 'reachable_within_depth',
          maxDepth: request.maxDepth,
          total: graphHasTestKnowledge ? tests.length : null,
          items: tests,
        },
        flow: { ...flowBase, entries, stories },
        omissions,
      },
    }
  }

  const makeBudgetError = (minimumRequiredBytes: number): Record<string, unknown> => ({
    v: 1,
    freshness: outerFreshness,
    answer: {
      status: 'budget_too_small',
      budget: { unit: 'utf8_bytes', limitBytes: request.budgetBytes, minimumRequiredBytes, usedBytes: 0 },
      scope: { mode: request.mode, requested: requested.length, seeds: seeds.length, unknown: unknown.length },
      tests: { status: graphHasTestKnowledge ? 'available' : 'unknown', count: graphHasTestKnowledge ? tests.length : null, withheld: true },
      flow: {
        status: flowBase.status,
        reason: flowBase.reason ?? null,
        coverage: flowLoad.status === 'available' ? 'withheld' : null,
        counts: flowLoad.status === 'available'
          ? { entries: entryCandidates.length, stories: storyCandidates.length, depthBoundaryEntries: boundaryEntryCount, depthBoundaryStories: boundaryStoryCount }
          : null,
      },
      withheld: [
        { section: 'scope.details', count: requested.length, reason: 'budget_too_small' },
        { section: 'tests.items', count: graphHasTestKnowledge ? tests.length : null, reason: 'budget_too_small' },
        { section: 'flow.coverage', count: flowLoad.status === 'available' ? 1 : 0, reason: 'budget_too_small' },
        { section: 'flow.entries', count: entryCandidates.length, reason: 'budget_too_small' },
        { section: 'flow.stories', count: storyCandidates.length, reason: 'budget_too_small' },
      ],
    },
  })

  // The minimum is a fixed point over BOTH numbers a retry embeds: the caller who retries passes the minimum
  // as the budget, so limitBytes must be measured at the candidate's own digit width, not the refused budget's.
  let minimumRequiredBytes = 0
  for (let i = 0; i < 12; i++) {
    const trial = makeEnvelope('ok', [], [], [], [], minimumRequiredBytes)
    ;(((trial.answer as Record<string, unknown>).budget) as Record<string, unknown>).limitBytes = minimumRequiredBytes
    const measured = settleUsage(trial).usedBytes
    if (measured === minimumRequiredBytes) break
    minimumRequiredBytes = measured
  }

  if (request.budgetBytes < minimumRequiredBytes) {
    const error = makeBudgetError(minimumRequiredBytes)
    const settled = settleUsage(error)
    return { status: 'budget_too_small', ...settled, minimumRequiredBytes }
  }

  // Round-robin sections avoid turning a packet into only blast or only deps. Stop at the first atom that does
  // not fit: every larger budget therefore extends one stable prefix and can never evict an earlier fact.
  const atoms: OptionalAtom[] = []
  const width = Math.max(eligibleDependents.length, eligibleDependencies.length, entryCandidates.length, storyCandidates.length)
  for (let i = 0; i < width; i++) {
    if (eligibleDependents[i]) atoms.push({ section: 'dependents', item: eligibleDependents[i]! })
    if (eligibleDependencies[i]) atoms.push({ section: 'dependencies', item: eligibleDependencies[i]! })
    if (entryCandidates[i]) atoms.push({ section: 'entries', item: entryCandidates[i]! })
    if (storyCandidates[i]) atoms.push({ section: 'stories', item: storyCandidates[i]! })
  }

  const dependents: Reach[] = []
  const dependencies: Reach[] = []
  const entries: EntryItem[] = []
  const stories: FlowStory[] = []
  for (const atom of atoms) {
    if (atom.section === 'dependents') dependents.push(atom.item)
    else if (atom.section === 'dependencies') dependencies.push(atom.item)
    else if (atom.section === 'entries') entries.push(atom.item)
    else stories.push(atom.item)
    const trial = settleUsage(makeEnvelope('ok', dependents, dependencies, entries, stories, minimumRequiredBytes))
    if (trial.usedBytes <= request.budgetBytes) continue
    if (atom.section === 'dependents') dependents.pop()
    else if (atom.section === 'dependencies') dependencies.pop()
    else if (atom.section === 'entries') entries.pop()
    else stories.pop()
    break
  }

  const settled = settleUsage(makeEnvelope('ok', dependents, dependencies, entries, stories, minimumRequiredBytes))
  return { status: 'ok', ...settled, minimumRequiredBytes }
}
