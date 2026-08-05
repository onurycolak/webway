// Shared traversal + ranking over the code graph.
// ONE owner for "what breaks / what it needs / how important / what's the evidence",
// used by both query.ts (CLI, the AI face) and the viewer (the human face) so they never disagree.
// Pure: operates on graph = { nodes, edges, adjacency }. No IO, browser- and node-safe.

export const indexGraph = (graph) => {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const kind = new Map()
  const conf = new Map()
  const typeOnly = new Map()
  const symbolsByFile = new Map()

  for (const e of graph.edges) {
    const k = e.from + '>' + e.to
    // One ordered pair can carry >1 edge kind (e.g. an `imports` AND a `wires` edge). Prefer the EXACT one,
    // so an inferred edge can never silently downgrade an exact relationship to "possible".
    if (!conf.has(k) || (conf.get(k) !== 'exact' && e.confidence === 'exact')) {
      kind.set(k, e.kind)
      conf.set(k, e.confidence)
    }
    // pair is type-only iff EVERY edge on it is — one runtime edge proves runtime.
    typeOnly.set(k, (typeOnly.has(k) ? typeOnly.get(k) : true) && !!e.typeOnly)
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

  // A conforming producer may omit adjacency (SPEC.md): derive it exactly as assembly does — edge-order fold,
  // Set-dedup — so an adjacency-less graph answers byte-identically to one that shipped it. The old `|| {}`
  // fallback made such graphs answer EMPTILY (blast finds nobody): silent-wrong, worse than a crash.
  let adj = graph.adjacency
  if (!adj) {
    adj = {}
    const ensure = (id) => (adj[id] ??= { dependsOn: [], dependedOnBy: [] })
    for (const e of graph.edges) {
      if (e.from === e.to) continue
      ensure(e.from).dependsOn.push(e.to)
      ensure(e.to).dependedOnBy.push(e.from)
    }
    for (const v of Object.values(adj)) {
      v.dependsOn = [...new Set(v.dependsOn)]
      v.dependedOnBy = [...new Set(v.dependedOnBy)]
    }
  }

  return { graph, byId, kind, conf, typeOnly, adj, symbolsByFile, cycleOf }
}

// CODE fan-in = how many DISTINCT DEPENDENT FILES break if you change id, EXCLUDING tests. After symbol-level
// uses, one real dependency appears as two nodes (the importing FILE via uses + the calling SYMBOL via calls);
// counting nodes would score called imports twice. Distinct dependent files = "how many files break" — tests
// still excluded (same honesty split); unknown ids still count as themselves (defensive, matches today).
export const fanIn = (ix, id) => {
  const a = ix.adj[id]
  if (!a) return 0
  const files = new Set()
  for (const d of a.dependedOnBy) {
    const nd = ix.byId.get(d)
    if (nd && nd.isTest) continue
    files.add(nd ? (nd.file || d) : d)
  }
  return files.size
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
  const seen = new Map() // nid -> { depth, from, chainExact, chainTypeOnly }: `from` first discovered nid; chain* carry the discovery-path confidence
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

        // carry the discovery-path facts forward at O(1): the row is exact iff EVERY hop so far is exact, and
        // type-only iff ANY hop is (a compile-only link gates runtime propagation). Same pair orientation as decorate.
        const a = dir === 'dependedOnBy' ? nb : cur
        const b = dir === 'dependedOnBy' ? cur : nb
        const hopConf = ix.conf.get(a + '>' + b) || ix.conf.get(b + '>' + a) || 'inferred'
        const hopTypeOnly = !!(ix.typeOnly.get(a + '>' + b) ?? ix.typeOnly.get(b + '>' + a))
        const parentExact = seedSet.has(cur) ? true : seen.get(cur).chainExact
        const parentTypeOnly = seedSet.has(cur) ? false : seen.get(cur).chainTypeOnly
        seen.set(nb, { depth: d, from: cur, chainExact: parentExact && hopConf === 'exact', chainTypeOnly: parentTypeOnly || hopTypeOnly })
        next.push(nb)
      }
    }

    frontier = next
    if (!next.length) break
  }

  // depth-1 rows carry the real edge kind/confidence from the seed that reached them; deeper rows carry their
  // DISCOVERY PATH's confidence — exact only when every hop is exact (an under-approximation: BFS records one
  // shortest path, other paths may exist), and type-only when any hop is (a compile-only link gates runtime
  // propagation). `from` is recorded at discovery, so there is no per-node seed rescan.
  const decorate = (nid, info) => {
    const from = info.from
    let kind = 'transitive'
    let confidence = info.chainExact ? 'exact' : 'inferred'
    let typeOnly = !!info.chainTypeOnly

    if (info.depth === 1) {
      const a = dir === 'dependedOnBy' ? nid : from
      const b = dir === 'dependedOnBy' ? from : nid
      kind = edgeKindBetween(ix, a, b)
      confidence = ix.conf.get(a + '>' + b) || ix.conf.get(b + '>' + a) || 'inferred'
      typeOnly = !!(ix.typeOnly.get(a + '>' + b) ?? ix.typeOnly.get(b + '>' + a))
    }

    const mutual = seedCycle !== undefined && ix.cycleOf.get(nid) === seedCycle
    const row = { id: nid, depth: info.depth, importance: importance(ix, nid), kind, confidence, mutual, via: from }
    if (typeOnly) row.typeOnly = true // omit when false — a 3MB self-graph must not grow false flags on every row
    return row
  }

  const all = [...seen.entries()].map(([nid, info]) => decorate(nid, info))
  const direct = all.filter((x) => x.depth === 1).sort((a, b) => b.importance - a.importance)
  const transitive = all.filter((x) => x.depth > 1).sort((a, b) => a.depth - b.depth || b.importance - a.importance)
  const exactDirect = direct.filter((x) => x.confidence === 'exact').length

  const tests = [...testsHit.entries()]
    .map(([id, t]) => ({ id, depth: t.depth, via: t.via }))
    .sort((a, b) => a.depth - b.depth || (a.id < b.id ? -1 : 1))

  const result = {
    id,
    total: all.length,
    directCount: direct.length,
    testDirectCount: tests.filter((t) => t.depth === 1).length,
    tests,
    testCount: tests.length,
    transitiveCount: transitive.length,
    exactDirectCount: exactDirect,
    inferredDirectCount: direct.length - exactDirect,
    typeOnlyDirectCount: direct.filter((x) => x.typeOnly).length,
    maxDepth,
    direct: direct.slice(0, cap),
    transitive: transitive.slice(0, cap),
    truncated: direct.length > cap || transitive.length > cap,
  }
  // trace exposes the walk's own bookkeeping so why() can rebuild an evidence chain from the SAME parent
  // pointers that produced the answer; attached ONLY under trace so blast/deps --json output stays clean.
  if (opts && opts.trace) {
    result.seenMap = seen
    result.testsMap = testsHit
    result.seedSet = seedSet
  }
  return result
}

// who breaks if you change id (ancestors over the dependency graph)
export const blast = (ix, id, opts) => walk(ix, id, 'dependedOnBy', opts)

// what id transitively needs (descendants)
export const deps = (ix, id, opts) => walk(ix, id, 'dependsOn', opts)

// The evidence chain behind ONE blast/deps answer: the discovery path walk() actually took to reach target,
// rebuilt from its recorded `from` pointers (not a fresh search). Invariant: chain[i] depends on chain[i+1].
export const why = (ix, seedId, targetId, opts) => {
  const dir = opts && opts.dir === 'dependsOn' ? 'dependsOn' : 'dependedOnBy'
  const maxDepth = opts && opts.maxDepth != null ? opts.maxDepth : 3
  const w = walk(ix, seedId, dir, { maxDepth, cap: 0, trace: true })
  const seenMap = w.seenMap
  const testsMap = w.testsMap
  const seedSet = w.seedSet

  if (seedSet.has(targetId)) return { self: true } // target is inside the seed expansion — no chain to draw

  let ids
  if (seenMap.has(targetId)) {
    ids = [targetId]
  } else if (testsMap.has(targetId)) {
    ids = [targetId, testsMap.get(targetId).via] // first hop is the tests edge; then follow the code path from via
  } else {
    return null // unreached within maxDepth
  }

  // follow `from` back to a seed member (inclusive); bounded defensively so a corrupt map cannot spin forever
  let cur = ids[ids.length - 1]
  for (let i = 0; i < maxDepth + 3 && !seedSet.has(cur); i++) {
    const info = seenMap.get(cur)
    if (!info) break
    cur = info.from
    ids.push(cur)
  }

  // assembled order is target-first…seed-last (correct for dependedOnBy); deps reverses so chain[i] depends on chain[i+1]
  const chain = dir === 'dependsOn' ? [...ids].reverse() : ids

  const hops = []
  for (let i = 0; i < chain.length - 1; i++) {
    const f = chain[i]
    const t = chain[i + 1]
    const hop = {
      from: f,
      to: t,
      kind: ix.kind.get(f + '>' + t) || ix.kind.get(t + '>' + f) || 'unknown',
      confidence: ix.conf.get(f + '>' + t) || ix.conf.get(t + '>' + f) || 'inferred',
    }
    if (ix.typeOnly.get(f + '>' + t) ?? ix.typeOnly.get(t + '>' + f)) hop.typeOnly = true
    hops.push(hop)
  }

  return {
    seed: seedId,
    target: targetId,
    chain,
    hops,
    chainConfidence: hops.every((h) => h.confidence === 'exact') ? 'exact' : 'inferred',
    chainTypeOnly: hops.some((h) => h.typeOnly),
    mutual: ix.cycleOf.get(seedId) !== undefined && ix.cycleOf.get(seedId) === ix.cycleOf.get(targetId),
  }
}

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

// Deletion candidates ONLY: exported symbols with zero in-edges of ANY kind (uses/calls/tests/wires).
// A tests-in edge protects too — tested code is not safe-to-delete. The graph cannot see dynamic access,
// same-file non-call references, or external consumers; surfacing those caveats is the caller's duty.
export const dead = (ix, filter) =>
  ix.graph.nodes.filter((n) => n.id.includes('#') && n.exported && !n.isTest
    && !(ix.adj[n.id] && ix.adj[n.id].dependedOnBy.length)
    && (!filter || n.module === filter || n.file.startsWith(filter)))

export const resolve = (ix, q) => {
  if (ix.byId.has(q)) return [q]

  const l = q.toLowerCase()
  return ix.graph.nodes.filter((n) => n.id.toLowerCase().includes(l)).map((n) => n.id)
}
