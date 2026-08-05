// Single source of truth for usage accounting: both drivers
// sum their event ledgers with these functions, and verifyRunDirectory is documented to re-derive
// usage from the preserved events.jsonl with the SAME functions, so driver and verifier cannot
// drift apart. Pure functions only: no fs, no network, no process state, no regex.
//
// Input is Claude Code stream-json events, one JSON object per line:
//   {"type":"assistant","message":{"id","usage":{input_tokens,cache_creation_input_tokens,
//     cache_read_input_tokens,output_tokens},"content":[{"type":"tool_use","id",...},...]}}
//   {"type":"user","message":{"content":[{"type":"tool_result","tool_use_id","content"},...]}}
//   {"type":"result",...}  cumulative summary - IGNORED (it duplicates the per-message sums)
//
// Frozen counting rules:
//   uncached_input    = sum input_tokens + cache_creation_input_tokens over assistant usage blocks
//   cached_input      = sum cache_read_input_tokens
//   output            = sum output_tokens
//   reasoning         = 0  (the provider bills reasoning inside output tokens; token_accounting notes it)
//   product_internal  = 0  (neither product runs an internal model at the pinned versions)
//   tool_calls        = count of tool_use content blocks in assistant events
//   tool_output_bytes = sum of tool_result content bytes in user events
//
// Some CLI versions emit one assistant event per content block, repeating message.id and its usage:
// usage therefore counts once per message.id, tool_use once per block id, tool_result once per
// tool_use_id; entries without an id count once per occurrence. Per-event usage semantics of the
// pinned CLI version remain a seal-time verification item.

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

// non-integers and negatives contribute 0: the summary stays total; the envelope validator still rejects fabricated shapes downstream
const countable = (value) => Number.isInteger(value) && value >= 0 ? value : 0

const utf8Bytes = (text) => Buffer.byteLength(text, 'utf8')

const contentBytes = (content) => {
  if (typeof content === 'string') return utf8Bytes(content)
  if (Array.isArray(content)) {
    let total = 0
    for (const item of content) {
      if (isObject(item) && typeof item.text === 'string') total += utf8Bytes(item.text)
      else total += utf8Bytes(JSON.stringify(item) ?? '')
    }
    return total
  }
  if (content === undefined || content === null) return 0
  return utf8Bytes(JSON.stringify(content) ?? '')
}

export const parseEventLines = (text) => {
  const events = []
  let malformed = 0
  for (const line of String(text).split('\n')) {
    if (line.length === 0) continue
    try { events.push(JSON.parse(line)) } catch { malformed += 1 }
  }
  return { events, malformed_lines: malformed }
}

// returns the exact raw-usage shape the run envelope carries; the runner derives gross/net itself
export const summarizeUsage = (events) => {
  const usage = {
    tokens: { uncached_input: 0, cached_input: 0, output: 0, reasoning: 0, product_internal: 0 },
    tool_calls: 0,
    tool_output_bytes: 0,
  }
  const usageSeen = new Set()
  const toolUseSeen = new Set()
  const toolResultSeen = new Set()
  for (const event of Array.isArray(events) ? events : []) {
    if (!isObject(event) || !isObject(event.message)) continue
    const message = event.message
    if (event.type === 'assistant') {
      if (isObject(message.usage)) {
        const key = typeof message.id === 'string' && message.id.length > 0 ? message.id : null
        if (key === null || !usageSeen.has(key)) {
          if (key !== null) usageSeen.add(key)
          usage.tokens.uncached_input += countable(message.usage.input_tokens) + countable(message.usage.cache_creation_input_tokens)
          usage.tokens.cached_input += countable(message.usage.cache_read_input_tokens)
          usage.tokens.output += countable(message.usage.output_tokens)
        }
      }
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (!isObject(block) || block.type !== 'tool_use') continue
          const key = typeof block.id === 'string' && block.id.length > 0 ? block.id : null
          if (key !== null && toolUseSeen.has(key)) continue
          if (key !== null) toolUseSeen.add(key)
          usage.tool_calls += 1
        }
      }
    } else if (event.type === 'user' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!isObject(block) || block.type !== 'tool_result') continue
        const key = typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0 ? block.tool_use_id : null
        if (key !== null && toolResultSeen.has(key)) continue
        if (key !== null) toolResultSeen.add(key)
        usage.tool_output_bytes += contentBytes(block.content)
      }
    }
  }
  return usage
}

export const summarizeEventsText = (text) => {
  const { events, malformed_lines } = parseEventLines(text)
  return { usage: summarizeUsage(events), malformed_lines, usage_events_seen: events.some((event) => isObject(event) && event.type === 'assistant' && isObject(event.message) && isObject(event.message.usage)) }
}
