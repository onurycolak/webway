import * as fs from 'node:fs'
import * as path from 'node:path'
import { execFileSync } from 'node:child_process'
import { scriptCommand } from './runner'
import { graphJsonPath, WEBWAY_DIRNAME } from './paths'

// `webway init`: the one-time wire-up. Build the graph if it's missing, inject the agent fragment into
// AGENTS.md/CLAUDE.md, add .webway/ to .gitignore, and print keep-warm guidance. A pure writer (query.ts owns
// the read verbs); returns the process exit code so the caller decides how to leave the process.
export const runInit = (root: string): number => {
  // An agent only reaches for a tool its context file names; wire the graph in before wiring the docs.
  if (!fs.existsSync(graphJsonPath(root))) {
    process.stderr.write('no graph yet — building first (~10s)...\n')
    const c = scriptCommand('build')
    try {
      execFileSync(c[0]!, [...c.slice(1), root], { stdio: 'inherit' })
    } catch {
      process.stderr.write('build failed — fix the error above and re-run webway init\n')
      return 1
    }
  }

  const BEGIN = '<!-- webway:begin -->'
  const END = '<!-- webway:end -->'
  const body = [
    '## webway — impact analysis for this repo',
    '',
    'webway answers "if I change X, what breaks, and which tests cover it" from a compiler-derived graph. Answers are ranked, hop-bounded, and labeled exact vs inferred (inferred = possible, not certain). Every query prints a freshness banner on stderr; exit 3 means the graph is incompatible — run `webway build`.',
    '',
    '- `webway blast <file-or-symbol>` — who breaks if you change it (`--why <dep>` shows the evidence chain). Run at PLAN time, before editing.',
    '- `webway tests <file-or-symbol>` — which test files exercise it, transitively.',
    '- `webway impact` — union blast of everything changed since the last build (`--staged`, `--since <ref>`). Run before committing; run the tests it lists.',
    '- `webway context --budget-bytes 12000 [--id <exact-id> ...|--staged|--since <ref>]` — one bounded machine packet with scope, blast/deps evidence, mandatory affected tests, and matching Flow facts.',
    '- `webway deps <id>` / `webway path <from> <to>` — what it needs / the evidence a link is real.',
    '- `webway untested [dir]` / `webway cycles` — test gaps and dependency cycles.',
    '- `webway dead` — exported symbols with no known references: deletion candidates, caveated (verify before deleting).',
    '- `webway reconcile` — full drift-free rebuild. Routine refresh is `webway build` (incremental: re-derives only changed files + affected dependents). Don\'t re-check blast after every edit.',
    '',
    '`--json` wraps every answer as { v, freshness, answer } for machine use. Substring ids resolve when unique.',
    '- MCP: `claude mcp add webway -- webway mcp` exposes the change-loop tools plus bounded `context` and evidence-backed `entries`/`flows` (same JSON envelope; nonzero exits become tool errors).',
  ].join('\n')
  const FRAGMENT = BEGIN + '\n' + body + '\n' + END

  const target = fs.existsSync(path.join(root, 'AGENTS.md')) ? path.join(root, 'AGENTS.md')
    : fs.existsSync(path.join(root, 'CLAUDE.md')) ? path.join(root, 'CLAUDE.md')
    : path.join(root, 'AGENTS.md')
  const existed = fs.existsSync(target)
  let content = existed ? fs.readFileSync(target, 'utf8') : ''
  const i = content.indexOf(BEGIN)
  const j = content.indexOf(END)
  if (i >= 0 && j > i) content = content.slice(0, i) + FRAGMENT + content.slice(j + END.length)
  else content = (content ? content.trimEnd() + '\n\n' : '') + FRAGMENT + '\n'
  fs.writeFileSync(target, content)
  process.stdout.write((existed ? 'updated ' : 'created ') + path.basename(target) + '\n')

  const giPath = path.join(root, '.gitignore')
  const gi = fs.existsSync(giPath) ? fs.readFileSync(giPath, 'utf8') : ''
  if (!gi.split('\n').some((l) => l.trim() === WEBWAY_DIRNAME + '/' || l.trim() === WEBWAY_DIRNAME)) {
    fs.writeFileSync(giPath, (gi ? gi.trimEnd() + '\n' : '') + '# webway artifacts (generated)\n' + WEBWAY_DIRNAME + '/\n')
    process.stdout.write('added .webway/ to .gitignore\n')
  }

  process.stdout.write([
    'keep the graph warm (pick ONE):',
    '  webway watch            rebuilds after edits settle (foreground process)',
    '  webway install-hooks    rebuilds after checkout/pull/rebase (background)',
    'or neither — every query tells you when the graph lags (webway reconcile refreshes).',
  ].join('\n') + '\n')

  return 0
}
