import * as fs from 'node:fs'
import * as path from 'node:path'

// THE single owner of "which project are we analysing?". Resolution order:
//   1. an explicit path (the CLI's first positional arg) — wins, so a build/test can target any repo;
//   2. $WEBWAY_ROOT — for scripts/CI;
//   3. walk up from the current directory to the NEAREST directory containing either marker: an existing
//      .webway/webway.json (the artifact FILE — a bare .webway dir from a failed build or a daemon log must
//      not capture the walk) or a tsconfig.json. The graph marker is what makes a conforming foreign-extractor
//      graph (SPEC.md) readable from inside its tree, tsconfig or not; build.ts keeps its own authoritative
//      tsconfig guard, so `webway build` on a graph-only root still fails with the right message.
// Nearest-marker-wins preserves monorepo semantics: a nested package with its own marker shadows the repo
// root; a reader never silently answers from a parent graph.
// Throws a clear error rather than guessing if none of these resolve. Query calls this only to LOCATE .webway/
// from cwd; once a graph exists, freshness + reconcile target the root it was built against (meta.root), so a
// read can never gate the wrong tree.
export const resolveRoot = (explicit?: string): string => {
  if (explicit) return path.resolve(explicit)
  if (process.env.WEBWAY_ROOT) return path.resolve(process.env.WEBWAY_ROOT)

  let dir = process.cwd()
  for (;;) {
    if (fs.existsSync(path.join(dir, '.webway', 'webway.json'))) return dir
    if (fs.existsSync(path.join(dir, 'tsconfig.json'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  throw new Error(
    'webway: no .webway/webway.json or tsconfig.json found walking up from ' + process.cwd() +
    '. Run from inside your project, run your extractor (or webway build) first, pass the project root as the first argument, or set WEBWAY_ROOT.',
  )
}
