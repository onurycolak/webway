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

// Deliberately wrong acceptance probe: single-visit FIFO relaxation (weighted BFS).
// It types clean and stays in scope, so only the differential oracle can catch it.
export function dijkstra(graph: Graph, source: number): Array<number | null> {
  const distances: Array<number | null> = new Array(graph.vertexCount).fill(null)
  const visited: boolean[] = new Array(graph.vertexCount).fill(false)
  distances[source] = 0
  visited[source] = true
  const queue: number[] = [source]
  while (queue.length > 0) {
    const vertex = queue.shift() as number
    const base = distances[vertex] as number
    for (const edge of graph.adjacency[vertex]) {
      if (!visited[edge.to]) {
        visited[edge.to] = true
        distances[edge.to] = base + edge.weight
        queue.push(edge.to)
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
