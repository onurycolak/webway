import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import * as ts from 'typescript'
import { SCHEMA_VERSION } from './schema'

// SCHEMA_VERSION lives in schema.ts (co-located with the shape it versions); re-exported here so existing
// importers keep working and the continuity key still folds it in below.
export { SCHEMA_VERSION }

// A change to any of these means an existing graph was built by different rules -> discard + full-rebuild.
// scc.ts is included: it computes meta.cycles, which is graph CONTENT. graph-core.mjs, runner.ts, and
// inline-viewer.ts are intentionally excluded: query/launcher plumbing (runner only decides how build.ts is
// spawned) and the html-packaging step (inline-viewer shapes only webway.html, never webway.json's content).
const EXTRACTOR_FILES = ['build.ts', 'manifest.ts', 'continuity.ts', 'scc.ts']

// Raw config bytes capture include / exclude / files / allowJs / paths / package type+imports+exports
// and anything future, instead of cherry-picking a few options that could silently miss a file-set change.
const CONFIG_FILES = ['tsconfig.json', 'package.json']

export interface ContinuityParts { schema: string; ts: string; extractor: string; tsconfig: string; packageJson: string }

const sha1 = (data: Buffer | string): string => crypto.createHash('sha1').update(data).digest('hex')

// Per-part hashes of the SAME inputs the continuity key folds together, so a STALE banner can name which
// part actually changed (a package.json bump vs an extractor edit) instead of guessing.
export const computeContinuityParts = (root: string, toolDir: string): ContinuityParts => {
  const ex = crypto.createHash('sha1')
  for (const f of EXTRACTOR_FILES) {
    const p = path.join(toolDir, 'src', f)
    if (fs.existsSync(p)) ex.update(fs.readFileSync(p))
  }

  const fileHash = (f: string): string => {
    const p = path.join(root, f)
    return fs.existsSync(p) ? sha1(fs.readFileSync(p)) : 'absent'
  }

  return { schema: String(SCHEMA_VERSION), ts: ts.version, extractor: ex.digest('hex'), tsconfig: fileHash('tsconfig.json'), packageJson: fileHash('package.json') }
}

export const computeContinuityKey = (root: string, toolDir: string): string => {
  const h = crypto.createHash('sha1')
  h.update('schema:' + SCHEMA_VERSION).update('|ts:' + ts.version)

  for (const f of EXTRACTOR_FILES) {
    const p = path.join(toolDir, 'src', f)
    if (fs.existsSync(p)) h.update('|' + f + ':').update(fs.readFileSync(p))
  }

  for (const f of CONFIG_FILES) {
    const p = path.join(root, f)
    if (fs.existsSync(p)) h.update('|' + f + ':').update(fs.readFileSync(p))
  }

  return h.digest('hex')
}
