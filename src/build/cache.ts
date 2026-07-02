import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import type { Manifest } from '../manifest'
import { CACHE_JSON } from '../paths'
import { SIDECAR_FILES } from './assemble'
import type { FileFacts } from './extract'

// THE one decision: how per-file facts persist. Headed by the build's OWN manifest (one owner of "did this file
// change", diffed next build) + the continuityKey epoch (a cache-format change is an extractor edit and flips the
// key by construction). A broken cache costs a slow (cold) build, never a wrong graph.
export interface BuildCache {
  continuityKey: string
  manifest: Manifest
  entries: Record<string, FileFacts>
}

// Atomic write (moved here from build.ts; inline-viewer keeps its own deliberate copy, see its :7-8 comment):
// the reader must never see a half-written file.
export const writeAtomic = (p: string, data: string): void => {
  const tmp = p + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, p)
}

// null (-> the caller goes cold) on ANY doubt: absent, unparseable, wrong epoch, wrong shape, or a key set that
// doesn't biject the header manifest's non-sidecar keys. Fail toward cold — a stale fact surviving is unforgivable.
export const loadCache = (outDir: string, expectedKey: string): BuildCache | null => {
  const p = path.join(outDir, CACHE_JSON)
  if (!fs.existsSync(p)) return null

  let obj: unknown
  try {
    obj = JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }

  if (!obj || typeof obj !== 'object') return null
  const cache = obj as Partial<BuildCache>
  if (cache.continuityKey !== expectedKey) return null

  const manifest = cache.manifest
  const entries = cache.entries
  if (!manifest || typeof manifest !== 'object') return null
  if (!entries || typeof entries !== 'object') return null

  // Key-set biject: every non-sidecar manifest key must be an entry, and every entry must be a manifest key.
  const entryKeys = new Set(Object.keys(entries))
  for (const k of Object.keys(manifest)) {
    if (SIDECAR_FILES.includes(k)) continue
    if (!entryKeys.has(k)) return null
  }

  const manifestKeys = new Set(Object.keys(manifest))
  for (const k of entryKeys) {
    if (!manifestKeys.has(k)) return null
  }

  return { continuityKey: cache.continuityKey, manifest, entries }
}

// The cache is strictly advisory: a write failure must NEVER break a build (the next build simply goes cold).
export const writeCache = (outDir: string, cache: BuildCache): void => {
  try {
    writeAtomic(path.join(outDir, CACHE_JSON), JSON.stringify(cache))
  } catch (e) {
    process.stderr.write('webway: cache write failed (next build will be cold): ' + (e instanceof Error ? e.message : String(e)) + '\n')
  }
}
