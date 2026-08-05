// THE graph data contract: the shape every consumer (build.ts writes it; query.ts + graph-core + the viewer
// read it) relies on, co-located with the version that gates it — so a shape change and its version bump
// can't drift into separate files and fall out of sync. graph-core.mjs is deliberately plain JS (browser-
// inlined) and operates on this shape structurally rather than importing it.

// Bump when the graph shape or extraction semantics change in a way old graphs can't be trusted under.
// 5->6: meta.cycles (Tarjan SCCs) + weaklyTestedExportedFunctions; importance = code fan-in (test edges excluded).
// 6->7: exact file->symbol 'uses' edges (named import/re-export specifiers), GEdge.typeOnly + GEdge.reexport, GNode.endLine (symbols), NewExpression calls, importance = distinct dependent code files.
// 7 additive (0.6.0, no bump): meta.runtimeCycles = SCCs over value edges only; meta.cycles keeps the full-graph
// SCCs (compile-time mutuality). Old v7 graphs lack the key; consumers fall back to meta.cycles.
export const SCHEMA_VERSION = 7

const LOWER_HEX = '0123456789abcdef'
export const isGitBlobSha = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length !== 40) return false
  for (const char of value) if (!LOWER_HEX.includes(char)) return false
  return true
}

export type NodeKind = 'file' | 'function' | 'class' | 'const' | 'test'
export type EdgeKind = 'imports' | 'uses' | 'calls' | 'tests' | 'wires'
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
  endLine?: number // symbol declaration span end, groundwork for diff->symbol mapping; absent on file nodes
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
  // typeOnly/reexport emitted only when true — a 3MB self-graph must not grow false flags on every edge.
  typeOnly?: true
  reexport?: true
}

export interface Graph {
  meta: Record<string, unknown>
  nodes: GNode[]
  edges: GEdge[]
  adjacency: Record<string, { dependsOn: string[]; dependedOnBy: string[] }>
}
