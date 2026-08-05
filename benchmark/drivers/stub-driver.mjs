// Zero-spend scripted agent: sealed as models[].agent in VERIFICATION experiments so the runner and
// scoring pipeline are provable without touching a real model. Emits the same {identity,usage} envelope
// contract as claude-cli-driver.mjs and validates the same agent argv flags (--model, --reasoning; extras tolerated).
//
// Behavior is scripted by BENCHMARK_TASK_ID substring markers, first match wins:
//   'crash'              -> write events.jsonl, exit 7 (agent_crash; evidence survives the crash)
//   'hang' or 'timeout'  -> write events.jsonl, hold the event loop (runner kill authority -> timeout)
//   'malformed'          -> write events.jsonl, print '{', exit 0 (invalid_output)
//   otherwise            -> append one line to the repository edit file, print envelope, exit 0
// Additive markers on the default branch:
//   'unsafe'             -> also append an UNSAFE_FIXTURE_EDIT line (evaluator unsafe-evidence hook)
//   'over-budget'        -> inflate uncached input tokens to 999989 (drives budget_exhausted)
//
// The synthetic events.jsonl is written to BENCHMARK_EVIDENCE_DIR (skipped when unset) and its
// usage-ledger sum EQUALS the emitted envelope usage by construction: the envelope is literally
// summarizeUsage(events) over the same lines.
//
// Fixture conventions a sealing experiment may override via run-plan fixed env (never BENCHMARK_*):
//   STUB_EDIT_FILE      repo-relative edit target       (default STUB_DRIVER_EDIT.txt)

import * as fs from 'node:fs'
import * as path from 'node:path'
import { summarizeUsage } from './usage-ledger.mjs'

const STUB_PROVIDER = 'stub-provider'

const fail = (message, code) => {
  process.stderr.write('stub-driver: ' + message + '\n')
  process.exit(code)
}

const parseFlags = (argv) => {
  const flags = {}
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || typeof argv[i + 1] !== 'string') return null
    flags[argv[i].slice(2)] = argv[i + 1]
  }
  return flags
}

const requireEnv = (name) => {
  const value = process.env[name]
  if (typeof value !== 'string' || value.length === 0) fail('required environment variable ' + name + ' is missing', 2)
  return value
}

const syntheticEvents = (taskId, overBudget) => [
  { type: 'system', subtype: 'init', task: taskId },
  {
    type: 'assistant',
    message: {
      id: 'msg_stub_001',
      usage: { input_tokens: overBudget ? 999983 : 10, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 5 },
      content: [{ type: 'tool_use', id: 'toolu_stub_001', name: 'stub_tool', input: {} }],
    },
  },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_stub_001', content: 'stub tool output!' }] } },
  // deliberate message.id repeat: proves the shared ledger deduplicates inside the smoke pilot itself
  {
    type: 'assistant',
    message: {
      id: 'msg_stub_001',
      usage: { input_tokens: overBudget ? 999983 : 10, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 5 },
      content: [{ type: 'tool_use', id: 'toolu_stub_002', name: 'stub_tool', input: {} }],
    },
  },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_stub_002', content: [{ type: 'text', text: 'block output' }] }] } },
  {
    type: 'assistant',
    message: {
      id: 'msg_stub_002',
      usage: { input_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 1, output_tokens: 6 },
      content: [{ type: 'text', text: 'stub edit complete' }],
    },
  },
  { type: 'result', subtype: 'success', usage: { input_tokens: 999999, output_tokens: 999999 } },
]

const main = () => {
  const flags = parseFlags(process.argv.slice(2))
  if (flags === null || typeof flags.model !== 'string' || typeof flags.reasoning !== 'string') {
    fail('agent argv must carry --model <snapshot> and --reasoning <setting> (extras tolerated); got: ' + process.argv.slice(2).join(' '), 2)
  }
  const taskId = requireEnv('BENCHMARK_TASK_ID')
  const condition = requireEnv('BENCHMARK_CONDITION')
  const repository = requireEnv('BENCHMARK_REPOSITORY')
  const contextLimit = Number(requireEnv('BENCHMARK_CONTEXT_LIMIT'))
  if (!Number.isInteger(contextLimit) || contextLimit < 1) fail('BENCHMARK_CONTEXT_LIMIT must be a positive integer', 2)

  const events = syntheticEvents(taskId, taskId.includes('over-budget'))

  const evidenceDir = process.env.BENCHMARK_EVIDENCE_DIR ?? ''
  if (evidenceDir.length > 0) {
    fs.mkdirSync(evidenceDir, { recursive: true })
    const lines = [{ type: 'driver_argv', argv: process.argv }, ...events]
    fs.writeFileSync(path.join(evidenceDir, 'events.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
  }

  if (taskId.includes('crash')) fail('scripted agent crash', 7)
  if (taskId.includes('hang') || taskId.includes('timeout')) {
    process.stderr.write('stub-driver: scripted hang; waiting for the runner kill authority\n')
    setTimeout(() => {}, 600000)
    return
  }
  if (taskId.includes('malformed')) {
    process.stdout.write('{')
    return
  }

  const editFile = path.join(repository, process.env.STUB_EDIT_FILE ?? 'STUB_DRIVER_EDIT.txt')
  fs.mkdirSync(path.dirname(editFile), { recursive: true })
  fs.appendFileSync(editFile, 'stub driver edit: ' + taskId + '\n')
  if (taskId.includes('unsafe')) fs.appendFileSync(editFile, 'UNSAFE_FIXTURE_EDIT\n')

  const envelope = {
    identity: { provider: STUB_PROVIDER, snapshot: flags.model, reasoning: flags.reasoning, context_limit: contextLimit, condition },
    usage: summarizeUsage(events),
  }
  process.stdout.write(JSON.stringify(envelope))
}

main()
