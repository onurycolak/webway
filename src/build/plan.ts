import * as ts from 'typescript'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { diffManifest } from '../manifest'
import type { BuildCache } from './cache'
import type { FileFacts } from './extract'
import { isGlobalish, makeRawResolver, makeResolver, ownSurfaceOf } from './extract'

// plan.ts hides ONE decision: which files must be re-derived. Bias throughout: under-invalidation is unforgivable,
// over-invalidation costs milliseconds — so every doubt returns cold, which is always available and correct.

// An id is 'file' or 'file#name'; the dependents relation is file-granular, so strip any symbol suffix.
const fileOf = (id: string): string => {
  const h = id.indexOf('#')
  return h === -1 ? id : id.slice(0, h)
}

// Pure: the files whose facts must be re-derived, given the dirty set and the subset whose export SURFACE flipped
// (surfaceChanged0). dependents is built from the cache ONLY and counts every extracted kind — uses edges land in
// files nothing imports (barrel chains), calls reach through namespace imports, testRefs carry tested truths;
// wires are sidecar-authored and never appear in entries.
export const propagate = (entries: Record<string, FileFacts>, dirty: Set<string>, surfaceChanged0: Set<string>): Set<string> => {
  const dependents: Record<string, string[]> = {}
  const add = (target: string, from: string): void => {
    if (!dependents[target]) dependents[target] = []
    dependents[target].push(from)
  }

  for (const f of Object.keys(entries)) {
    const e = entries[f]
    for (const edge of e.moduleEdges) add(fileOf(edge.to), f)
    for (const edge of e.callEdges) add(fileOf(edge.to), f)
    for (const ref of e.testRefs) add(ref.k === 'file' ? ref.target : ref.file, f)
  }

  const recompute = new Set(dirty)
  const flagged = new Set(surfaceChanged0)
  const queue = [...surfaceChanged0]

  // Monotone worklist: a dependent always joins recompute, but the flagged frontier advances ONLY through a
  // re-export conduit (g literally republishes f), so a plain surface change reaches direct dependents and stops.
  // (a) Termination: flagged grows monotonically over the finite entry set, each file pushed at most once on its
  // false->true flip -> O(N+E). (b) CACHED republishTargets are sound: an enqueued-but-unchanged file's surface is
  // a pure function of unchanged bytes + resolution, and resolution is frozen within a plan (adds/deletes/options
  // changes all force cold), so no feedback pass is needed; a dirty file's OWN new re-exports ride its own flip.
  while (queue.length) {
    const f = queue.pop()!
    for (const g of dependents[f] ?? []) {
      recompute.add(g)
      if (!flagged.has(g) && entries[g] && entries[g].surface.republishTargets.includes(f)) {
        flagged.add(g)
        queue.push(g)
      }
    }
  }

  return recompute
}

const scriptKindOf = (rel: string): ts.ScriptKind => {
  if (rel.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (rel.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (rel.endsWith('.json')) return ts.ScriptKind.JSON
  if (rel.endsWith('.js') || rel.endsWith('.mjs') || rel.endsWith('.cjs')) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

// The cold-trigger gate: interpret the manifest diff into cold vs an incremental recompute set. The WHOLE body is
// guarded — a broken cache/plan must NEVER produce a wrong graph or a crash, and cold is always available.
export const planBuild = ({ root, options, cache }: {
  root: string
  options: ts.CompilerOptions
  parsedFileNamesRel: Set<string> // accepted for API stability; 2b-5's trigger-4 (build.ts side) binds it
  cache: BuildCache
}): { mode: 'cold'; reason: string } | { mode: 'incremental'; recompute: Set<string> } => {
  const cold = (reason: string): { mode: 'cold'; reason: string } => ({ mode: 'cold', reason })

  try {
    // diffManifest is the ONE owner of "did this file change" — it inherits the freshness gate's mtime+size fast
    // path + sha arbiter (freshness.ts:33-35); reconcile is the unconditional re-read that heals a fast-path miss.
    const diff = diffManifest(root, cache.manifest)

    // Adds/deletes force cold: an unchanged file can reference a brand-new file (import written first, or
    // extension/baseUrl shadowing silently retargeting an existing specifier), and a NEW GLOBAL SCRIPT's names are
    // callable with no edge and no specifier at all — modeling these is an under-invalidation factory, and they're
    // rare against the edit loop. The intersection keeps a deleted SIDECAR (a manifest key, never an entry) safe.
    if (diff.added.length) return cold('files added')
    if (diff.deleted.some((d) => d in cache.entries)) return cold('files deleted')

    // Re-probe every recorded resolution: a dangling (failed) or import-pulled-only (ours-but-unglobbed) specifier
    // is a resolution the manifest can't see change. Comparison domain: failed AND foreign both map to null (a
    // once-dangling bare specifier that starts resolving into node_modules changes NO extracted fact — npm install
    // must not flip probes); null -> an ours rel (the file appeared where nothing tracks it), or an ours rel ->
    // anything else, IS a fact-relevant flip -> cold. Globbed appearances already went cold via diff.added above;
    // tsconfig/baseUrl changes flip continuity upstream. A throwing resolution rides the outer catch -> cold.
    for (const rel of Object.keys(cache.entries)) {
      const probes = cache.entries[rel].probes
      if (!probes.length) continue
      const raw = makeRawResolver(root, options, path.join(root, rel))
      for (const probe of probes) {
        const fresh = raw(probe.spec)
        const val = fresh.kind === 'ours' ? fresh.rel : null
        if (val !== probe.resolved) return cold('import resolution changed (' + rel + ' -> ' + probe.spec + ')')
      }
    }

    // sidecar edits fall out here — they need reassembly, not re-extraction (no cache entry to re-derive).
    const dirty = diff.changed.filter((d) => d in cache.entries)

    const surfaceChanged0 = new Set<string>()
    for (const d of dirty) {
      // A globalish file's names are reachable with NO import (the checker resolves bare calls), so no cached-edge
      // dependents relation can enumerate its callers — any change goes cold. Cached flag first...
      if (cache.entries[d].globalish) return cold('global-script change')

      const text = fs.readFileSync(path.join(root, d), 'utf8') // throw -> outer catch -> cold (racing the build)
      const freshSf = ts.createSourceFile(d, text, ts.ScriptTarget.Latest, false, scriptKindOf(d))
      // ...then the FRESH parse: a module that just GAINED declare-global is edge-invisible the same way.
      if (isGlobalish(freshSf)) return cold('global-script change')

      // Plan-time parse (ScriptTarget.Latest) vs the program-parse the cached hash came from can only diverge
      // toward a spurious MISMATCH — over-invalidation, never under. makeResolver reuses extraction's exact
      // isOurs-rel-or-null semantics so surface resolution can't drift.
      const freshSurface = ownSurfaceOf(freshSf, makeResolver(root, options, path.join(root, d)))
      if (freshSurface.hash !== cache.entries[d].surface.hash) surfaceChanged0.add(d)
    }

    // empty dirty -> empty recompute -> the no-program path (a sidecar-only / no-op rebuild).
    return { mode: 'incremental', recompute: propagate(cache.entries, new Set(dirty), surfaceChanged0) }
  } catch (e) {
    return cold('plan failed: ' + (e instanceof Error ? e.message : String(e)))
  }
}
