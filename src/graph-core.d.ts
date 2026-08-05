import type { Confidence, EdgeKind, GNode, Graph } from './schema'

export interface AdjacencyEntry {
  dependsOn: string[]
  dependedOnBy: string[]
}

export interface GraphIndex {
  graph: Graph
  byId: Map<string, GNode>
  kind: Map<string, EdgeKind>
  conf: Map<string, Confidence>
  typeOnly: Map<string, boolean>
  adj: Record<string, AdjacencyEntry>
  symbolsByFile: Map<string, string[]>
  cycleOf: Map<string, number>
}

export interface WalkOptions {
  maxDepth?: number
  cap?: number
}

export interface WalkRow {
  id: string
  depth: number
  importance: number
  kind: EdgeKind | 'transitive' | 'unknown'
  confidence: Confidence
  mutual: boolean
  via: string
  typeOnly?: true
}

export interface AffectedTest {
  id: string
  depth: number
  via: string
}

export interface WalkResult {
  id: string
  total: number
  directCount: number
  testDirectCount: number
  tests: AffectedTest[]
  testCount: number
  transitiveCount: number
  exactDirectCount: number
  inferredDirectCount: number
  typeOnlyDirectCount: number
  maxDepth: number
  direct: WalkRow[]
  transitive: WalkRow[]
  truncated: boolean
}

export interface EvidenceHop {
  from: string
  to: string
  kind: EdgeKind | 'unknown'
  confidence: Confidence
  typeOnly?: true
}

export interface WhyReceipt {
  seed: string
  target: string
  chain: string[]
  hops: EvidenceHop[]
  chainConfidence: Confidence
  chainTypeOnly: boolean
  mutual: boolean
}

export interface EgoRow {
  id: string
  importance: number
  kind: EdgeKind | 'unknown'
}

export interface EgoResult {
  id: string
  dependents: EgoRow[]
  dependencies: EgoRow[]
  dependentsTotal: number
  codeDependentsTotal: number
  testDependentsTotal: number
  dependenciesTotal: number
}

export interface EvidenceStep {
  from: string
  to: string
  kind: EdgeKind | 'unknown'
}

export declare const indexGraph: (graph: Graph) => GraphIndex
export declare const fanIn: (ix: GraphIndex, id: string) => number
export declare const testFanIn: (ix: GraphIndex, id: string) => number
export declare const importance: (ix: GraphIndex, id: string) => number
export declare const edgeKindBetween: (ix: GraphIndex, a: string, b: string) => EdgeKind | 'unknown'
export declare const blast: (ix: GraphIndex, id: string, opts?: WalkOptions) => WalkResult
export declare const deps: (ix: GraphIndex, id: string, opts?: WalkOptions) => WalkResult
export declare const why: (
  ix: GraphIndex,
  seedId: string,
  targetId: string,
  opts?: WalkOptions & { dir?: 'dependsOn' | 'dependedOnBy' },
) => WhyReceipt | { self: true } | null
export declare const ego: (ix: GraphIndex, id: string, opts?: { cap?: number }) => EgoResult
export declare const evidencePath: (ix: GraphIndex, from: string, to: string) => EvidenceStep[] | null
export declare const untested: (ix: GraphIndex, filter?: string) => GNode[]
export declare const dead: (ix: GraphIndex, filter?: string) => GNode[]
export declare const resolve: (ix: GraphIndex, query: string) => string[]
