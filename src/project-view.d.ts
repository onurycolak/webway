import type { FlowAtlas } from './flow'
import type { Graph, TestedHow } from './schema'

export interface ProjectFileView {
  id: string
  name: string
  file: string
  testedHow: TestedHow
  directDependents: number
  possibleDependents: number
  functionsWithoutSymbolTests: number
  scope: 'application' | 'tooling'
}

export interface ProjectRelationship {
  from: string
  to: string
  count: number
  sourceFiles: number
  targetFiles: number
  typeOnly: number
  exact: number
  inferred: number
  pairs: Array<{ from: string; to: string; typeOnly: boolean; confidence: 'exact' | 'inferred' }>
}

export interface ProjectAreaView {
  id: string
  name: string
  files: ProjectFileView[]
  fileCount: number
  testedFiles: number
  untestedFiles: number
  functionsWithoutSymbolTests: number
  entryCount: number
  internalImports: number
  testEdges: number
  testFiles: number
  dependsOn: ProjectRelationship[]
  usedBy: ProjectRelationship[]
}

export interface ProjectViewModel {
  summary: { codeFiles: number; testFiles: number; areas: number; primaryAreas: number; hiddenAreas: number; imports: number; areaRelationships: number }
  entries: Array<{ id: string; kind: string; kindLabel: string; name: string; target: string; entryNodeId: string | null; evidence: string[]; gaps: number }>
  effects: unknown[]
  flows: unknown[]
  areas: ProjectAreaView[]
  primaryAreaIds: string[]
  relationships: ProjectRelationship[]
  risks: Array<ProjectFileView & { area: string }>
  selectedArea: string | null
  knowledge: { scannedKinds: string[]; partialKinds: string[]; unavailableKinds: string[]; effects: string; flows: string }
}

export declare const buildProjectViewModel: (graph: Graph, flow: FlowAtlas | null) => ProjectViewModel
