import { diffManifest, type Manifest } from './manifest'
import { computeContinuityKey, computeContinuityParts, type ContinuityParts } from './continuity'
import { SCHEMA_VERSION } from './schema'

export interface FreshnessReport {
  continuityOk: boolean
  mustRebuild: boolean
  fresh: boolean
  reason?: string
  changed: string[]
  added: string[]
  deleted: string[]
  total: number
  extractorOwned?: string // 'name@version' when the graph came from a foreign extractor (SPEC.md meta.extractor)
  // Who verified continuity: 'verified' = this reader recomputed it (native); 'extractor-owned' = the foreign
  // producer's obligation, banner names it; 'unknown' = nothing verifiable (no manifest / no identity).
  continuity?: 'verified' | 'extractor-owned' | 'unknown'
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

  // Foreign-extractor graphs (SPEC.md): meta.extractor names a producer that is not the built-in TS extractor.
  // The reader CANNOT recompute a foreign producer's build rules, so continuity is the producer's obligation —
  // the banner says whose. What the reader still owns outright: the contract version (schemaVersion — a
  // mismatch refuses like any continuity break) and byte-based manifest drift (changed/deleted stay exact and
  // live; the tsconfig-driven added-scan is skipped — a foreign tree has no tsconfig to enumerate).
  const ext = meta.extractor as { name?: unknown; version?: unknown; rulesFiles?: unknown } | undefined
  if (ext && typeof ext.name === 'string' && ext.name !== 'webway-ts') {
    const label = ext.name + (typeof ext.version === 'string' && ext.version ? '@' + ext.version : '')
    if (meta.schemaVersion !== SCHEMA_VERSION) {
      return { continuityOk: false, mustRebuild: true, fresh: false, reason: 'graph schema v' + String(meta.schemaVersion) + ', this reader speaks v' + SCHEMA_VERSION + ' (extractor-owned graph: ' + label + ')', changed: [], added: [], deleted: [], total: 0, extractorOwned: label, continuity: 'extractor-owned' }
    }
    // No usable manifest -> drift is UNKNOWABLE. The gate must never say fresh when it cannot know: verbs
    // still answer (exit 0), but under an explicit UNKNOWN banner, and fresh stays false.
    const manifest = meta.manifest as Manifest | undefined
    if (!manifest || typeof manifest !== 'object' || Object.keys(manifest).length === 0) {
      return { continuityOk: true, mustRebuild: false, fresh: false, reason: 'no manifest — drift since build is undetectable; emit meta.manifest (see SPEC.md)', changed: [], added: [], deleted: [], total: 0, extractorOwned: label, continuity: 'unknown' }
    }
    const { changed, added, deleted } = diffManifest(root, manifest, { skipAdded: true })
    // rulesFiles = the foreign tsconfig-equivalent: manifest entries whose byte-drift means "built by different
    // rules" — escalate LAGS to the exit-3 refusal, riding the SAME hashing (a severity tag, not a mechanism).
    const rules = Array.isArray(ext.rulesFiles) ? (ext.rulesFiles as unknown[]).filter((r): r is string => typeof r === 'string') : []
    const ruleHit = [...changed, ...deleted].find((f) => rules.includes(f))
    if (ruleHit) {
      return { continuityOk: false, mustRebuild: true, fresh: false, reason: 'extractor config changed (' + ruleHit + ') — rebuild with ' + label, changed, added, deleted, total: changed.length + added.length + deleted.length, extractorOwned: label, continuity: 'extractor-owned' }
    }
    const total = changed.length + added.length + deleted.length
    return { continuityOk: true, mustRebuild: false, fresh: total === 0, changed, added, deleted, total, extractorOwned: label, continuity: 'extractor-owned' }
  }

  // Fail closed on an UNIDENTIFIED graph: neither the builtin's continuity key nor a foreign identity. Taking
  // the native path would print a misleading "rebuild: webway build" on, say, a Go repo.
  if (typeof meta.continuityKey !== 'string') {
    return { continuityOk: false, mustRebuild: true, fresh: false, reason: "graph carries neither webway's continuity key nor a meta.extractor identity — cannot verify build rules. Foreign producers must set meta.extractor (see SPEC.md); for a webway graph, rebuild: webway build", changed: [], added: [], deleted: [], total: 0, continuity: 'unknown' }
  }

  const continuityOk = meta.continuityKey === computeContinuityKey(root, toolDir)

  if (!continuityOk) {
    return { continuityOk: false, mustRebuild: true, fresh: false, reason: continuityReason(meta.continuityParts as ContinuityParts | undefined, root, toolDir), changed: [], added: [], deleted: [], total: 0, continuity: 'verified' }
  }

  const { changed, added, deleted } = diffManifest(root, (meta.manifest as Manifest) || {})
  const total = changed.length + added.length + deleted.length

  return { continuityOk: true, mustRebuild: false, fresh: total === 0, changed, added, deleted, total, continuity: 'verified' }
}

export const freshnessBanner = (r: FreshnessReport): string => {
  if (!r.continuityOk) {
    return '# webway STALE - ' + r.reason + '. Rebuild: webway build'
  }

  // The extractor-owned suffix keeps the honesty visible on every answer over a foreign graph: continuity
  // (and added-file detection) belong to the producer; changed/deleted drift is still the reader's own hashing.
  const owned = r.extractorOwned ? ' (continuity extractor-owned: ' + r.extractorOwned + ')' : ''
  if (r.continuity === 'unknown') return '# webway UNKNOWN — ' + (r.reason || 'freshness unknowable') + owned
  if (r.fresh) return '# webway fresh' + owned

  const bits: string[] = []
  if (r.changed.length) bits.push(r.changed.length + ' changed: ' + r.changed.slice(0, 3).join(', ') + (r.changed.length > 3 ? ', +' + (r.changed.length - 3) + ' more' : ''))
  if (r.added.length) bits.push(r.added.length + ' added')
  if (r.deleted.length) bits.push(r.deleted.length + ' deleted')

  // "everything derived from them", not "ALL their edges": a drifted semantic sidecar (flows/annotations) has facts, not edges.
  return '# webway LAGS (' + bits.join(', ') + ' since build): these files moved; everything derived from them (edges, tests, sidecar facts) may be stale until rebuild. Refresh: ' + (r.extractorOwned ? 're-run the producing extractor (' + r.extractorOwned + ')' : 'webway build (incremental; webway reconcile forces the full rebuild)') + owned
}
