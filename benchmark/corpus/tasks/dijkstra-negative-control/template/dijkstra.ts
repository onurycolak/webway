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
  throw new Error('not implemented: ' + graph.vertexCount + ' vertices, source ' + source)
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
