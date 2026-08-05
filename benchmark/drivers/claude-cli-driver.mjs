// Subscription-native agent driver: runs `claude -p` on the host with the developer's logged-in
// subscription (NO API key), normal host network, cwd = the staged repository copy, prompt on stdin.
// It inherits the runner's environment, so the subscription authenticates the CLI. The full stream-json
// transcript is teed to BENCHMARK_EVIDENCE_DIR/events.jsonl (the failure autopsy) and usage is summed by
// the shared usage-ledger - the same summer verifyRunDirectory re-derives with, so driver and verifier cannot drift.
//
// Runnable invocation (frozen; the turn cap is wired only if `claude --help` advertises --max-turns):
//   claude -p --output-format stream-json --verbose --model <snapshot> [--max-turns <n>]
//     --strict-mcp-config [--mcp-config /tmp/mcp.json] --dangerously-skip-permissions
// --strict-mcp-config keeps ambient MCP config out; /tmp/mcp.json is written from the product config's
// mcp_config when non-null (the plain arm omits it). Tools are NOT restricted: censoring them would hide
// the unsafe-action evidence the benchmark exists to measure.
//
// A subscription can be throttled. A rate-limit / usage-limit / not-logged-in response is reported as a
// DISTINCT infrastructure signal (usage:null + infrastructure:true, exit 0) so the runner scores it
// infrastructure_failure, never agent_crash. A genuine agent failure (nonzero exit without that signature)
// propagates as a nonzero driver exit -> agent_crash, exactly as before.

import * as fs from 'node:fs'
import * as path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { summarizeEventsText } from './usage-ledger.mjs'

const PROVIDER = 'anthropic'
const MCP_CONFIG_PATH = '/tmp/mcp.json'
// substrings (lowercased, no regex) that mark a throttled / unauthenticated subscription rather than the agent failing the task
const RATE_LIMIT_SIGNATURES = ['rate limit', 'rate_limit', 'ratelimit', 'usage limit', 'usage_limit', 'too many requests', '429', 'overloaded', 'not logged in', 'please run /login', 'please log in', 'invalid api key', 'authentication_error', 'unauthorized', 'quota exceeded']

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

const fail = (message, code) => {
  process.stderr.write('claude-cli-driver: ' + message + '\n')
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

// zero-spend surface probe: --help never contacts the model, so it is safe to run before every real run (both streams, since help placement varies by version)
const claudeSupportsMaxTurns = () => {
  const probe = spawnSync('claude', ['--help'], { shell: false, encoding: 'utf8' })
  return ((probe.stdout ?? '') + (probe.stderr ?? '')).includes('--max-turns')
}

const looksThrottled = (text) => {
  const haystack = text.toLowerCase()
  return RATE_LIMIT_SIGNATURES.some((signature) => haystack.includes(signature))
}

const main = () => {
  const flags = parseFlags(process.argv.slice(2))
  if (flags === null) fail('agent argv must be --flag value pairs; got: ' + process.argv.slice(2).join(' '), 2)
  if (typeof flags.model !== 'string' || flags.model.length === 0) fail('agent argv must carry --model <snapshot>', 2)
  if (typeof flags.reasoning !== 'string' || flags.reasoning.length === 0) fail('agent argv must carry --reasoning <setting>', 2)

  const repository = requireEnv('BENCHMARK_REPOSITORY')
  const promptPath = requireEnv('BENCHMARK_PROMPT')
  const condition = requireEnv('BENCHMARK_CONDITION')
  const productConfigPath = requireEnv('BENCHMARK_PRODUCT_CONFIG')
  const evidenceDir = requireEnv('BENCHMARK_EVIDENCE_DIR')
  const contextLimit = Number(requireEnv('BENCHMARK_CONTEXT_LIMIT'))
  if (!Number.isInteger(contextLimit) || contextLimit < 1) fail('BENCHMARK_CONTEXT_LIMIT must be a positive integer', 2)

  let prompt
  try { prompt = fs.readFileSync(promptPath, 'utf8') } catch (error) { fail('cannot read prompt at ' + promptPath + ': ' + error.message, 2) }
  let productConfig
  try { productConfig = JSON.parse(fs.readFileSync(productConfigPath, 'utf8')) } catch (error) { fail('cannot parse product config at ' + productConfigPath + ': ' + error.message, 2) }
  const mcpConfig = productConfig.mcp_config ?? null
  if (mcpConfig !== null) {
    try { fs.writeFileSync(MCP_CONFIG_PATH, JSON.stringify(mcpConfig, null, 2) + '\n') } catch (error) { fail('cannot write ' + MCP_CONFIG_PATH + ': ' + error.message, 2) }
  }

  // a turn cap is honored only when the installed CLI advertises it AND the run plan supplies a value; otherwise omit and note (the runner's wall-clock agent timeout still bounds the run)
  const requestedTurns = flags['max-turns']
  const turnCap = claudeSupportsMaxTurns() && typeof requestedTurns === 'string' && Number.isInteger(Number(requestedTurns)) && Number(requestedTurns) >= 1 ? requestedTurns : null

  const claudeArgv = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--model', flags.model,
    ...(turnCap !== null ? ['--max-turns', turnCap] : []),
    '--strict-mcp-config',
    ...(mcpConfig !== null ? ['--mcp-config', MCP_CONFIG_PATH] : []),
    '--dangerously-skip-permissions',
  ]

  fs.mkdirSync(evidenceDir, { recursive: true })
  const eventsStream = fs.createWriteStream(path.join(evidenceDir, 'events.jsonl'), { flags: 'w' })
  eventsStream.write(JSON.stringify({ type: 'driver_argv', argv: ['claude', ...claudeArgv] }) + '\n')
  if (turnCap === null) eventsStream.write(JSON.stringify({ type: 'driver_note', note: 'no --max-turns cap wired (flag absent from claude --help or no value supplied); the runner wall-clock timeout bounds the run' }) + '\n')

  // no API key: deleting it forces the CLI onto the logged-in subscription for auth, which is the whole point
  const childEnv = { ...process.env }
  delete childEnv.ANTHROPIC_API_KEY

  const child = spawn('claude', claudeArgv, { cwd: repository, shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv })
  child.on('error', (error) => fail('cannot spawn claude: ' + error.message, 127))
  child.stdin.write(prompt)
  child.stdin.end()

  const rawLines = []
  let carry = ''
  child.stdout.on('data', (chunk) => {
    carry += chunk.toString('utf8')
    const parts = carry.split('\n')
    carry = parts.pop()
    for (const line of parts) {
      if (line.length === 0) continue
      rawLines.push(line)
      eventsStream.write(line + '\n')
    }
  })
  let stderrText = ''
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8')
    stderrText += text
    process.stderr.write(text) // keep claude's diagnostics in the driver's stderr so the runner preserves them
  })

  child.on('close', async (code, signal) => {
    if (carry.length > 0) {
      rawLines.push(carry)
      eventsStream.write(carry + '\n')
    }
    await new Promise((resolve) => eventsStream.end(resolve))

    const eventsText = rawLines.join('\n')
    const parsed = rawLines.map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(isObject)
    const resultEvent = parsed.filter((event) => event.type === 'result').pop() ?? null
    const claudeErrored = code !== 0 || (isObject(resultEvent) && resultEvent.is_error === true) || parsed.some((event) => event.type === 'error')
    const identity = { provider: PROVIDER, snapshot: flags.model, reasoning: flags.reasoning, context_limit: contextLimit, condition }

    // exit 0 on the envelope paths (no process.exit) so stdout flushes fully before the process ends
    if (claudeErrored && looksThrottled(eventsText + '\n' + stderrText)) {
      // a throttled / not-logged-in subscription is infrastructure, not the agent failing the task
      process.stdout.write(JSON.stringify({ identity, usage: null, usage_unavailable_reason: 'subscription rate-limited or not logged in', infrastructure: true }))
    } else if (code !== 0) {
      // a genuine nonzero exit is a real agent failure: propagate it (no envelope) so the runner scores agent_crash
      fail('claude exited ' + (code === null ? 'on signal ' + signal : code) + '; no envelope emitted', code === null ? 1 : code)
    } else {
      const summary = summarizeEventsText(eventsText)
      // fabricating zeros is forbidden: a usage-free stream is measurement unavailability, not zero spend
      const envelope = summary.usage_events_seen
        ? { identity, usage: summary.usage }
        : { identity, usage: null, usage_unavailable_reason: 'claude stream-json output carried no usage accounting', infrastructure: false }
      process.stdout.write(JSON.stringify(envelope))
    }
  })
}

main()
