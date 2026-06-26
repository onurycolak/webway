// THE graph data contract: the shape every consumer (build.ts writes it; query.ts + graph-core + the viewer
// read it) relies on, co-located with the version that gates it — so a shape change and its version bump
// can't drift into separate files and fall out of sync. graph-core.mjs is deliberately plain JS (browser-
// inlined) and operates on this shape structurally rather than importing it.

// Bump when the graph shape or extraction semantics change in a way old graphs can't be trusted under.
// 5->6: meta.cycles (Tarjan SCCs) + weaklyTestedExportedFunctions; importance = code fan-in (test edges excluded).
export const SCHEMA_VERSION = 6

export type NodeKind = 'file' | 'function' | 'class' | 'const' | 'test'
export type EdgeKind = 'imports' | 'calls' | 'tests' | 'wires'
export type Confidence = 'exact' | 'inferred'
export type TestedHow = 'symbol' | 'file' | 'none'

export interface GNode {
  id: string
  kind: NodeKind
  name: string
  file: string
  dir: string
  module: string
  line: number
  exported: boolean
  isTest: boolean
  tested: boolean
  testedHow: TestedHow
  annotations?: Record<string, unknown>
}

export interface GEdge {
  from: string
  to: string
  kind: EdgeKind
  confidence: Confidence
}

export interface Graph {
  meta: Record<string, unknown>
  nodes: GNode[]
  edges: GEdge[]
  adjacency: Record<string, { dependsOn: string[]; dependedOnBy: string[] }>
}
