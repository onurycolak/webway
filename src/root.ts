import * as fs from 'node:fs'
import * as path from 'node:path'

// THE single owner of "which project are we analysing?". Resolution order:
//   1. an explicit path (the CLI's first positional arg) — wins, so a build/test can target any repo;
//   2. $WEBWAY_ROOT — for scripts/CI;
//   3. walk up from the current directory to the nearest tsconfig.json — so running webway from inside a
//      project just works, with no sibling-path assumption (this is what makes it location-independent).
// Throws a clear error rather than guessing if none of these resolve. Query calls this only to LOCATE .webway/
// from cwd; once a graph exists, freshness + reconcile target the root it was built against (meta.root), so a
// read can never gate the wrong tree.
export const resolveRoot = (explicit?: string): string => {
  if (explicit) return path.resolve(explicit)
  if (process.env.WEBWAY_ROOT) return path.resolve(process.env.WEBWAY_ROOT)

  let dir = process.cwd()
  for (;;) {
    if (fs.existsSync(path.join(dir, 'tsconfig.json'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  throw new Error(
    'webway: could not find a tsconfig.json walking up from ' + process.cwd() +
    '. Run from inside your project, pass the project root as the first argument, or set WEBWAY_ROOT.',
  )
}
