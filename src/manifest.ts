import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import * as ts from 'typescript'
import { isGitBlobSha } from './schema'

export interface FileStamp {
  mtime: number
  size: number
  sha: string
}

// The portable contract stores only the content hash. Native producers add the stat pair as a read-avoidance
// hint; a manifest may mix the two forms because the sha has identical meaning in both.
export type ManifestEntry = string | FileStamp
export type Manifest = Record<string, ManifestEntry>

const isFileStamp = (value: unknown): value is FileStamp => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const stamp = value as Partial<FileStamp>
  return Number.isInteger(stamp.mtime) && Number(stamp.mtime) >= 0 &&
    Number.isInteger(stamp.size) && Number(stamp.size) >= 0 &&
    isGitBlobSha(stamp.sha)
}

const relOf = (root: string, abs: string): string => path.relative(root, abs).split(path.sep).join('/')

// THE single owner of the analysed-source boundary: which paths are "ours". build.ts (graph nodes + import
// targets), listSources (added-file detection), and the watcher all defer to this, so the three can never
// drift out of lockstep — a divergence would let the manifest track files the graph doesn't, or make the
// watcher thrash on a dir the graph ignores. Operates on an abs OR rel path string. `.git` is excluded too:
// a no-op for the graph (the TS program never contains .git files) and essential for a tree-watcher.
// NOTE: only universal build artifacts are excluded here, NOT the tool's own dir name — webway analyses the
// target's TS program, so its own files are naturally outside ROOT (sibling) or under node_modules (installed);
// a hardcoded `/webway/` would wrongly drop a target's own `webway/` directory and break self-analysis.
export const SOURCE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json']
export const isIgnoredSource = (p: string): boolean => {
  const s = p.split(path.sep).join('/')
  // '/.webway/' = the tool's own artifact dir (paths.ts WEBWAY_DIRNAME): when a repo COMMITS it (no gitignore),
  // its .json artifacts pass the SOURCE_EXTS filter and leak into impact/rank as phantom "changed sources", and
  // build writes needlessly wake the watcher. Dot-anchored — a user's own webway/ SOURCE dir stays analysed
  // (see the NOTE above; this is the artifact dir, not the tool's name).
  return s.endsWith('.d.ts') || s.includes('/node_modules/') || s.includes('/.next/') || s.includes('/.git/') || s.includes('/.webway/')
}

// Enumerates the TS project's resolved files (honors tsconfig include/exclude, allowJs, resolveJsonModule),
// minus declarations / node_modules / .next / .git (see isIgnoredSource). Used ONLY to detect ADDED files. Note this is a
// near- but not exact match for the graph's node set: build.ts keys the manifest off the actual graph nodes
// (program.getSourceFiles().filter(isOurs)), which also includes imported-but-unglobbed files (e.g. .json
// fixtures pulled in by an import). So `added` here is a best-effort scan; a brand-new such file is caught
// indirectly (its importer's bytes change) and fully on the next reconcile. changed/deleted are exact (they
// iterate the manifest's own keys).
export const listSources = (root: string): string[] => {
  const cfg = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile)
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, root)

  return parsed.fileNames.filter((f) => !isIgnoredSource(f))
}

export const blobSha = (content: Buffer): string =>
  crypto.createHash('sha1').update('blob ' + content.length + '\0').update(content).digest('hex')

const stampOf = (abs: string): FileStamp | null => {
  try {
    const st = fs.statSync(abs)
    return { mtime: Math.floor(st.mtimeMs), size: st.size, sha: blobSha(fs.readFileSync(abs)) }
  } catch {
    return null
  }
}

// Keyed by EXACTLY the files the graph was built from (passed in by build.ts), so the manifest
// can never describe a different set than the graph - including imported .json the tsconfig globs miss.
export const buildManifest = (root: string, relPaths: string[]): Manifest => {
  const files: Manifest = {}

  for (const rel of relPaths) {
    const s = stampOf(path.join(root, rel))
    if (s) files[rel] = s
  }

  return files
}

export interface ManifestDiff {
  changed: string[]
  added: string[]
  deleted: string[]
}

// Stat every manifest file. Optimized stamps hash only when (mtime,size) moves; portable SHA entries always
// hash. The SHA is the arbiter, a missing file is deleted, and an unexpected read failure is changed (fail-safe).
// opts.skipAdded: the added-file scan needs the TS project's tsconfig (listSources). For a foreign-extractor
// graph (SPEC.md, meta.extractor) the reader has no tsconfig to scan — changed/deleted stay exact (they only
// rehash the manifest's own keys), added-detection is the producer's job and the banner says so.
export const diffManifest = (root: string, old: Manifest, opts?: { skipAdded?: boolean }): ManifestDiff => {
  const changed: string[] = []
  const added: string[] = []
  const deleted: string[] = []

  // changed / deleted over EXACTLY the files the graph was built from (the manifest keys)
  for (const rel of Object.keys(old)) {
    const abs = path.join(root, rel)
    let st: fs.Stats
    try {
      st = fs.statSync(abs)
    } catch {
      deleted.push(rel)
      continue
    }

    const prev: unknown = old[rel]
    const stamp = isFileStamp(prev) ? prev : undefined
    // Portable SHA entries have no stat hint, so they deliberately re-hash on every check. A malformed value
    // can never take the fast path: validate rejects it, and readers conservatively report drift if one leaks in.
    if (stamp && Math.floor(st.mtimeMs) === stamp.mtime && st.size === stamp.size) continue
    if (!isGitBlobSha(prev) && !stamp) {
      changed.push(rel)
      continue
    }

    let content: Buffer
    try {
      content = fs.readFileSync(abs)
    } catch {
      // stat succeeded but the read did not (race, permissions, non-file): never turn uncertainty into "fresh".
      changed.push(rel)
      continue
    }

    const expected = stamp ? stamp.sha : prev
    if (blobSha(content) !== expected) changed.push(rel)
  }

  // added = current project source files not present in the manifest
  if (!opts?.skipAdded) {
    for (const abs of listSources(root)) {
      const rel = relOf(root, abs)
      if (!Object.prototype.hasOwnProperty.call(old, rel)) added.push(rel)
    }
  }

  return { changed, added, deleted }
}
