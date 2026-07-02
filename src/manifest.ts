import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import * as ts from 'typescript'

export interface FileStamp {
  mtime: number
  size: number
  sha: string
}

export type Manifest = Record<string, FileStamp>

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
  return s.endsWith('.d.ts') || s.includes('/node_modules/') || s.includes('/.next/') || s.includes('/.git/')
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

// stat every current source; hash ONLY the ones whose (mtime,size) moved; the sha is the arbiter.
// A file that vanishes mid-walk (common while git hooks rebuild during a checkout) is skipped, not fatal.
export const diffManifest = (root: string, old: Manifest): ManifestDiff => {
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

    const prev = old[rel]!
    if (Math.floor(st.mtimeMs) === prev.mtime && st.size === prev.size) continue

    let content: Buffer
    try {
      content = fs.readFileSync(abs)
    } catch {
      continue
    }

    if (blobSha(content) !== prev.sha) changed.push(rel)
  }

  // added = current project source files not present in the manifest
  for (const abs of listSources(root)) {
    const rel = relOf(root, abs)
    if (!(rel in old)) added.push(rel)
  }

  return { changed, added, deleted }
}
