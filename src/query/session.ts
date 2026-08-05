// src/query/ is deliberately OUTSIDE the continuity fold — query-side code cannot change graph content.
// GraphSession owns locating + loading + reloading the graph so every Wave-3 face shares one reload rule.
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as core from '../graph-core.mjs'
import { graphJsonPath } from '../paths'
import { TOOL_DIR } from '../runner'

const buildHint = 'webway build   (or: npx tsx ' + path.join(TOOL_DIR, 'src', 'build.ts') + ' <projectRoot>)'

export class GraphSession {
  private cache: { mtimeMs: number; size: number; ix: ReturnType<typeof core.indexGraph> } | null = null

  constructor(readonly qroot: string) {}

  // Never throws, never exits: locate errors are returned as ok:false with the exact CLI bytes.
  current(): { ok: true; ix: ReturnType<typeof core.indexGraph> } | { ok: false; stderr: string; exit: number } {
    const graphPath = graphJsonPath(this.qroot)
    let st: fs.Stats | null = null
    try { st = fs.statSync(graphPath) } catch { /* fall through to the fresh-read path, which yields the missing-file error */ }

    // atomic rename at build.ts:159 means a moved stat pair is always a whole new file — a matching pair is safely cached.
    if (st && this.cache && this.cache.mtimeMs === st.mtimeMs && this.cache.size === st.size) return { ok: true, ix: this.cache.ix }

    if (!fs.existsSync(graphPath)) {
      return { ok: false, stderr: 'no graph for this project yet (' + graphPath + ') — run: ' + buildHint + '\n', exit: 1 }
    }

    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(graphPath, 'utf8'))
    } catch {
      return { ok: false, stderr: 'webway.json is unreadable (corrupt or truncated) - rebuild: ' + buildHint + '\n', exit: 1 }
    }

    // A valid-JSON but wrong-SHAPE file (a foreign producer's first attempt) used to throw inside indexGraph,
    // escape the ExitSignal-only boundary, and crash the CLI with a stack trace. Contact-class: name the check.
    let ix: ReturnType<typeof core.indexGraph>
    try {
      ix = core.indexGraph(raw)
    } catch (e) {
      return { ok: false, stderr: 'webway.json is not a graph this webway can read (' + (e instanceof Error ? e.message : String(e)) + ') — check it: webway validate ' + graphPath + '\n', exit: 1 }
    }
    // Cache the pre-read stat pair: a rebuild landing between stat and read re-reads next call (conservative, never stale).
    if (st) this.cache = { mtimeMs: st.mtimeMs, size: st.size, ix }
    return { ok: true, ix }
  }
}
