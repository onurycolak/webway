import * as fs from 'node:fs'
import * as path from 'node:path'
import { resolveRoot } from './root'
import { scriptCommand } from './runner'

// Optional: install host-side git hooks that refresh the graph after structural jumps
// (branch switch, pull, rebase, amend). Detached so git never waits. The freshness gate
// is the real guarantee; these just keep it warm. Hooks live in <root>/.git/hooks, which is
// local to the clone and never shipped. Run: npx tsx <tool>/install-hooks.ts [project-root]

const ROOT = resolveRoot(process.argv[2])
const hooksDir = path.join(ROOT, '.git', 'hooks')
const MARKER = '# webway auto-reconcile'

// webway's own runner (dist/build.js under node, else the .ts under our own tsx) — never the project's tsx.
// The hook runs with cwd = repo root and build.ts resolves that root itself, so no argument is needed.
const buildCmd = scriptCommand('build').map((p) => '"' + p + '"').join(' ')

const body = `#!/bin/sh
${MARKER} (host-only dev tooling; never shipped). Detached so git does not wait.
( ${buildCmd} >/dev/null 2>&1 & )
exit 0
`

if (!fs.existsSync(hooksDir)) {
  process.stderr.write('No .git/hooks at ' + hooksDir + ' - is the project root a git repo?\n')
  process.exit(1)
}

for (const h of ['post-checkout', 'post-merge', 'post-rewrite', 'post-commit']) {
  const p = path.join(hooksDir, h)

  if (fs.existsSync(p) && !fs.readFileSync(p, 'utf8').includes(MARKER)) {
    process.stderr.write('SKIP ' + h + ' - a non-webway hook already exists (not overwriting)\n')
    continue
  }

  fs.writeFileSync(p, body)
  fs.chmodSync(p, 0o755)
  process.stdout.write('installed ' + h + '\n')
}
