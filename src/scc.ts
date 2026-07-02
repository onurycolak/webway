import { type Graph } from './schema'

// Tarjan SCC over the dependsOn graph (iterative, O(V+E)) -> non-trivial cycles (size > 1). A typical codebase
// is ~99% a DAG; the few real cycles are design smells AND make blast/deps mutual among their members, so meta.cycles
// surfaces them and graph-core flags 'mutual'. NOT condensed into super-nodes: far too few nodes to be worth it.
// Takes the node-id set + adjacency it reads (rather than closing over build.ts state) so it stands alone.
export const computeCycles = (nodeIds: Iterable<string>, adjacency: Graph['adjacency']): string[][] => {
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  let idx = 0
  const sccs: string[][] = []

  for (const start of nodeIds) {
    if (index.has(start)) continue
    const work: Array<{ v: string; i: number }> = [{ v: start, i: 0 }]

    while (work.length) {
      const frame = work[work.length - 1]!
      const v = frame.v

      if (frame.i === 0) {
        index.set(v, idx)
        low.set(v, idx)
        idx++
        stack.push(v)
        onStack.add(v)
      }

      const succ = adjacency[v] ? adjacency[v]!.dependsOn : []
      if (frame.i < succ.length) {
        const w = succ[frame.i]!
        frame.i++
        if (!index.has(w)) work.push({ v: w, i: 0 })
        else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!))
      } else {
        if (low.get(v) === index.get(v)) {
          const comp: string[] = []
          for (;;) {
            const w = stack.pop()!
            onStack.delete(w)
            comp.push(w)
            if (w === v) break
          }
          if (comp.length > 1) sccs.push(comp)
        }
        work.pop()
        if (work.length) {
          const p = work[work.length - 1]!.v
          low.set(p, Math.min(low.get(p)!, low.get(v)!))
        }
      }
    }
  }

  return sccs.sort((a, b) => b.length - a.length)
}
