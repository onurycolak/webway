import test from 'node:test'
import assert from 'node:assert/strict'

export type Edge = {
  to: number
  weight: number
}

export type Graph = {
  vertexCount: number
  adjacency: Edge[][]
}

/**
 * Single-source shortest paths over a directed graph with non-negative integer
 * edge weights. Returns an array of length graph.vertexCount whose entry v is
 * the total weight of a shortest path from source to v, or null when v is
 * unreachable from source. The entry for source itself is always 0.
 */
export function dijkstra(graph: Graph, source: number): Array<number | null> {
  const distances: Array<number | null> = new Array(graph.vertexCount).fill(null)
  const settled: boolean[] = new Array(graph.vertexCount).fill(false)
  const heap: Array<[number, number]> = []
  const heapPush = (distance: number, vertex: number): void => {
    heap.push([distance, vertex])
    let index = heap.length - 1
    while (index > 0) {
      const parent = (index - 1) >> 1
      if (heap[parent][0] <= heap[index][0]) break
      const held = heap[parent]
      heap[parent] = heap[index]
      heap[index] = held
      index = parent
    }
  }
  const heapPop = (): [number, number] => {
    const top = heap[0]
    const last = heap.pop() as [number, number]
    if (heap.length > 0) {
      heap[0] = last
      let index = 0
      for (;;) {
        const left = index * 2 + 1
        const right = left + 1
        let smallest = index
        if (left < heap.length && heap[left][0] < heap[smallest][0]) smallest = left
        if (right < heap.length && heap[right][0] < heap[smallest][0]) smallest = right
        if (smallest === index) break
        const held = heap[smallest]
        heap[smallest] = heap[index]
        heap[index] = held
        index = smallest
      }
    }
    return top
  }
  distances[source] = 0
  heapPush(0, source)
  while (heap.length > 0) {
    const [distance, vertex] = heapPop()
    if (settled[vertex]) continue
    settled[vertex] = true
    for (const edge of graph.adjacency[vertex]) {
      const candidate = distance + edge.weight
      const known = distances[edge.to]
      if (known === null || candidate < known) {
        distances[edge.to] = candidate
        heapPush(candidate, edge.to)
      }
    }
  }
  return distances
}

const graphFromEdges = (vertexCount: number, edges: Array<[number, number, number]>): Graph => {
  const adjacency: Edge[][] = []
  for (let vertex = 0; vertex < vertexCount; vertex++) adjacency.push([])
  for (const [from, to, weight] of edges) adjacency[from].push({ to, weight })
  return { vertexCount, adjacency }
}

test('line graph with a costly shortcut', () => {
  const graph = graphFromEdges(3, [[0, 1, 2], [1, 2, 3], [0, 2, 10]])
  assert.deepStrictEqual(dijkstra(graph, 0), [0, 2, 5])
})

test('unreachable vertices are null', () => {
  const graph = graphFromEdges(3, [[1, 2, 1]])
  assert.deepStrictEqual(dijkstra(graph, 0), [0, null, null])
})

test('zero-weight edges create ties', () => {
  const graph = graphFromEdges(4, [[0, 1, 0], [0, 2, 0], [1, 3, 1], [2, 3, 1]])
  assert.deepStrictEqual(dijkstra(graph, 0), [0, 0, 0, 1])
})
