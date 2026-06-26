import * as fs from 'node:fs'
import * as path from 'node:path'
import { resolveRoot } from './root'

// Optional: install host-side git hooks that refresh the graph after structural jumps
// (branch switch, pull, rebase, amend). Detached so git never waits. The freshness gate
// is the real guarantee; these just keep it warm. Hooks live in <root>/.git/hooks, which is
// local to the clone and never shipped. Run: npx tsx <tool>/install-hooks.ts [project-root]

const HERE = __dirname
const ROOT = resolveRoot(process.argv[2])
const hooksDir = path.join(ROOT, '.git', 'hooks')
const tsxBin = path.join(ROOT, 'node_modules', '.bin', 'tsx')
const buildTs = path.join(HERE, 'build.ts')
const MARKER = '# webway auto-reconcile'

const body = `#!/bin/sh
${MARKER} (host-only dev tooling; never shipped). Detached so git does not wait.
( "${tsxBin}" "${buildTs}" >/dev/null 2>&1 & ) >/dev/null 2>&1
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
