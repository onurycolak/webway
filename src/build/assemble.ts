import * as fs from 'node:fs'
import * as path from 'node:path'
import { buildManifest, SOURCE_EXTS } from '../manifest'
import { computeCycles } from '../scc'
import { SCHEMA_VERSION, type EdgeKind, type Confidence, type GNode, type GEdge, type Graph } from '../schema'
import type { ContinuityParts } from '../continuity'
import type { FileFacts } from './extract'

// The hand-kept sidecars that shape graph presentation/wiring or its semantic overlay. Exported so the cache
// header can hold the same list — a manifest key in this set is a sidecar (never an extraction entry).
export const SIDECAR_FILES = ['webway.annotations.json', 'webway.wires.json', 'webway.flows.json']

// THE one decision: facts + sidecars -> Graph. Owns addEdge (the merge/self-loop/dedup discipline) and the
// nodes.has gate at the right altitude: extraction emits ungated candidates, assembly gates every `to` against
// the merged node set. All ordering reproduces a cold build byte-for-byte (this order's identity check).
export const assembleGraph = ({ root, toolDir, facts, tsVersion, continuityKey, continuityParts, build }: {
  root: string
  toolDir: string
  facts: Map<string, FileFacts>
  tsVersion: string
  continuityKey: string
  continuityParts: ContinuityParts
  build: { mode: 'cold' | 'incremental'; rederived: number; reused: number; checkerFiles: number; coldReason?: string }
}): Graph => {
  const edges: GEdge[] = []
  const edgeMap = new Map<string, GEdge>()

  const addEdge = (from: string, to: string, kind: EdgeKind, confidence: Confidence, flags?: { typeOnly?: boolean; reexport?: boolean }): void => {
    if (from === to) return

    const key = from + '|' + to + '|' + kind
    const existing = edgeMap.get(key)
    if (existing) {
      // A value contribution clears type-only (over-approximating runtime is the safe direction); any star marks the pair.
      if (!flags?.typeOnly) delete existing.typeOnly
      if (flags?.reexport) existing.reexport = true
      return
    }

    const edge: GEdge = { from, to, kind, confidence }
    if (flags?.typeOnly) edge.typeOnly = true
    if (flags?.reexport) edge.reexport = true
    edges.push(edge)
    edgeMap.set(key, edge)
  }

  // ALL file/test nodes first (facts order), then ALL symbol nodes — reproduces cold's insertion order (the
  // file loop precedes the collectSymbols loop). Clone every node: from 2b-3 on facts are persisted to the
  // cache, and assembly must never mutate them (tested/annotations are assembly-time truths).
  const nodeMap = new Map<string, GNode>()
  for (const f of facts.values()) {
    for (const n of f.nodes) {
      if (n.kind === 'file' || n.kind === 'test') nodeMap.set(n.id, { ...n })
    }
  }
  for (const f of facts.values()) {
    for (const n of f.nodes) {
      if (n.kind !== 'file' && n.kind !== 'test') nodeMap.set(n.id, { ...n })
    }
  }

  const fileTested = new Set<string>()
  const symbolTested = new Set<string>()

  // (a) module edges (imports + uses), per facts entry in order — cold's imports gate is vacuous (resolution
  // closure), the uses gate tests exactly this merged map.
  for (const f of facts.values()) {
    for (const e of f.moduleEdges) {
      if (nodeMap.has(e.to)) addEdge(e.from, e.to, e.kind, e.confidence, { typeOnly: e.typeOnly, reexport: e.reexport })
    }
  }

  // (b) test refs — fileTested.add is UNCONDITIONAL (matches markFileTested/markSymbolTested), the edge gated.
  // The test file's id (the tests edge `from`) is the facts key.
  for (const [relPath, f] of facts) {
    if (!f.isTest) continue

    for (const ref of f.testRefs) {
      if (ref.k === 'file') {
        fileTested.add(ref.target)
        if (nodeMap.has(ref.target)) addEdge(relPath, ref.target, 'tests', 'exact')
      } else {
        fileTested.add(ref.file)

        const sid = ref.file + '#' + ref.name
        if (nodeMap.has(sid)) {
          symbolTested.add(sid)
          addEdge(relPath, sid, 'tests', 'inferred')
        }
      }
    }
  }

  // (c) tested-tier fold over the cloned nodes.
  for (const node of nodeMap.values()) {
    if (node.kind === 'file' || node.kind === 'test') {
      node.tested = fileTested.has(node.id)
      node.testedHow = node.tested ? 'file' : 'none'
    } else {
      if (symbolTested.has(node.id)) {
        node.tested = true
        node.testedHow = 'symbol'
      } else if (fileTested.has(node.file)) {
        node.tested = true
        node.testedHow = 'file'
      }
    }
  }

  // (d) call edges — nodeMap.has(to) is vacuous in cold (calleeId returns only recorded ids), kept as the same
  // gate at the right altitude.
  for (const f of facts.values()) {
    for (const e of f.callEdges) {
      if (nodeMap.has(e.to)) addEdge(e.from, e.to, e.kind, e.confidence)
    }
  }

  // (e) sidecars: the optional hand-kept layers must never abort the build on a typo: a malformed file is
  // reported by name and skipped (the graph doesn't depend on annotations/wires). Annotations mutate the CLONES.
  const loadOptionalJson = (p: string, label: string): unknown => {
    if (!fs.existsSync(p)) return null
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'))
    } catch (e) {
      process.stderr.write('skipping malformed ' + label + ' (' + p + '): ' + (e instanceof Error ? e.message : String(e)) + '\n')
      return null
    }
  }

  // Hand-kept sidecars live in the analyzed repo (committable + PR-reviewable), not in the tool dir.
  const annPath = path.join(root, 'webway.annotations.json')
  const orphanAnnotations: string[] = []
  const ann = loadOptionalJson(annPath, 'webway.annotations.json') as Record<string, Record<string, unknown>> | null

  if (ann) {
    for (const [id, data] of Object.entries(ann)) {
      const target = nodeMap.get(id)
      if (target) target.annotations = data
      else orphanAnnotations.push(id)
    }
  }

  // Hand-kept sidecar in the analyzed repo (committable + PR-reviewable), not in the tool dir.
  const wiresPath = path.join(root, 'webway.wires.json')
  let wireCount = 0
  const wiresSkipped: string[] = []
  const wires = loadOptionalJson(wiresPath, 'webway.wires.json') as Array<{ from: string; to: string; note?: string }> | null

  if (wires) {
    for (const w of wires) {
      if (nodeMap.has(w.from) && nodeMap.has(w.to)) {
        addEdge(w.from, w.to, 'wires', 'inferred')
        wireCount++
      } else {
        wiresSkipped.push(w.from + ' -> ' + w.to)
      }
    }
  }

  // Canonical order (THE 2b decision, after ALL edges are merged): sort nodes by id and edges by (from,to,kind)
  // with plain compares (never localeCompare — locale-dependent) so a warm incremental build is byte-identical to
  // a cold build of the same tree and webway.json diffs cleanly; everything downstream (adjacency, cycles, manifest
  // keys, meta counts) derives from these sorted structures. Free — consumers are Map/Set-based and order-agnostic
  // (graph-core.mjs:13-23, query sorts its own output). Sorts the SAME clones the tested fold + annotations mutated.
  const nodeList = [...nodeMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  edges.sort((a, b) => {
    if (a.from !== b.from) return a.from < b.from ? -1 : 1
    if (a.to !== b.to) return a.to < b.to ? -1 : 1
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1
    return 0
  })

  const adjacency: Graph['adjacency'] = {}
  const ensure = (id: string) => (adjacency[id] ??= { dependsOn: [], dependedOnBy: [] })

  for (const e of edges) {
    ensure(e.from).dependsOn.push(e.to)
    ensure(e.to).dependedOnBy.push(e.from)
  }

  for (const v of Object.values(adjacency)) {
    v.dependsOn = [...new Set(v.dependsOn)]
    v.dependedOnBy = [...new Set(v.dependedOnBy)]
  }

  const cycles = computeCycles(nodeList.map((n) => n.id), adjacency)

  // Runtime cycles: SCCs over VALUE edges only. A type-only edge is real compile-time coupling (it stays in
  // blast/deps/importance/mutual), but TypeScript erases it, so a cycle that needs it to close has no runtime
  // init hazard. Derived from the same sorted edges as `adjacency`, so warm/cold byte-identity holds.
  const runtimeAdjacency: Graph['adjacency'] = {}
  const ensureRt = (id: string) => (runtimeAdjacency[id] ??= { dependsOn: [], dependedOnBy: [] })
  for (const e of edges) {
    if (e.typeOnly) continue
    ensureRt(e.from).dependsOn.push(e.to)
    ensureRt(e.to).dependedOnBy.push(e.from)
  }
  for (const v of Object.values(runtimeAdjacency)) {
    v.dependsOn = [...new Set(v.dependsOn)]
    v.dependedOnBy = [...new Set(v.dependedOnBy)]
  }
  const runtimeCycles = computeCycles(nodeList.map((n) => n.id), runtimeAdjacency)

  const fileRels = nodeList.filter((n) => n.kind === 'file' || n.kind === 'test').map((n) => n.id)
  // Sidecars shape the graph, so the gate must see their drift (edit them -> the manifest LAGS until rebuild).
  const sidecars = SIDECAR_FILES.filter((f) => fs.existsSync(path.join(root, f)))
  // "untested" = exported functions with NO SYMBOL test (none + file-incidental), matching `query untested` and
  // graph-core.untested(). The strict no-test-at-all tier is untested - weaklyTested.
  const untestedSource = nodeList.filter((n) => n.kind === 'function' && n.exported && n.testedHow !== 'symbol').length
  const weaklyTestedSource = nodeList.filter((n) => n.kind === 'function' && n.exported && n.testedHow === 'file').length

  const graph: Graph = {
    meta: {
      root,
      tsVersion,
      fileCount: nodeList.filter((n) => n.kind === 'file' || n.kind === 'test').length,
      symbolCount: nodeList.filter((n) => n.kind === 'function' || n.kind === 'class' || n.kind === 'const').length,
      nodeCount: nodeList.length,
      edgeCount: edges.length,
      edgeKinds: {
        imports: edges.filter((e) => e.kind === 'imports').length,
        uses: edges.filter((e) => e.kind === 'uses').length,
        calls: edges.filter((e) => e.kind === 'calls').length,
        tests: edges.filter((e) => e.kind === 'tests').length,
        wires: edges.filter((e) => e.kind === 'wires').length,
      },
      untestedExportedFunctions: untestedSource,
      weaklyTestedExportedFunctions: weaklyTestedSource,
      cycles,
      runtimeCycles, // additive meta (0.6.0), schema stays 7 — same precedent as `build` below
      wiresLoaded: wireCount,
      wiresSkipped,
      orphanAnnotations,
      builtAt: new Date().toISOString(),
      schemaVersion: SCHEMA_VERSION,
      // The builtin eats its own protocol (SPEC.md): 'webway-ts' is the reserved producer name; sourceExts
      // feeds impact/rank's diff filter through the same meta a foreign extractor would declare.
      extractor: { name: 'webway-ts', version: ((): string => { try { return String((JSON.parse(fs.readFileSync(path.join(toolDir, 'package.json'), 'utf8')) as { version?: unknown }).version ?? '0') } catch { return '0' } })(), sourceExts: SOURCE_EXTS },
      build, // additive observability (mode + counts); schema stays 7 (no node/edge shape change).
      continuityKey,
      continuityParts,
      manifest: buildManifest(root, [...fileRels, ...sidecars]),
      note: 'Structural graph from the TypeScript compiler. imports + uses + file-level test edges = exact; calls + symbol-precise test edges + wires = inferred. uses = a named import/re-export specifier resolved to its declaring symbol (file -> symbol). Edges may carry typeOnly (compile-time-only import: real breakage, no runtime impact) and reexport (star re-export republishes the target module). importance = distinct dependent CODE files (a file that both imports and calls one symbol counts once); tests excluded and surfaced separately. Symbol nodes carry line..endLine. "tested" = a test imports the file (file) or exercises the named symbol (symbol); NOT coverage. untestedExportedFunctions = no symbol test (none + file-incidental); weaklyTestedExportedFunctions = the file-incidental subset. meta.cycles = non-trivial dependency cycles. meta.runtimeCycles = the subset over value edges only (a cycle absent there is closed by type-only edges: compile-time placement, no runtime hazard). meta.manifest + continuityKey drive the freshness gate.',
    },
    nodes: nodeList,
    edges,
    adjacency,
  }

  return graph
}
