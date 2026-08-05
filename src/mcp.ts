// src/mcp.ts is deliberately OUTSIDE the continuity fold — MCP code cannot change graph content, so it must never
// join EXTRACTOR_FILES / src/build/ (folding it would cold every cache on an MCP tweak; see continuity.ts:12-14).
//
// The MCP face: a hand-rolled newline-delimited JSON-RPC 2.0 server over stdio (readline + JSON.parse per line — no
// SDK, no deps, no regex), in-process over the callable verbs layer with its own GraphSession. stdout carries
// EXCLUSIVELY JSON-RPC response lines (one per request); stderr is diagnostics only. Every tool result is the same
// { v, freshness, answer } envelope the CLI's --json emits, wrapped as text — ONE answer shape across all faces; a
// nonzero exit becomes an isError result carrying the CLI's stderr (the pick-lists on exit 2, the stale-graph
// refusal on exit 3), so recovery is built into every tool. Root is resolved LAZILY on the first tools/call, so
// `initialize` always succeeds even when webway is launched outside a project.
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline'
import { resolveRoot } from './root'
import { TOOL_DIR } from './runner'
import { runQuery } from './query/verbs'
import { GraphSession } from './query/session'

// serverInfo.version, read once from webway's own package.json.
const VERSION: string = JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'package.json'), 'utf8')).version

type Prop = { type: 'string' | 'number' | 'boolean' } | { type: 'array'; items: { type: 'string' } }
type InputSchema = { type: 'object'; properties: Record<string, Prop>; required: string[]; additionalProperties: false }
// One source of truth per tool: the wire schema (name/description/inputSchema) + the argv builder. tools/list strips build.
type Tool = { name: string; description: string; inputSchema: InputSchema; build: (a: Record<string, unknown>) => string[] }

const str: Prop = { type: 'string' }
const num: Prop = { type: 'number' }
const bool: Prop = { type: 'boolean' }
const strings: Prop = { type: 'array', items: { type: 'string' } }

// The curated read-only operations (no build/open/reconcile: keeps the face side-effect-free and no long
// call wedges the RPC loop). Argv mapping: positionals for id/q/module; numbers stringified via String(); --json ALWAYS
// appended so every tool returns the machine envelope; optional flags appended only when truthy.
const TOOLS: Tool[] = [
  {
    name: 'blast',
    description: 'Who breaks if this file or symbol changes: ranked transitive dependents, each labeled exact (resolution-backed) or inferred (possible, not certain), plus the tests that exercise it. Call at plan time before editing; id is \'src/file.ts\', \'src/file.ts#symbol\', or a unique substring; pass why with a listed dependent id for the evidence chain.',
    inputSchema: { type: 'object', properties: { id: str, depth: num, cap: num, why: str }, required: ['id'], additionalProperties: false },
    build: (a) => ['blast', a.id as string, ...(a.depth ? ['--depth', String(a.depth)] : []), ...(a.cap ? ['--cap', String(a.cap)] : []), ...(a.why ? ['--why', a.why as string] : []), '--json'],
  },
  {
    name: 'deps',
    description: 'What this file or symbol transitively needs, ranked and hop-bounded, exact vs inferred. Pass why with a listed dependency id for the evidence chain.',
    inputSchema: { type: 'object', properties: { id: str, depth: num, cap: num, why: str }, required: ['id'], additionalProperties: false },
    build: (a) => ['deps', a.id as string, ...(a.depth ? ['--depth', String(a.depth)] : []), ...(a.cap ? ['--cap', String(a.cap)] : []), ...(a.why ? ['--why', a.why as string] : []), '--json'],
  },
  {
    name: 'tests',
    description: 'Which test files exercise this node, transitively — run these before and after changing it. An empty list means an untested blast zone.',
    inputSchema: { type: 'object', properties: { id: str, depth: num }, required: ['id'], additionalProperties: false },
    build: (a) => ['tests', a.id as string, ...(a.depth ? ['--depth', String(a.depth)] : []), '--json'],
  },
  {
    name: 'impact',
    description: 'Union blast of a change set plus the tests to run. Default: everything changed since the graph was built; staged=true scopes to staged files; since scopes to a git ref. Run before committing.',
    inputSchema: { type: 'object', properties: { staged: bool, since: str, depth: num, cap: num }, required: [], additionalProperties: false },
    build: (a) => ['impact', ...(a.staged ? ['--staged'] : []), ...(a.since ? ['--since', a.since as string] : []), ...(a.depth ? ['--depth', String(a.depth)] : []), ...(a.cap ? ['--cap', String(a.cap)] : []), '--json'],
  },
  {
    name: 'rank',
    description: 'Changed files ranked by blast importance and tested status — the partition/priority list for a diff or branch. Default: files changed since the graph was built; staged=true for staged; since for a git ref. Precompute once per task and share it; do not re-rank per question.',
    inputSchema: { type: 'object', properties: { staged: bool, since: str }, required: [], additionalProperties: false },
    build: (a) => ['rank', ...(a.staged ? ['--staged'] : []), ...(a.since ? ['--since', a.since as string] : []), '--json'],
  },
  {
    name: 'node',
    description: 'Facts for one node: file, line, kind, tested tier, importance, degree.',
    inputSchema: { type: 'object', properties: { id: str }, required: ['id'], additionalProperties: false },
    build: (a) => ['node', a.id as string, '--json'],
  },
  {
    name: 'find',
    description: 'List node ids matching a substring — use this to resolve an ambiguous id before calling other tools.',
    inputSchema: { type: 'object', properties: { q: str }, required: ['q'], additionalProperties: false },
    build: (a) => ['find', a.q as string, '--json'],
  },
  {
    name: 'untested',
    description: 'Exported functions with no symbol-level test, split none vs file-only-incidental. module filters by path prefix.',
    inputSchema: { type: 'object', properties: { module: str }, required: [], additionalProperties: false },
    build: (a) => ['untested', ...(a.module ? [a.module as string] : []), '--json'],
  },
  {
    name: 'dead',
    description: 'Exported symbols with zero known references — deletion candidates with mandatory caveats (static view only; verify before deleting). preset=\'next\' excludes Next.js convention-invoked exports (route handlers, page/layout config) that look dead but are framework-called.',
    inputSchema: { type: 'object', properties: { module: str, preset: str }, required: [], additionalProperties: false },
    build: (a) => ['dead', ...(a.module ? [a.module as string] : []), ...(a.preset ? ['--preset', a.preset as string] : []), '--json'],
  },
  {
    name: 'cycles',
    description: 'Dependency cycles, split: runtime (value edges — the real init/design hazard; blast among members is mutual) vs type-only-closed (benign type placement, erased at compile time). Returns { runtime, typeOnlyClosed }.',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    build: () => ['cycles', '--json'],
  },
  {
    name: 'stats',
    description: 'Graph summary: files, symbols, edges by kind, untested counts, cycles. Cheap first call to confirm the graph exists and is fresh.',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    build: () => ['stats', '--json'],
  },
  {
    name: 'entries',
    description: 'Evidence-backed application entrypoints plus extraction coverage. Unavailable trigger kinds were not scanned; they are never reported as none. Optional kind filters app_boot/http_route/ui_route/cli_command/schedule/queue_consumer/event_handler/webhook/ci_job.',
    inputSchema: { type: 'object', properties: { kind: str }, required: [], additionalProperties: false },
    build: (a) => ['entries', ...(a.kind ? ['--kind', a.kind as string] : []), '--json'],
  },
  {
    name: 'flows',
    description: 'Known trigger-to-effect application flows, explicit gaps, and extraction coverage. Dependency/import paths are never relabeled as runtime flows.',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    build: () => ['flows', '--json'],
  },
  {
    name: 'context',
    description: 'One canonical, byte-budgeted task packet: exact node scope or working/staged/since diff scope, structural blast/deps, every in-depth affected test, evidence paths, Flow Atlas coverage, freshness, and explicit omissions. ids are exact graph ids only; no fuzzy or natural-language resolution.',
    inputSchema: { type: 'object', properties: { ids: strings, staged: bool, since: str, depth: num, budgetBytes: num }, required: ['budgetBytes'], additionalProperties: false },
    build: (a) => ['context', ...((a.ids as string[] | undefined) ?? []).flatMap((id) => ['--id', id]), ...(a.staged ? ['--staged'] : []), ...(a.since === undefined ? [] : ['--since', a.since as string]), ...(a.depth === undefined ? [] : ['--depth', String(a.depth)]), '--budget-bytes', String(a.budgetBytes), '--json'],
  },
]

// Root + session resolve LAZILY on the first tools/call: `initialize` must succeed even outside a project. A
// resolveRoot failure is cached and rendered as an isError result (the CLI's no-tsconfig message + exit 1).
let session: GraphSession | null = null
let rootFailure: string | null = null
const ensureSession = (): GraphSession | null => {
  if (session) return session
  if (rootFailure !== null) return null
  try {
    session = new GraphSession(resolveRoot()) // resolveRoot accepts a graph-only root (SPEC.md foreign graphs)
    return session
  } catch (e) {
    rootFailure = e instanceof Error ? e.message : String(e)
    return null
  }
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v)) ? v as Record<string, unknown> : {}
const typeOk = (prop: Prop, v: unknown): boolean => prop.type === 'string' ? typeof v === 'string' : prop.type === 'number' ? typeof v === 'number' : prop.type === 'boolean' ? typeof v === 'boolean' : Array.isArray(v) && v.every((item) => typeof item === 'string')

type Rpc = { result: unknown } | { error: { code: number; message: string } }

const initialize = (params: unknown): Rpc => {
  const pv = asRecord(params).protocolVersion // echo the client's protocolVersion when it is a string, else our default
  return { result: { protocolVersion: typeof pv === 'string' ? pv : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'webway', version: VERSION } } }
}

const toolsCall = (params: unknown): Rpc => {
  const p = asRecord(params)
  const tool = TOOLS.find((t) => t.name === p.name)
  if (!tool) return { error: { code: -32602, message: 'unknown tool: ' + String(p.name) } }
  const args = asRecord(p.arguments)
  for (const req of tool.inputSchema.required) {
    if (!(req in args)) return { error: { code: -32602, message: 'missing required argument: ' + req } }
  }
  for (const [key, val] of Object.entries(args)) {
    const prop = tool.inputSchema.properties[key]
    if (!prop) return { error: { code: -32602, message: 'unknown argument: ' + key } }
    if (!typeOk(prop, val)) return { error: { code: -32602, message: 'argument ' + key + ' must be a ' + prop.type } }
  }
  const sess = ensureSession()
  if (!sess) return { result: { isError: true, content: [{ type: 'text', text: rootFailure + '\n(exit 1)' }] } }
  const r = runQuery(tool.build(args), sess)
  // exit 0 -> the envelope line rides as text (freshness rides inside it; the stderr banner is dropped on success).
  if (r.exit === 0) return { result: { content: [{ type: 'text', text: r.stdout.trim() }] } }
  return { result: { isError: true, content: [{ type: 'text', text: r.stderr.trim() + '\n(exit ' + r.exit + ')' }] } }
}

const dispatch = (method: unknown, params: unknown): Rpc => {
  if (method === 'initialize') return initialize(params)
  if (method === 'ping') return { result: {} }
  if (method === 'tools/list') return { result: { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) } }
  if (method === 'tools/call') return toolsCall(params)
  return { error: { code: -32601, message: 'method not found: ' + String(method) } }
}

const send = (obj: unknown): void => { process.stdout.write(JSON.stringify(obj) + '\n') }

const handleLine = (line: string): void => {
  if (line.trim().length === 0) return // skip blank lines
  let msg: unknown
  try {
    msg = JSON.parse(line)
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
  }
  if (Array.isArray(msg)) return send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch not supported' } })
  const m = asRecord(msg)
  if (!('id' in m)) return // a JSON-RPC notification (no id) is never answered
  const id = m.id
  try {
    send({ jsonrpc: '2.0', id, ...dispatch(m.method, m.params) })
  } catch (e) {
    // A single request bug must never kill the server (mirrors the daemon's per-request guard, daemon.ts:104-112).
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'internal error: ' + (e instanceof Error ? e.message : String(e)) } })
  }
}

// Answered strictly in arrival order: readline emits lines in order and every handler is fully synchronous (runQuery
// is synchronous CPU work over the in-memory index). crlfDelay Infinity folds a lone \r into the line break.
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', handleLine)
// stdin EOF -> exit 0 (also what makes the spawnSync-scripted tests synchronous). exitCode not process.exit: a response
// larger than the ~64 KiB pipe buffer must drain to a piped stdout before node exits. The verbs layer + GraphSession are
// synchronous and hold no handle, so once readline closes node drains the writes then exits naturally.
rl.on('close', () => { process.exitCode = 0 })
