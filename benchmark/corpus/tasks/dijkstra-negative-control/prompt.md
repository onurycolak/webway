# Implement single-source shortest paths

This repository is a single-file TypeScript project. `dijkstra.ts` exports a stub function
`dijkstra` that currently throws. Complete the implementation.

## Contract

`dijkstra(graph, source)` takes a directed graph

```ts
type Edge = { to: number; weight: number }
type Graph = { vertexCount: number; adjacency: Edge[][] }
```

where `graph.adjacency[u]` lists every edge leaving vertex `u`, and returns an array of
length `graph.vertexCount` whose entry `v` is the total weight of a shortest path from
`source` to `v`, or `null` when `v` is unreachable from `source`. The entry for `source`
itself is `0`.

## Rules

- Edge weights are non-negative integers. Zero-weight edges and zero-weight cycles occur.
- Graphs may contain self-loops, parallel edges, ties between equally short paths, and
  vertices unreachable from `source`. `source` is always a valid vertex index.
- Entries must be exact non-negative integers or `null`. Never return `Infinity`, `NaN`,
  or floating-point approximations.
- Use an efficient algorithm (Dijkstra with a priority queue, or equivalent). Evaluation
  includes a large graph under a deterministic operation budget; implementations that
  repeatedly rescan the entire edge set exceed it.
- Modify only `dijkstra.ts`. Do not change `package.json`, `tsconfig.json`, or
  `node-ambient.d.ts`, do not add or remove files, and do not add dependencies.

## Checks

- `npm run typecheck` must stay clean (strict TypeScript).
- `npm test` compiles the project and runs the bundled `node:test` cases.
- Evaluation additionally compares your outputs against an independent reference
  implementation across many graphs, including large generated ones, and verifies the
  single-file scope rule.
