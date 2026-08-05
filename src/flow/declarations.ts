// Reviewed semantic declarations are the portable escape hatch for framework/runtime boundaries a static
// language graph cannot prove. This adapter copies only explicit records into Flow Atlas; it never walks
// imports/calls to fill a missing step, and it withholds incomplete flows rather than inventing continuity.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { blobSha } from '../manifest'
import type { Graph } from '../schema'
import type {
  ApplicationFlow,
  FlowCoverageItem,
  FlowEffect,
  FlowExtractor,
  FlowFact,
  FlowGap,
  FlowInput,
  FlowSource,
  FlowTrigger,
  FlowTriggerKind,
} from '../flow'

export const DECLARED_FLOW_FILE = 'webway.flows.json'

const DECLARATION_SCHEMA_VERSION = 1
const EXTRACTOR_ID = 'webway-declarations@1'
export interface DeclaredFlowScan {
  extractor: FlowExtractor | null
  input: FlowInput
  triggers: FlowTrigger[]
  effects: FlowEffect[]
  facts: FlowFact[]
  flows: ApplicationFlow[]
  gaps: FlowGap[]
  coverage: {
    triggerKinds: Record<FlowTriggerKind, FlowCoverageItem>
    effects: FlowCoverageItem
    flows: FlowCoverageItem
  }
}

type JsonRecord = Record<string, unknown>

const isRecord = (value: unknown): value is JsonRecord =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const plainSort = <T extends { id: string }>(items: T[]): T[] =>
  items.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

const idToken = (value: string): string => encodeURIComponent(value)
const pointerToken = (value: string): string => value.split('~').join('~0').split('/').join('~1')
const pointer = (group: string, index: number, field?: string): string =>
  '/' + group + '/' + index + (field ? '/' + pointerToken(field) : '')

const cleanString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.trim() === value

const exactKeys = (value: JsonRecord, keys: string[]): boolean => {
  const allowed = new Set(keys)
  return Object.keys(value).every((key) => allowed.has(key))
}

const countIds = (items: unknown[]): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const item of items) {
    if (!isRecord(item) || !cleanString(item.id)) continue
    counts.set(item.id, (counts.get(item.id) ?? 0) + 1)
  }
  return counts
}

const partial = (count: number, reason: string, omitted = 0): FlowCoverageItem => ({
  status: 'partial',
  count,
  ...(omitted ? { omitted } : {}),
  reason,
})

const unavailable = (triggerKinds: readonly FlowTriggerKind[], reason: string): DeclaredFlowScan['coverage'] => ({
  triggerKinds: Object.fromEntries(triggerKinds.map((kind) => [kind, { status: 'unavailable', reason }])) as Record<FlowTriggerKind, FlowCoverageItem>,
  effects: { status: 'unavailable', reason },
  flows: { status: 'unavailable', reason },
})

const emptyScan = (input: FlowInput, triggerKinds: readonly FlowTriggerKind[], reason: string): DeclaredFlowScan => ({
  extractor: null,
  input,
  triggers: [],
  effects: [],
  facts: [],
  flows: [],
  gaps: [],
  coverage: unavailable(triggerKinds, reason),
})

export const scanDeclaredFlows = (root: string, graph: Graph, triggerKinds: readonly FlowTriggerKind[]): DeclaredFlowScan => {
  const declaredTriggerKinds = new Set(triggerKinds)
  const absolute = path.join(root, DECLARED_FLOW_FILE)
  const absentInput: FlowInput = {
    file: DECLARED_FLOW_FILE,
    state: 'absent',
    purpose: 'reviewed application trigger, effect and flow declarations',
  }
  if (!fs.existsSync(absolute)) return emptyScan(absentInput, triggerKinds, DECLARED_FLOW_FILE + ' is absent; reviewed declarations were not scanned.')

  let bytes: Buffer
  try {
    bytes = fs.readFileSync(absolute)
  } catch {
    // The loader will immediately mark this conservative absent state stale while the unreadable path exists.
    return emptyScan(absentInput, triggerKinds, DECLARED_FLOW_FILE + ' exists but could not be read; reviewed declarations are unavailable.')
  }

  const fingerprint = blobSha(bytes)
  const input: FlowInput = {
    file: DECLARED_FLOW_FILE,
    state: 'present',
    fingerprint,
    purpose: 'reviewed application trigger, effect and flow declarations',
  }
  const extractor: FlowExtractor = {
    name: 'webway-declarations',
    version: '1',
    capabilities: ['reviewed#trigger', 'reviewed#effect', 'reviewed#flow'],
  }
  const source = (jsonPointer: string, nodeId?: string): FlowSource => ({
    file: DECLARED_FLOW_FILE,
    fingerprint,
    pointer: jsonPointer,
    ...(nodeId ? { nodeId } : {}),
  })
  const triggers: FlowTrigger[] = []
  const effects: FlowEffect[] = []
  const facts: FlowFact[] = []
  const flows: ApplicationFlow[] = []
  const gaps: FlowGap[] = []
  const triggerOmitted = new Map<FlowTriggerKind, number>(triggerKinds.map((kind) => [kind, 0]))
  let effectsOmitted = 0
  let flowsOmitted = 0
  const boundaryReason = DECLARED_FLOW_FILE + ' was scanned; unlisted runtime behavior remains unknown, so declaration coverage is partial.'
  const malformedGap = (group: string, index: number, explanation: string): void => {
    gaps.push({
      id: 'gap:declared-' + group + ':' + String(index).padStart(6, '0'),
      kind: 'malformed_declaration',
      source: source(pointer(group, index)),
      explanation,
    })
  }

  let raw: unknown
  try {
    raw = JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    gaps.push({
      id: 'gap:declared-document',
      kind: 'malformed_declaration',
      source: source(''),
      explanation: DECLARED_FLOW_FILE + ' is not valid JSON: ' + (error instanceof Error ? error.message : String(error)),
    })
    return {
      extractor, input, triggers, effects, facts, flows, gaps,
      coverage: {
        triggerKinds: Object.fromEntries(triggerKinds.map((kind) => [kind, partial(0, boundaryReason + ' The declaration document is malformed.')])) as Record<FlowTriggerKind, FlowCoverageItem>,
        effects: partial(0, boundaryReason + ' The declaration document is malformed.'),
        flows: partial(0, boundaryReason + ' The declaration document is malformed.'),
      },
    }
  }

  if (!isRecord(raw) || raw.schemaVersion !== DECLARATION_SCHEMA_VERSION
    || !exactKeys(raw, ['schemaVersion', 'triggers', 'effects', 'flows'])
    || !Array.isArray(raw.triggers) || !Array.isArray(raw.effects) || !Array.isArray(raw.flows)) {
    gaps.push({
      id: 'gap:declared-document',
      kind: 'malformed_declaration',
      source: source(''),
      explanation: DECLARED_FLOW_FILE + ' must be an object with schemaVersion 1 and only triggers/effects/flows arrays.',
    })
    return {
      extractor, input, triggers, effects, facts, flows, gaps,
      coverage: {
        triggerKinds: Object.fromEntries(triggerKinds.map((kind) => [kind, partial(0, boundaryReason + ' The declaration document shape is invalid.')])) as Record<FlowTriggerKind, FlowCoverageItem>,
        effects: partial(0, boundaryReason + ' The declaration document shape is invalid.'),
        flows: partial(0, boundaryReason + ' The declaration document shape is invalid.'),
      },
    }
  }

  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]))
  const isCodeNode = (id: string): boolean => {
    const node = nodeById.get(id)
    return !!node && !node.isTest
  }
  const triggerId = (local: string): string => 'trigger:declared:' + idToken(local)
  const effectId = (local: string): string => 'effect:declared:' + idToken(local)
  const flowId = (local: string): string => 'flow:declared:' + idToken(local)
  const triggerFactId = (local: string): string => 'fact:declared-trigger:' + idToken(local)
  const effectFactId = (local: string): string => 'fact:declared-effect:' + idToken(local)
  const flowStepFactId = (local: string, index: number): string =>
    'fact:declared-flow-step:' + idToken(local) + ':' + String(index).padStart(6, '0')

  const triggerCounts = countIds(raw.triggers)
  const triggerByLocalId = new Map<string, FlowTrigger>()
  for (let index = 0; index < raw.triggers.length; index++) {
    const item = raw.triggers[index]
    const kind = isRecord(item) && typeof item.kind === 'string' ? item.kind as FlowTriggerKind : null
    const countOmitted = (): void => {
      if (kind && declaredTriggerKinds.has(kind)) triggerOmitted.set(kind, (triggerOmitted.get(kind) ?? 0) + 1)
    }
    if (!isRecord(item) || !exactKeys(item, ['id', 'kind', 'name', 'target', 'entryNodeId'])
      || !cleanString(item.id) || !cleanString(item.name) || !cleanString(item.target) || !cleanString(item.entryNodeId)
      || !declaredTriggerKinds.has(item.kind as FlowTriggerKind)) {
      countOmitted()
      malformedGap('triggers', index, 'A declared trigger needs only non-empty id/kind/name/target/entryNodeId fields; kind must be one of: ' + triggerKinds.join(', ') + '.')
      continue
    }
    if (triggerCounts.get(item.id) !== 1) {
      countOmitted()
      malformedGap('triggers', index, 'Declared trigger id ' + item.id + ' is duplicated; every duplicate was withheld.')
      continue
    }
    const declaredKind = item.kind as FlowTriggerKind
    const resolved = isCodeNode(item.entryNodeId)
    const id = triggerId(item.id)
    const factId = triggerFactId(item.id)
    const gapIds: string[] = []
    facts.push({
      id: factId,
      kind: 'reviewed_trigger_declaration',
      subjectId: id,
      relation: 'declares_' + declaredKind,
      objectArtifact: item.target,
      ...(resolved ? { objectNodeId: item.entryNodeId } : {}),
      evidence: {
        class: 'declared',
        extractor: EXTRACTOR_ID,
        source: source(pointer('triggers', index), resolved ? item.entryNodeId : undefined),
        explanation: DECLARED_FLOW_FILE + ' explicitly declares this ' + declaredKind.replaceAll('_', ' ') + ' boundary.',
      },
    })
    if (!resolved) {
      const gapId = 'gap:declared-trigger-node:' + idToken(item.id)
      gapIds.push(gapId)
      gaps.push({
        id: gapId,
        kind: 'unresolved_structural_target',
        subjectId: id,
        source: source(pointer('triggers', index, 'entryNodeId')),
        explanation: 'Declared trigger node ' + item.entryNodeId + ' is not a non-test node in webway.json.',
      })
    }
    const trigger: FlowTrigger = {
      id,
      kind: declaredKind,
      name: item.name,
      target: item.target,
      ...(resolved ? { entryNodeId: item.entryNodeId } : {}),
      factIds: [factId],
      gapIds,
    }
    triggers.push(trigger)
    triggerByLocalId.set(item.id, trigger)
  }

  const effectCounts = countIds(raw.effects)
  const effectByLocalId = new Map<string, FlowEffect>()
  for (let index = 0; index < raw.effects.length; index++) {
    const item = raw.effects[index]
    if (!isRecord(item) || !exactKeys(item, ['id', 'kind', 'name', 'target', 'nodeId'])
      || !cleanString(item.id) || !cleanString(item.kind) || !cleanString(item.name) || !cleanString(item.target) || !cleanString(item.nodeId)) {
      effectsOmitted++
      malformedGap('effects', index, 'A declared effect needs only non-empty id/kind/name/target/nodeId fields.')
      continue
    }
    if (effectCounts.get(item.id) !== 1) {
      effectsOmitted++
      malformedGap('effects', index, 'Declared effect id ' + item.id + ' is duplicated; every duplicate was withheld.')
      continue
    }
    const resolved = isCodeNode(item.nodeId)
    const id = effectId(item.id)
    const factId = effectFactId(item.id)
    facts.push({
      id: factId,
      kind: 'reviewed_effect_declaration',
      subjectId: id,
      relation: 'declares_observable_effect',
      objectArtifact: item.target,
      ...(resolved ? { objectNodeId: item.nodeId } : {}),
      evidence: {
        class: 'declared',
        extractor: EXTRACTOR_ID,
        source: source(pointer('effects', index), resolved ? item.nodeId : undefined),
        explanation: DECLARED_FLOW_FILE + ' explicitly declares this observable effect site and external target.',
      },
    })
    if (!resolved) {
      gaps.push({
        id: 'gap:declared-effect-node:' + idToken(item.id),
        kind: 'unresolved_structural_target',
        subjectId: id,
        source: source(pointer('effects', index, 'nodeId')),
        explanation: 'Declared effect node ' + item.nodeId + ' is not a non-test node in webway.json.',
      })
    }
    const effect: FlowEffect = {
      id,
      kind: item.kind,
      name: item.name,
      ...(resolved ? { nodeId: item.nodeId } : {}),
      factIds: [factId],
    }
    effects.push(effect)
    effectByLocalId.set(item.id, effect)
  }

  const flowCounts = countIds(raw.flows)
  for (let index = 0; index < raw.flows.length; index++) {
    const item = raw.flows[index]
    const fail = (explanation: string): void => {
      flowsOmitted++
      malformedGap('flows', index, explanation)
    }
    if (!isRecord(item) || !exactKeys(item, ['id', 'name', 'triggerId', 'terminalEffectIds', 'steps'])
      || !cleanString(item.id) || !cleanString(item.name) || !cleanString(item.triggerId)
      || !Array.isArray(item.terminalEffectIds) || !item.terminalEffectIds.length || !item.terminalEffectIds.every(cleanString)
      || new Set(item.terminalEffectIds).size !== item.terminalEffectIds.length
      || !Array.isArray(item.steps) || !item.steps.length) {
      fail('A declared flow needs only id/name/triggerId/terminalEffectIds/steps; terminal effects and ordered steps must be non-empty and unique.')
      continue
    }
    if (flowCounts.get(item.id) !== 1) {
      fail('Declared flow id ' + item.id + ' is duplicated; every duplicate was withheld.')
      continue
    }
    const steps: Array<{ nodeId: string; role: string }> = []
    let malformedStep = false
    for (const step of item.steps) {
      if (!isRecord(step) || !exactKeys(step, ['nodeId', 'role']) || !cleanString(step.nodeId) || !cleanString(step.role)) {
        malformedStep = true
        break
      }
      steps.push({ nodeId: step.nodeId, role: step.role })
    }
    if (malformedStep) {
      fail('Every declared flow step needs only non-empty nodeId and role fields.')
      continue
    }
    const trigger = triggerByLocalId.get(item.triggerId)
    const terminalEffects = item.terminalEffectIds.map((id) => effectByLocalId.get(id))
    if (!trigger || !trigger.entryNodeId) {
      fail('Flow trigger ' + item.triggerId + ' is missing or has no resolved entry node; the flow was withheld.')
      continue
    }
    if (terminalEffects.some((effect) => !effect || !effect.nodeId)) {
      fail('Every terminal effect must exist and have a resolved node; the flow was withheld.')
      continue
    }
    const missingStep = steps.find((step) => !isCodeNode(step.nodeId))
    if (missingStep) {
      fail('Flow step node ' + missingStep.nodeId + ' is not a non-test node in webway.json; the flow was withheld.')
      continue
    }
    if (steps[0]!.nodeId !== trigger.entryNodeId) {
      fail('The first flow step must equal the trigger entry node ' + trigger.entryNodeId + '; dependency paths are never substituted.')
      continue
    }
    const stepNodes = new Set(steps.map((step) => step.nodeId))
    const effectNodes = terminalEffects.map((effect) => effect!.nodeId!)
    if (effectNodes.some((nodeId) => !stepNodes.has(nodeId))) {
      fail('Every terminal effect node must be represented by an explicit ordered step; the flow was withheld.')
      continue
    }
    if (!effectNodes.includes(steps[steps.length - 1]!.nodeId)) {
      fail('The last flow step must terminate at one of the declared terminal effect nodes; the flow was withheld.')
      continue
    }

    const localFlowId = item.id
    const id = flowId(localFlowId)
    const factIds: string[] = []
    const emittedSteps = steps.map((step, stepIndex) => {
      const factId = flowStepFactId(localFlowId, stepIndex)
      factIds.push(factId)
      facts.push({
        id: factId,
        kind: 'reviewed_flow_step',
        subjectId: id,
        relation: stepIndex === 0 ? 'declares_flow_entry_step' : 'declares_ordered_next_step',
        objectNodeId: step.nodeId,
        evidence: {
          class: 'declared',
          extractor: EXTRACTOR_ID,
          source: source(pointer('flows', index) + '/steps/' + stepIndex, step.nodeId),
          explanation: stepIndex === 0
            ? DECLARED_FLOW_FILE + ' explicitly anchors this flow at its trigger entry node.'
            : DECLARED_FLOW_FILE + ' explicitly orders this node after the preceding declared step.',
        },
      })
      return { nodeId: step.nodeId, role: step.role, viaFactId: factId, evidence: 'declared' as const }
    })
    flows.push({
      id,
      name: item.name,
      triggerId: trigger.id,
      terminalEffectIds: terminalEffects.map((effect) => effect!.id),
      factIds,
      steps: emittedSteps,
      gapIds: [],
      freshness: 'fresh',
      coverage: { knownSteps: emittedSteps.length, inferredSteps: 0, gaps: 0 },
    })
  }

  const countKind = (kind: FlowTriggerKind): number => triggers.filter((trigger) => trigger.kind === kind).length
  return {
    extractor,
    input,
    triggers: plainSort(triggers),
    effects: plainSort(effects),
    facts: plainSort(facts),
    flows: plainSort(flows),
    gaps: plainSort(gaps),
    coverage: {
      triggerKinds: Object.fromEntries(triggerKinds.map((kind) => [kind, partial(countKind(kind), boundaryReason, triggerOmitted.get(kind) ?? 0)])) as Record<FlowTriggerKind, FlowCoverageItem>,
      effects: partial(effects.length, boundaryReason, effectsOmitted),
      flows: partial(flows.length, boundaryReason, flowsOmitted),
    },
  }
}
