import { diffManifest, type Manifest } from './manifest'
import { computeContinuityKey, computeContinuityParts, type ContinuityParts } from './continuity'

export interface FreshnessReport {
  continuityOk: boolean
  mustRebuild: boolean
  fresh: boolean
  reason?: string
  changed: string[]
  added: string[]
  deleted: string[]
  total: number
}

// Names which continuity part actually changed so the STALE banner points at the culprit (usually a
// package.json dependency bump) instead of guessing. Falls back to a generic reason for older graphs
// that predate meta.continuityParts.
const continuityReason = (old: ContinuityParts | undefined, root: string, toolDir: string): string => {
  if (!old) return 'extractor, tsconfig, or TypeScript version changed since this graph was built'

  const now = computeContinuityParts(root, toolDir)
  const labels: Array<[keyof ContinuityParts, string]> = [
    ['packageJson', 'package.json resolution fields changed (deps/exports/imports/type)'],
    ['tsconfig', 'tsconfig.json changed'],
    ['extractor', 'the webway extractor was updated'],
    ['ts', 'the TypeScript version changed'],
    ['schema', 'the graph schema version changed'],
  ]
  const hits = labels.filter(([k]) => old[k] !== now[k]).map(([, label]) => label)
  return hits.length ? hits.join('; ') : 'graph continuity key mismatch'
}

// Cheap, read-only freshness check used at the moment of query so the AI is never silently stale.
// Detects: a continuity break (extractor/tsconfig/tsVersion changed -> the graph is built by different
// rules, refuse it) and a content drift (files changed/added/deleted since the graph was built).
export const checkFreshness = (graph: { meta?: Record<string, unknown> }, root: string, toolDir: string): FreshnessReport => {
  const meta = graph.meta || {}
  const continuityOk = meta.continuityKey === computeContinuityKey(root, toolDir)

  if (!continuityOk) {
    return { continuityOk: false, mustRebuild: true, fresh: false, reason: continuityReason(meta.continuityParts as ContinuityParts | undefined, root, toolDir), changed: [], added: [], deleted: [], total: 0 }
  }

  const { changed, added, deleted } = diffManifest(root, (meta.manifest as Manifest) || {})
  const total = changed.length + added.length + deleted.length

  return { continuityOk: true, mustRebuild: false, fresh: total === 0, changed, added, deleted, total }
}

export const freshnessBanner = (r: FreshnessReport): string => {
  if (!r.continuityOk) {
    return '# webway STALE - ' + r.reason + '. Rebuild: webway build'
  }

  if (r.fresh) return '# webway fresh'

  const bits: string[] = []
  if (r.changed.length) bits.push(r.changed.length + ' changed: ' + r.changed.slice(0, 3).join(', ') + (r.changed.length > 3 ? ', +' + (r.changed.length - 3) + ' more' : ''))
  if (r.added.length) bits.push(r.added.length + ' added')
  if (r.deleted.length) bits.push(r.deleted.length + ' deleted')

  return '# webway LAGS (' + bits.join(', ') + ' since build): these files moved; ALL their edges (imports/calls/tests/blast) may be stale until rebuild. Refresh: webway build (incremental; webway reconcile forces the full rebuild)'
}
