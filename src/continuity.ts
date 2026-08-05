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
// inline-viewer.ts and flow.ts are intentionally excluded: query/launcher plumbing (runner only decides how
// build.ts is spawned), HTML packaging, and the semantic overlay never shape webway.json. Flow Atlas carries
// its own source-folded flowContinuityKey, which its loader checks without invalidating structural queries.
// Every file under src/build/ (extract + assemble, plus later cache/plan) joins automatically via the directory
// fold below: a forgotten explicit listing would be silent wrong-rules reuse (under-invalidation), while the
// directory fold's only failure mode is a spurious rebuild — the safe direction.
const EXTRACTOR_FILES = ['build.ts', 'manifest.ts', 'continuity.ts', 'scc.ts']

export interface ContinuityParts { schema: string; ts: string; extractor: string; tsconfig: string; packageJson: string }

const sha1 = (data: Buffer | string): string => crypto.createHash('sha1').update(data).digest('hex')

// The package.json fields that change what a module specifier resolves to (npm + yarn + pnpm knobs). Version,
// scripts, and description churn is deliberately excluded — folding them would exit-3 every `npm version`.
const RESOLUTION_FIELDS = ['type', 'main', 'exports', 'imports', 'workspaces', 'dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'overrides', 'resolutions', 'pnpm']

// Deterministic JSON with object keys sorted, so a cosmetic reorder of dependencies cannot flip the key
// (that false STALE is this narrowing's own failure mode). No regex — a manual typeof walk.
const stableJson = (v: unknown): string => {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']'
  const obj = v as Record<string, unknown>
  return '{' + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ':' + stableJson(obj[k])).join(',') + '}'
}

// package.json narrowed to its resolution surface. Absent stays 'absent' (present-vs-absent is a package
// boundary fact). Unparseable -> sha of raw bytes (fail closed: any byte change flips the key).
const packageJsonSurface = (root: string): string => {
  const p = path.join(root, 'package.json')
  if (!fs.existsSync(p)) return 'absent'
  const raw = fs.readFileSync(p)
  try {
    const o = JSON.parse(raw.toString()) as Record<string, unknown>
    return RESOLUTION_FIELDS.map((f) => f + ':' + stableJson(o[f])).join('|')
  } catch {
    return 'unparseable:' + sha1(raw)
  }
}

// Per-part hashes of the SAME inputs the continuity key folds together, so a STALE banner can name which
// part actually changed (a package.json bump vs an extractor edit) instead of guessing.
export const computeContinuityParts = (root: string, toolDir: string): ContinuityParts => {
  const ex = crypto.createHash('sha1')
  for (const f of EXTRACTOR_FILES) {
    const p = path.join(toolDir, 'src', f)
    if (fs.existsSync(p)) ex.update(fs.readFileSync(p))
  }

  // src/build/ modules join the extractor fold by directory (see EXTRACTOR_FILES note); missing dir = skip.
  const buildDir = path.join(toolDir, 'src', 'build')
  if (fs.existsSync(buildDir)) {
    for (const name of fs.readdirSync(buildDir).sort()) {
      ex.update('|build/' + name + ':').update(fs.readFileSync(path.join(buildDir, name)))
    }
  }

  const fileHash = (f: string): string => {
    const p = path.join(root, f)
    return fs.existsSync(p) ? sha1(fs.readFileSync(p)) : 'absent'
  }

  // Surface computed once — same narrowed fold the key uses, so parts + key can never disagree.
  const pkgSurface = packageJsonSurface(root)
  return { schema: String(SCHEMA_VERSION), ts: ts.version, extractor: ex.digest('hex'), tsconfig: fileHash('tsconfig.json'), packageJson: pkgSurface === 'absent' ? 'absent' : sha1(pkgSurface) }
}

export const computeContinuityKey = (root: string, toolDir: string): string => {
  const h = crypto.createHash('sha1')
  h.update('schema:' + SCHEMA_VERSION).update('|ts:' + ts.version)

  for (const f of EXTRACTOR_FILES) {
    const p = path.join(toolDir, 'src', f)
    if (fs.existsSync(p)) h.update('|' + f + ':').update(fs.readFileSync(p))
  }

  // src/build/ modules join the extractor fold by directory (see EXTRACTOR_FILES note); missing dir = skip.
  const buildDir = path.join(toolDir, 'src', 'build')
  if (fs.existsSync(buildDir)) {
    for (const name of fs.readdirSync(buildDir).sort()) {
      h.update('|build/' + name + ':').update(fs.readFileSync(path.join(buildDir, name)))
    }
  }

  // tsconfig.json stays whole-bytes: it owns the compiled file set. package.json is narrowed to its
  // resolution surface — the whole-file fold never caught lockfile-driven resolution drift anyway, while its
  // false-STALE cost (exit 3 on every version bump until rebuild) was total.
  const tsconfig = path.join(root, 'tsconfig.json')
  if (fs.existsSync(tsconfig)) h.update('|tsconfig.json:').update(fs.readFileSync(tsconfig))
  h.update('|package.json:' + packageJsonSurface(root))

  return h.digest('hex')
}
