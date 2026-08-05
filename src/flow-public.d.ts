import type { Graph } from './schema'

export declare const FLOW_SCHEMA_VERSION: 1
export declare const FLOW_TRIGGER_KINDS: readonly ['app_boot', 'http_route', 'ui_route', 'cli_command', 'schedule', 'queue_consumer', 'event_handler', 'webhook', 'ci_job']

export type FlowTriggerKind = typeof FLOW_TRIGGER_KINDS[number]
export type FlowEvidenceClass = 'exact' | 'declared' | 'observed' | 'inferred' | 'unknown'
export type FlowCoverageStatus = 'scanned' | 'partial' | 'unavailable'

export interface FlowSource {
  file: string
  fingerprint: string
  pointer?: string
  nodeId?: string
  line?: number
  endLine?: number
}

export interface FlowEvidence {
  class: FlowEvidenceClass
  extractor: string
  source: FlowSource
  explanation: string
}

export interface FlowExtractor {
  name: string
  version: string
  capabilities: string[]
}

export interface FlowInput {
  file: string
  state: 'present' | 'absent'
  fingerprint?: string
  purpose: string
}

export interface FlowTrigger {
  id: string
  kind: FlowTriggerKind
  name: string
  target: string
  entryNodeId?: string
  factIds: string[]
  gapIds: string[]
}

export interface FlowEffect {
  id: string
  kind: string
  name: string
  nodeId?: string
  factIds: string[]
}

export interface FlowFact {
  id: string
  kind: string
  subjectId: string
  relation: string
  objectArtifact?: string
  objectNodeId?: string
  evidence: FlowEvidence
}

export interface FlowStep {
  nodeId: string
  role: string
  viaFactId: string
  evidence: FlowEvidenceClass
}

export interface ApplicationFlow {
  id: string
  name: string
  triggerId: string
  terminalEffectIds: string[]
  factIds: string[]
  steps: FlowStep[]
  gapIds: string[]
  freshness: 'fresh' | 'stale' | 'unknown'
  coverage: { knownSteps: number; inferredSteps: number; gaps: number }
}

export interface FlowGap {
  id: string
  kind: 'malformed_declaration' | 'outside_project' | 'unresolved_structural_target' | 'dynamic_dispatch' | 'unsupported_framework'
  subjectId?: string
  source: FlowSource
  explanation: string
}

export interface FlowCoverageItem {
  status: FlowCoverageStatus
  count?: number
  omitted?: number
  reason?: string
}

export interface FlowAtlas {
  schemaVersion: 1
  flowContinuityKey: string
  graphSchemaVersion: number
  artifactFingerprint: string
  builtAt: string
  extractors: FlowExtractor[]
  inputs: FlowInput[]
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

export type FlowLoadResult =
  | { status: 'available'; atlas: FlowAtlas }
  | { status: 'unavailable' | 'invalid' | 'stale'; reason: string }

export declare const graphArtifactFingerprint: (graph: Graph) => string
export declare const computeFlowContinuityKey: (toolDir: string) => string
export declare const buildFlowAtlas: (root: string, graph: Graph) => FlowAtlas
export declare const validateFlowAtlas: (raw: unknown, graph: Graph) => string[]
export declare const writeFlowAtlas: (root: string, graph: Graph, outDir: string) => FlowAtlas
export declare const loadFlowAtlas: (artifactRoot: string, graph: Graph, evidenceRoot?: string) => FlowLoadResult
