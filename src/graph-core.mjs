// Shared traversal + ranking over the code graph.
// ONE owner for "what breaks / what it needs / how important / what's the evidence",
// used by both query.ts (CLI, the AI face) and the viewer (the human face) so they never disagree.
// Pure: operates on graph = { nodes, edges, adjacency }. No IO, browser- and node-safe.

export const indexGraph = (graph) => {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const kind = new Map()
  const conf = new Map()
  const symbolsByFile = new Map()

  for (const e of graph.edges) {
    const k = e.from + '>' + e.to
    // One ordered pair can carry >1 edge kind (e.g. an `imports` AND a `wires` edge). Prefer the EXACT one,
    // so an inferred edge can never silently downgrade an exact relationship to "possible".
    if (!conf.has(k) || (conf.get(k) !== 'exact' && e.confidence === 'exact')) {
      kind.set(k, e.kind)
      conf.set(k, e.confidence)
    }
  }

  for (const n of graph.nodes) {
    if (n.id.includes('#')) {
      const list = symbolsByFile.get(n.file) || []
      list.push(n.id)
      symbolsByFile.set(n.file, list)
    }
  }

  // meta.cycles (non-trivial SCCs, computed once at build time) -> id -> cycle index, so walk() can flag a
  // dependent that is also a dependency (you are inside a dependency cycle; blast/deps among you are mutual).
  const cycleOf = new Map()
  const cycles = (graph.meta && graph.meta.cycles) || []
  for (let i = 0; i < cycles.length; i++) for (const cid of cycles[i]) cycleOf.set(cid, i)

  return { graph, byId, kind, conf, adj: graph.adjacency || {}, symbolsByFile, cycleOf }
}

// CODE fan-in = how many things depend on id, EXCLUDING test edges (what breaks if you change it).
// Folding tests into the count conflates two questions inside one integer — the same honesty split as
// exact/inferred. Verified equivalent to subtracting `tests` in-edges: every `tests` edge originates from a
// test node, and test nodes emit only `tests` edges.
export const fanIn = (ix, id) => {
  const a = ix.adj[id]
  if (!a) return 0
  let n = 0
  for (const d of a.dependedOnBy) { const nd = ix.byId.get(d); if (!nd || !nd.isTest) n++ }
  return n
}

// Tests that exercise id (the complement of code fan-in). Surfaced beside importance so blast still tells
// you which tests are affected — never silently dropped.
export const testFanIn = (ix, id) => {
  const a = ix.adj[id]
  if (!a) return 0
  let n = 0
  for (const d of a.dependedOnBy) { const nd = ix.byId.get(d); if (nd && nd.isTest) n++ }
  return n
}

// Single owner of "importance" = CODE fan-in. The seam: swap the measure here without touching callers.
// (The 2026-06-26 audit computed PageRank / betweenness / dominators / articulation points / k-core on the
// real graph and rejected all of them — each adds opacity for a signal fan-in already gives; see
// AUDIT-2026-06-26.md. The genuine win was making fan-in relation-aware, done above.)
export const importance = (ix, id) => fanIn(ix, id)

const seedsFor = (ix, id) => {
  if (id.includes('#')) return [id]

  const syms = ix.symbolsByFile.get(id) || []
  return [id, ...syms]
}

export const edgeKindBetween = (ix, a, b) => ix.kind.get(a + '>' + b) || ix.kind.get(b + '>' + a) || 'unknown'

const walk = (ix, id, dir, opts) => {
  const maxDepth = opts && opts.maxDepth != null ? opts.maxDepth : 3
  const cap = opts && opts.cap != null ? opts.cap : 40
  const seedSet = new Set(seedsFor(ix, id))
  const seedCycle = ix.cycleOf ? ix.cycleOf.get(id) : undefined // defined only if the queried node is in a cycle
  const seen = new Map() // nid -> { depth, from }: `from` is the node that first discovered nid
  const testsHit = new Map() // test id -> { depth, via }: tests are collected at every depth now, so "which tests should I run" is answerable; still tallied apart from code impact
  let frontier = [...seedSet]

  for (let d = 1; d <= maxDepth; d++) {
    const next = []

    for (const cur of frontier) {
      for (const nb of (ix.adj[cur] ? ix.adj[cur][dir] : [])) {
        if (seedSet.has(nb) || seen.has(nb)) continue

        const tn = ix.byId.get(nb)
        // walk the CODE graph only: blast asks "what CODE breaks", and a test depending on you is coverage,
        // not breakage. Tests are tallied separately (directTests) and never expand the frontier.
        if (tn && tn.isTest) { const prev = testsHit.get(nb); if (!prev || d < prev.depth) testsHit.set(nb, { depth: d, via: cur }); continue }

        seen.set(nb, { depth: d, from: cur })
        next.push(nb)
      }
    }

    frontier = next
    if (!next.length) break
  }

  // depth-1 nodes carry the real edge kind/confidence from the seed that reached them; deeper nodes are
  // transitive/inferred by definition. `from` is recorded at discovery, so there is no per-node seed rescan.
  const decorate = (nid, depth, from) => {
    let kind = 'transitive'
    let confidence = 'inferred'

    if (depth === 1) {
      const a = dir === 'dependedOnBy' ? nid : from
      const b = dir === 'dependedOnBy' ? from : nid
      kind = edgeKindBetween(ix, a, b)
      confidence = ix.conf.get(a + '>' + b) || ix.conf.get(b + '>' + a) || 'inferred'
    }

    const mutual = seedCycle !== undefined && ix.cycleOf.get(nid) === seedCycle
    return { id: nid, depth, importance: importance(ix, nid), kind, confidence, mutual }
  }

  const all = [...seen.entries()].map(([nid, info]) => decorate(nid, info.depth, info.from))
  const direct = all.filter((x) => x.depth === 1).sort((a, b) => b.importance - a.importance)
  const transitive = all.filter((x) => x.depth > 1).sort((a, b) => a.depth - b.depth || b.importance - a.importance)
  const exactDirect = direct.filter((x) => x.confidence === 'exact').length

  const tests = [...testsHit.entries()]
    .map(([id, t]) => ({ id, depth: t.depth, via: t.via }))
    .sort((a, b) => a.depth - b.depth || (a.id < b.id ? -1 : 1))

  return {
    id,
    total: all.length,
    directCount: direct.length,
    testDirectCount: tests.filter((t) => t.depth === 1).length,
    tests,
    testCount: tests.length,
    transitiveCount: transitive.length,
    exactDirectCount: exactDirect,
    inferredDirectCount: direct.length - exactDirect,
    maxDepth,
    direct: direct.slice(0, cap),
    transitive: transitive.slice(0, cap),
    truncated: direct.length > cap || transitive.length > cap,
  }
}

// who breaks if you change id (ancestors over the dependency graph)
export const blast = (ix, id, opts) => walk(ix, id, 'dependedOnBy', opts)

// what id transitively needs (descendants)
export const deps = (ix, id, opts) => walk(ix, id, 'dependsOn', opts)

// direct neighbourhood for the focus view: ring-1 dependents + ring-1 deps, ranked, capped, kind-tagged
export const ego = (ix, id, opts) => {
  const cap = opts && opts.cap ? opts.cap : 60
  const a = ix.adj[id] || { dependsOn: [], dependedOnBy: [] }

  const rank = (ids, dir) =>
    [...new Set(ids)]
      .filter((x) => ix.byId.has(x))
      .map((x) => ({ id: x, importance: importance(ix, x), kind: dir === 'out' ? edgeKindBetween(ix, id, x) : edgeKindBetween(ix, x, id) }))
      .sort((p, q) => q.importance - p.importance)

  const dependents = rank(a.dependedOnBy, 'in')
  const dependencies = rank(a.dependsOn, 'out')
  const codeDependents = dependents.filter((d) => { const n = ix.byId.get(d.id); return !(n && n.isTest) })

  return {
    id,
    dependents: dependents.slice(0, cap),
    dependencies: dependencies.slice(0, cap),
    dependentsTotal: dependents.length,
    codeDependentsTotal: codeDependents.length,
    testDependentsTotal: dependents.length - codeDependents.length,
    dependenciesTotal: dependencies.length,
  }
}

// concrete chain id -> target over dependsOn (the evidence that the link is real), with edge kinds
export const evidencePath = (ix, from, to) => {
  const prev = new Map([[from, null]])
  const q = [from]
  let head = 0 // head index instead of Array.shift (O(n) per dequeue)

  while (head < q.length) {
    const c = q[head++]
    if (c === to) break

    for (const nb of (ix.adj[c] ? ix.adj[c].dependsOn : [])) {
      if (!prev.has(nb)) {
        prev.set(nb, c)
        q.push(nb)
      }
    }
  }

  if (!prev.has(to)) return null

  const path = []
  let c = to

  while (c !== null) {
    path.unshift(c)
    c = prev.get(c)
  }

  const steps = []
  for (let i = 0; i < path.length - 1; i++) steps.push({ from: path[i], to: path[i + 1], kind: edgeKindBetween(ix, path[i], path[i + 1]) })

  return steps
}

// Exported functions worth a test, EXCLUDING genuinely symbol-exercised ones — returns BOTH weak tiers so
// the caller can split them by testedHow: 'none' (no test even imports the file) vs 'file' (a test imports
// the file but never references this function: incidental, not real coverage). The headline "untested" used
// to count only 'none', hiding the larger 'file' tier.
export const untested = (ix, filter) =>
  ix.graph.nodes.filter((n) => n.kind === 'function' && n.exported && n.testedHow !== 'symbol'
    && (!filter || n.module === filter || n.file.startsWith(filter)))

export const resolve = (ix, q) => {
  if (ix.byId.has(q)) return [q]

  const l = q.toLowerCase()
  return ix.graph.nodes.filter((n) => n.id.toLowerCase().includes(l)).map((n) => n.id)
}
