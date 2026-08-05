// `webway validate <graph.json>`: the conformance checker for the SPEC.md contract — the tool a foreign
// extractor author runs against their emitted graph before expecting the toolchain to work. Standalone by
// design: no project, no session, no freshness gate (validating a file must work anywhere, including outside
// any repo), which is why query.ts dispatches it BEFORE the root guard.
//
// Severity split: ERROR = the graph is structurally unusable or lying (exit 1); warn = usable, but a named
// feature degrades (exit 0). The machine face mirrors the verbs' envelope shape with freshness: null.
import * as fs from 'node:fs'
import { isGitBlobSha } from './schema'

const NODE_KINDS = new Set(['file', 'function', 'class', 'const', 'test'])
const EDGE_KINDS = new Set(['imports', 'uses', 'calls', 'tests', 'wires'])
const CONFIDENCES = new Set(['exact', 'inferred'])
const TESTED_HOW = new Set(['symbol', 'file', 'none'])
const CONTRACT_VERSION = 7

type AnyNode = { id?: unknown; kind?: unknown; file?: unknown; tested?: unknown; testedHow?: unknown }
type AnyEdge = { from?: unknown; to?: unknown; kind?: unknown; confidence?: unknown; typeOnly?: unknown }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const isManifestStamp = (value: unknown): boolean => {
  if (!isRecord(value)) return false
  return Number.isInteger(value.mtime) && Number(value.mtime) >= 0 &&
    Number.isInteger(value.size) && Number(value.size) >= 0 &&
    isGitBlobSha(value.sha)
}

export const runValidate = (argv: string[]): number => {
  const json = argv.includes('--json')
  const target = argv.find((a) => !a.startsWith('--'))
  if (!target) {
    process.stderr.write('validate needs a graph path (webway validate <graph.json>)\n')
    return 1
  }

  const errors: string[] = []
  const warns: string[] = []
  const err = (s: string): void => { errors.push(s) }
  const warn = (s: string): void => { warns.push(s) }
  const cap = <T>(xs: T[], n: number): T[] => xs.slice(0, n)

  const finish = (): number => {
    const ok = errors.length === 0
    if (json) {
      process.stdout.write(JSON.stringify({ v: 1, freshness: null, answer: { ok, errors, warns, contractVersion: CONTRACT_VERSION } }) + '\n')
    } else {
      const lines = [(ok ? 'CONFORMING' : 'NOT CONFORMING') + ' (contract v' + CONTRACT_VERSION + ') — ' + errors.length + ' errors, ' + warns.length + ' warnings']
      for (const e of errors) lines.push('  ERROR ' + e)
      for (const w of warns) lines.push('  warn  ' + w)
      process.stdout.write(lines.join('\n') + '\n')
    }
    return ok ? 0 : 1
  }

  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(target, 'utf8'))
  } catch (e) {
    err('unreadable or unparseable: ' + (e instanceof Error ? e.message : String(e)))
    return finish()
  }

  const g = raw as { meta?: Record<string, unknown>; nodes?: unknown; edges?: unknown; adjacency?: unknown }
  if (!g || typeof g !== 'object' || !g.meta || typeof g.meta !== 'object') err('meta missing or not an object')
  if (!Array.isArray(g.nodes)) err('nodes missing or not an array')
  if (!Array.isArray(g.edges)) err('edges missing or not an array')
  if (errors.length) return finish()

  const meta = g.meta as Record<string, unknown>
  const nodes = g.nodes as AnyNode[]
  const edges = g.edges as AnyEdge[]

  if (meta.schemaVersion !== CONTRACT_VERSION) err('schemaVersion is ' + String(meta.schemaVersion) + '; this contract is v' + CONTRACT_VERSION)
  if (typeof meta.root !== 'string' || !meta.root) err('meta.root missing — the absolute path of the analysed tree at build time is mandatory')

  // --- identity (SPEC freshness contract): a graph must be attributable or readers refuse it fail-closed ---
  const hasKey = typeof meta.continuityKey === 'string'
  const extIdent = meta.extractor as { name?: unknown; version?: unknown } | undefined
  const wellFormedExtractor = !!extIdent && typeof extIdent.name === 'string' && !!extIdent.name && typeof extIdent.version === 'string' && !!extIdent.version
  if (!hasKey && !wellFormedExtractor) err("no identity: neither webway's continuity key nor a well-formed meta.extractor { name, version } — readers refuse unidentified graphs")
  if (wellFormedExtractor && extIdent!.name === 'webway-ts' && !hasKey) err("meta.extractor.name 'webway-ts' is reserved for the builtin extractor — pick your own name")
  if (wellFormedExtractor && extIdent!.name !== 'webway-ts' && hasKey) warn('foreign graph carries meta.continuityKey — reserved to the builtin, ignored by readers; drop it')

  // --- nodes: id uniqueness, vocabulary, id conventions, id<->file coherence, tested-tier coherence ---
  const ids = new Set<string>()
  const dupes: string[] = []
  const fileNodeIds = new Set<string>()
  for (const n of nodes) if ((n.kind === 'file' || n.kind === 'test') && typeof n.id === 'string') fileNodeIds.add(n.id)
  const testsEdgeTargets = new Set<string>()
  for (const e of edges) { if (e.kind === 'tests' && typeof e.to === 'string') testsEdgeTargets.add(e.to) }

  for (const n of nodes) {
    if (typeof n.id !== 'string' || !n.id) { err('a node has a missing/non-string id'); continue }
    const id = n.id
    if (ids.has(id)) dupes.push(id)
    ids.add(id)
    if (id.includes('\\')) err('id uses backslashes (ids are /-separated on every platform): ' + id)
    if (typeof n.kind !== 'string' || !NODE_KINDS.has(n.kind)) err('node ' + id + ' has invalid kind: ' + String(n.kind))
    if (typeof n.testedHow !== 'string' || !TESTED_HOW.has(n.testedHow)) err('node ' + id + ' has invalid testedHow: ' + String(n.testedHow))
    else if ((n.tested === true) !== (n.testedHow !== 'none')) err('node ' + id + ' lies about testing: tested=' + String(n.tested) + ' but testedHow=' + String(n.testedHow))
    else if (n.testedHow === 'symbol' && !testsEdgeTargets.has(id)) warn('node ' + id + ' claims a symbol-level test but no tests edge targets it')

    // Path convention: relative posix, no './' or '..' segments — the FIRST '#' splits file from symbol name
    // (graph-core keys symbolsByFile on it; impact/rank match git paths against file ids — this IS the contract).
    const firstHash = id.indexOf('#')
    const pathPart = firstHash >= 0 ? id.slice(0, firstHash) : id
    if (pathPart.startsWith('/')) err('id path must be relative to meta.root: ' + id)
    else if (pathPart.split('/').some((s) => s === '' || s === '.' || s === '..')) err("id path convention violated (no empty, '.', or '..' segments): " + id)

    if (n.kind === 'file' || n.kind === 'test') {
      if (firstHash >= 0) err("file-level node id must not contain '#': " + id)
      else if (n.file !== id) err('file-level node id must equal its file: ' + id + ' vs ' + String(n.file))
      if (n.kind === 'test' && (n as { isTest?: unknown }).isTest !== true) err("kind 'test' requires isTest: true — " + id)
    } else {
      if (firstHash < 0) err("symbol node id must be '<file>#<name>': " + id)
      else {
        if (!id.slice(firstHash + 1)) err('symbol id has an empty name: ' + id)
        if (pathPart !== n.file) err('symbol id/file mismatch: ' + id + ' vs file ' + String(n.file))
        else if (!fileNodeIds.has(pathPart)) err('symbol declared in a file that is not a node: ' + id + ' (missing ' + pathPart + ')')
      }
    }
  }
  if (dupes.length) err('duplicate node ids: ' + cap(dupes, 5).join(', ') + (dupes.length > 5 ? ' +' + (dupes.length - 5) + ' more' : ''))

  // --- edges: vocabulary, referential integrity, no self-loops ---
  let ghost = 0
  let anyTypeOnly = false
  for (const e of edges) {
    const from = typeof e.from === 'string' ? e.from : ''
    const to = typeof e.to === 'string' ? e.to : ''
    if (!from || !to) { err('an edge has missing endpoints'); continue }
    if (typeof e.kind !== 'string' || !EDGE_KINDS.has(e.kind)) err('edge ' + from + ' -> ' + to + ' has invalid kind: ' + String(e.kind))
    if (typeof e.confidence !== 'string' || !CONFIDENCES.has(e.confidence)) err('edge ' + from + ' -> ' + to + ' has invalid confidence: ' + String(e.confidence))
    if (from === to) err('self-loop edge: ' + from)
    if (!ids.has(from) || !ids.has(to)) ghost++
    if (e.typeOnly === true) anyTypeOnly = true
  }
  if (ghost) err(ghost + ' edge endpoint(s) reference nodes that do not exist (every from/to must be a node id)')

  // --- adjacency: OPTIONAL (the reader derives it from edges when absent — SPEC.md); wrong-when-present is
  // lying (ERROR: the reader trusts it verbatim, divergence silently contradicts the edge list) ---
  if (g.adjacency === undefined) {
    // fine: graph-core derives it with assembly semantics
  } else if (isRecord(g.adjacency)) {
    const adj = g.adjacency
    const expectedDepends = new Map<string, Set<string>>()
    const expectedDepended = new Map<string, Set<string>>()
    const expected = (map: Map<string, Set<string>>, id: string): Set<string> => {
      let values = map.get(id)
      if (!values) { values = new Set(); map.set(id, values) }
      return values
    }
    // Assembly collapses all edge kinds on the same ordered pair into one relation in each direction.
    for (const e of edges) {
      const from = typeof e.from === 'string' ? e.from : ''
      const to = typeof e.to === 'string' ? e.to : ''
      if (!from || !to || from === to || !ids.has(from) || !ids.has(to)) continue
      expected(expectedDepends, from).add(to)
      expected(expectedDepended, to).add(from)
    }

    type Issue = { count: number; examples: string[] }
    const issue = (): Issue => ({ count: 0, examples: [] })
    const note = (bucket: Issue, example: string): void => {
      bucket.count++
      if (bucket.examples.length < 5) bucket.examples.push(example)
    }
    const emit = (bucket: Issue, label: string): void => {
      if (bucket.count) err(bucket.count + ' ' + label + ' (first: ' + bucket.examples.join(', ') + ')')
    }
    const badKeys = issue()
    const badEntries = issue()
    const badArrays = issue()
    const duplicates = issue()
    const nonNodeTargets = issue()
    const phantoms = issue()
    const missing = issue()

    for (const [id, value] of Object.entries(adj)) {
      if (!ids.has(id)) note(badKeys, id)
      if (!isRecord(value)) { note(badEntries, id); continue }

      const checkList = (direction: 'dependsOn' | 'dependedOnBy', wanted: Set<string>): void => {
        const rawList = value[direction]
        if (!Array.isArray(rawList)) { note(badArrays, id + '.' + direction); return }

        const seen = new Set<unknown>()
        const actual = new Set<string>()
        for (const target of rawList) {
          if (seen.has(target)) note(duplicates, id + '.' + direction + ' repeats ' + String(target))
          seen.add(target)
          if (typeof target !== 'string' || !ids.has(target)) {
            note(nonNodeTargets, id + '.' + direction + ' -> ' + String(target))
            continue
          }
          actual.add(target)
          if (!wanted.has(target)) note(phantoms, id + '.' + direction + ' -> ' + target)
        }
        for (const target of wanted) {
          if (!actual.has(target)) note(missing, id + '.' + direction + ' lacks ' + target)
        }
      }

      checkList('dependsOn', expectedDepends.get(id) ?? new Set())
      checkList('dependedOnBy', expectedDepended.get(id) ?? new Set())
    }

    // An edge endpoint omitted from adjacency is a missing real relation, not merely a missing optional node.
    for (const [id, wanted] of expectedDepends) {
      if (Object.prototype.hasOwnProperty.call(adj, id)) continue
      for (const target of wanted) note(missing, id + '.dependsOn lacks ' + target)
    }
    for (const [id, wanted] of expectedDepended) {
      if (Object.prototype.hasOwnProperty.call(adj, id)) continue
      for (const target of wanted) note(missing, id + '.dependedOnBy lacks ' + target)
    }

    emit(badKeys, 'adjacency key(s) are not node ids')
    emit(badEntries, 'adjacency entry/entries are not objects')
    emit(badArrays, 'adjacency direction array(s) are missing or malformed')
    emit(duplicates, 'duplicate adjacency value(s)')
    emit(nonNodeTargets, 'adjacency target(s) are not node ids')
    emit(phantoms, 'phantom adjacency value(s) have no matching edge relation')
    emit(missing, 'real edge relation(s) are missing from adjacency')
  } else {
    err('adjacency present but not an object')
  }

  // --- meta: feature degrades ---
  if (typeof meta.builtAt !== 'string') warn('meta.builtAt absent — answers cannot state their age')
  if (typeof meta.note !== 'string' || !meta.note) warn('meta.note absent — tell readers what YOUR labels mean (see SPEC.md)')
  if (meta.manifest === undefined) {
    warn('meta.manifest absent — the freshness gate cannot detect drift (LAGS); see SPEC.md for portable SHA and optimized stamp forms')
  } else if (!isRecord(meta.manifest)) {
    err('meta.manifest must be an object mapping file ids to SHA strings or { mtime, size, sha } stamps')
  } else {
    const malformed = Object.entries(meta.manifest).filter(([, value]) =>
      !isGitBlobSha(value) && !isManifestStamp(value))
    if (malformed.length) {
      err('meta.manifest has ' + malformed.length + ' malformed value(s): ' + cap(malformed.map(([id]) => id), 5).join(', ') +
        (malformed.length > 5 ? ' +' + (malformed.length - 5) + ' more' : '') +
        ' (expected a 40-character lowercase Git blob SHA or { non-negative integer mtime, size, sha })')
    } else if (Object.keys(meta.manifest).length === 0) {
      warn('meta.manifest is empty — the freshness gate cannot verify any analysed file')
    }
  }
  const extractor = meta.extractor as { name?: unknown; sourceExts?: unknown } | undefined
  if (extractor && typeof extractor.name === 'string' && extractor.name !== 'webway-ts' && !Array.isArray(extractor.sourceExts)) warn('meta.extractor.sourceExts absent — impact/rank fall back to the TS/JS extension list and will drop your language\'s files from diffs')
  if (!Array.isArray(meta.cycles)) warn('meta.cycles absent — the cycles verb and mutual-dependency tags degrade')
  if (anyTypeOnly && !Array.isArray(meta.runtimeCycles)) warn('typeOnly edges present but meta.runtimeCycles absent — cycle reporting falls back to the full list (type-only cycles will look real)')

  // --- canonical order (determinism/diffability — recommended, not required) ---
  for (let i = 1; i < nodes.length; i++) {
    if (String(nodes[i - 1]!.id) > String(nodes[i]!.id)) { warn('nodes are not sorted by id — canonical order makes graphs diffable and builds comparable'); break }
  }
  for (let i = 1; i < edges.length; i++) {
    const a = edges[i - 1] as { from: string; to: string; kind: string }
    const b = edges[i] as { from: string; to: string; kind: string }
    if (a.from > b.from || (a.from === b.from && (a.to > b.to || (a.to === b.to && a.kind > b.kind)))) { warn('edges are not sorted by (from, to, kind) — canonical order makes graphs diffable'); break }
  }

  return finish()
}
