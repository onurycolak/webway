import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import * as ts from 'typescript'
import { SCHEMA_VERSION } from './schema'

// SCHEMA_VERSION lives in schema.ts (co-located with the shape it versions); re-exported here so existing
// importers keep working and the continuity key still folds it in below.
export { SCHEMA_VERSION }

// A change to any of these means an existing graph was built by different rules -> discard + full-rebuild.
// graph-core.mjs is intentionally excluded: it is query/viewer-only and does not affect webway.json content.
const EXTRACTOR_FILES = ['build.ts', 'manifest.ts', 'continuity.ts']

// Raw config bytes capture include / exclude / files / allowJs / paths / package type+imports+exports
// and anything future, instead of cherry-picking a few options that could silently miss a file-set change.
const CONFIG_FILES = ['tsconfig.json', 'package.json']

export const computeContinuityKey = (root: string, toolDir: string): string => {
  const h = crypto.createHash('sha1')
  h.update('schema:' + SCHEMA_VERSION).update('|ts:' + ts.version)

  for (const f of EXTRACTOR_FILES) {
    const p = path.join(toolDir, f)
    if (fs.existsSync(p)) h.update('|' + f + ':').update(fs.readFileSync(p))
  }

  for (const f of CONFIG_FILES) {
    const p = path.join(root, f)
    if (fs.existsSync(p)) h.update('|' + f + ':').update(fs.readFileSync(p))
  }

  return h.digest('hex')
}
