# The webway graph contract (`webway.json`, schema version 7)

webway is split on purpose: **one extractor speaks a language; everything else speaks this file.**
The engine (`webway/graph-core`), the CLI verbs, the daemon, the MCP face, the freshness gate, and
the offline viewer all consume `webway.json` alone. Produce a conforming graph for any language and
you inherit the whole toolchain — blast, tests, impact, rank, dead, cycles, diff/ratchet, review,
the viewer — without touching a line of it.

This document is that contract. The reference producer is webway's own TypeScript extractor
(`src/build/`); the conformance tooling is `webway validate <graph.json>` plus the hand-authored
foreign fixture under `test/` (a fake non-TS project the whole verb suite runs against).

The versioning stance: the protocol version IS `meta.schemaVersion` (currently **7**). Additive
meta keys do not bump it; a change to the meaning or shape of nodes/edges does.

## The honesty rule (read this first)

webway's one non-negotiable: **never present a guess as a fact.** Every edge carries a
`confidence`:

- `exact` — backed by resolution the producer can prove (module resolution, declared references).
  Consumers are told to act on exact rows *without re-verification*.
- `inferred` — possible, not certain (heuristic call graphs, name-based matching). Consumers treat
  these as leads.

A producer that cannot tell the difference for some edge class MUST emit that class as `inferred`.
Emitting uncertain edges as `exact` is the one way to be non-conforming while passing every
structural check — it poisons the label the entire toolchain is built on. This is why a
tree-sitter-grade extractor is still legitimate: imports it can resolve are `exact`, call-ish
references are `inferred`, and the labels say so.

## Identifiers

- A **file id** is the file's path relative to `meta.root`, with `/` separators on every platform:
  `src/db/client.ts`, `pkg/handlers.py`.
- A **symbol id** is `<file id>#<symbol name>`: `pkg/handlers.py#handle_request`. The `#` is the
  only reserved character; the symbol name is everything after the LAST `#`.
- Ids are unique across the graph. Every edge endpoint refers to a node that exists.

## Nodes

```jsonc
{
  "id": "pkg/handlers.py#handle_request",
  "kind": "function",          // file | function | class | const | test
  "name": "handle_request",
  "file": "pkg/handlers.py",   // the containing file id (for file nodes: itself)
  "dir": "pkg",                 // dirname of file, '' at root
  "module": "pkg",              // producer's grouping label (viewer treemap uses it); dir is fine
  "line": 12,                   // 1-based declaration line (0 acceptable when unknown — say so in docs)
  "endLine": 40,                // OPTIONAL symbol span end
  "exported": true,             // visible outside its file, in the language's own sense
  "isTest": false,
  "tested": true,
  "testedHow": "symbol"        // symbol | file | none  (see tested tiers)
}
```

- `kind: "test"` marks a test FILE node; test files also set `isTest: true`.
- A producer that extracts only files (no symbols) is conforming — symbol-level verbs simply have
  less to say. Emit what you can prove.

### Tested tiers

`testedHow` is webway's second honesty axis — it means *a test references this*, never coverage:

- `symbol` — a test refers to this symbol by name (the producer resolved the reference).
- `file` — a test imports/loads the containing file; the symbol itself was never referenced
  (incidental).
- `none` — no test touches the file.

Coherence rules (validate enforces): `tested === (testedHow !== 'none')`; a `symbol`-tier node
implies a matching `tests` edge exists; file nodes use `file`/`none` only.

## Edges

```jsonc
{ "from": "src/app.ts", "to": "src/core.ts", "kind": "imports", "confidence": "exact" }
```

- `kind`: `imports` (file → file), `uses` (file → symbol, a named reference resolved to its
  declaration), `calls` (symbol → symbol), `tests` (test file → file or symbol), `wires`
  (hand-declared, from the `webway.wires.json` sidecar).
- Expected confidence pairing in the reference producer: `imports`/`uses`/file-level `tests` =
  `exact`; `calls`/symbol-level `tests`/`wires` = `inferred`. A producer with compiler-grade call
  resolution MAY emit `calls` as `exact` — the label must simply be true.
- `typeOnly: true` (optional) — the dependency is erased at runtime (TS `import type` and kin).
  Type-only edges are REAL compile-time breakage: they stay in blast/deps/importance. Their one
  special treatment: cycles closed only by type-only edges are reported as benign
  (`meta.runtimeCycles`). Languages without the concept simply never set it.
- `reexport: true` (optional) — a star re-export republishing the target module (feeds `dead`'s
  external-visibility exclusion).
- No self-loops. One edge per (from, to, kind) — merge duplicates; a value contribution clears
  `typeOnly` on merge (over-approximating runtime is the safe direction).

## `meta`

Mandatory:

| key | meaning |
|---|---|
| `schemaVersion` | this contract's version — `7` |
| `root` | absolute path of the analysed tree at build time |
| `builtAt` | ISO timestamp |
| `note` | one paragraph telling a HUMAN/agent reader what the labels mean for THIS producer |

Strongly recommended (each unlocks a feature; absence degrades that feature, documented below):

| key | unlocks |
|---|---|
| `manifest` — a portable SHA string or optimized stat stamp for every analysed file (see below) | the freshness gate's LAGS detection — language-agnostic staleness warnings on every answer |
| `cycles` — `string[][]` of non-trivial SCC member ids | the `cycles` verb, mutual-dependency tags in blast |
| `runtimeCycles` — SCCs over non-`typeOnly` edges | the benign-vs-real cycle split and the ratchet's cycle metric (absent → consumers fall back to `cycles`) |
| `extractor` — see the freshness contract | honest gate behavior for non-TS producers |
| counts (`fileCount`, `edgeKinds`, `untestedExportedFunctions`, …) | `stats` (readers may recompute) |

### Manifest entries

`manifest` maps each relative file id to either of these forms; one manifest may mix them:

- Portable: `"src/a.ts": "<sha>"`. Readers re-hash this file on every freshness check.
- Optimized: `"src/a.ts": { "mtime": 1750000000000, "size": 1234, "sha": "<sha>" }`.
  Readers skip the file read while its integer millisecond mtime and byte size are unchanged; after either
  moves, the SHA remains the authority.

In both forms `<sha>` is the 40-character lowercase Git blob SHA-1: SHA-1 of
`"blob " + byteLength + "\0" + bytes` (the value from `git hash-object`), not SHA-1 of the bare bytes.
`mtime` and `size` are non-negative integers. A missing file, malformed entry, or stat/read failure encountered
during a check must never be reported fresh. Native webway producers emit optimized stamps; foreign producers
may use the simpler portable form without reproducing the stat fast path.

## `adjacency`

Optional exact projection of `edges`:
`{ "<id>": { "dependsOn": [ids], "dependedOnBy": [ids] } }`. For every distinct ordered pair
`from -> to` represented by one or more edges, `to` appears exactly once in `from.dependsOn` and `from`
appears exactly once in `to.dependedOnBy`. Both arrays are required on every present entry; values are unique
existing node ids, and no value may lack its corresponding edge pair. Edge kinds sharing the same pair collapse
to one adjacency relation. Isolated nodes may be omitted (or represented by two empty arrays).

Producers SHOULD emit adjacency because the engine consumes it directly; consumers derive the same projection
when the whole field is absent. `webway validate` checks exact forward and reverse equivalence when it is present.

## Canonical order

Nodes sorted by `id`; edges by `(from, to, kind)`; plain byte-wise string compares (never
locale-aware). Two builds of the same tree should be byte-identical apart from `builtAt` — that
determinism is what makes graphs diffable and the warm/cold equivalence testable. Validate warns
when order is non-canonical.

## The freshness contract

webway's gate promises the reader is *never silently stale*. For the built-in TS extractor the
reader can recompute everything; for a foreign producer it cannot recompute your build rules — so
the contract splits ownership honestly:

- **Identity.** A foreign graph declares its producer:
  `meta.extractor = { "name": "scip-python", "version": "0.3.1", "sourceExts": [".py"], "rulesFiles": ["pyproject.toml"] }`.
  The name `webway-ts` is reserved for the built-in extractor. Foreign producers MUST NOT write
  `meta.continuityKey`/`meta.continuityParts` (they cannot recompute webway's own key; writing one
  would gate you permanently stale). `rulesFiles` (optional) names the manifest entries that ARE
  your build rules — see the drift rule below.
- **What the reader still owns, for any language:**
  - *Contract version* — `meta.schemaVersion !== 7` refuses with exit 3, like any continuity break.
  - *Drift (LAGS)* — with `meta.manifest` present, every query checks the manifest's own files: portable
    entries are re-hashed, while optimized entries use their stat pair before hashing movers. Content SHA
    decides changes; a missing file or stat/read failure encountered by the check cannot pass as fresh. The
    banner's rebuild hint points at YOUR extractor, by name.
  - *Rule drift (exit 3)* — manifest entries named in `meta.extractor.rulesFiles` are a severity tag on
    the same byte machinery: drift in an ordinary entry surfaces as LAGS, drift in a rules file means
    "built by different rules" and escalates to the exit-3 refusal.
- **What stays yours (the producer's obligations):**
  - *Continuity* — when your rules change (your config, your version), rebuild. The banner states
    `continuity extractor-owned: <name>@<version>` on every answer so nobody mistakes the reader
    for having checked it. Tip: include your config files (`pyproject.toml`, `go.mod`) as manifest
    entries — their drift then surfaces as LAGS through the same byte machinery.
  - *Added files* — the reader's added-scan is tsconfig-driven and is skipped for foreign graphs;
    new files appear indirectly (their importers' bytes change) and fully on your next build.
- **No manifest → UNKNOWN.** The verbs still answer (exit 0), under a loud
  `# webway UNKNOWN` banner with `fresh: false` in the machine envelope. The gate never claims
  fresh when it cannot know.
- `impact`/`rank` filter diffs by `meta.extractor.sourceExts` when declared (otherwise the TS/JS
  default list — which would drop your language's files; `validate` warns about this).

Readers resolve a project root by walking up for `.webway/webway.json` OR `tsconfig.json` —
a conforming graph is queryable from inside any tree, no TypeScript required.

## Conformance

`webway validate <graph.json>` is the contract's checker — standalone, runnable anywhere, no
project needed. Severity split:

- **ERROR (exit 1: the graph is unusable or lying):** unparseable file; missing/malformed
  meta/nodes/edges; `schemaVersion` ≠ 7; duplicate node ids; backslash ids; invalid node/edge/
  confidence/testedHow vocabulary; symbol id whose file part ≠ its `file`; file node id ≠ `file`;
  edge endpoints that aren't nodes; self-loops; malformed manifest values; adjacency present but malformed
  or inconsistent with the edges in either direction.
- **warn (exit 0: usable, a named feature degrades):** `meta.manifest` absent
  (no LAGS); `meta.cycles` absent (cycle reporting says *unknown*, never *none* — absence of data
  is not absence of cycles, and the diff ratchet skips its cycle arm when either side lacks data);
  `runtimeCycles` absent while `typeOnly` edges exist; `sourceExts` absent; missing
  root/builtAt/note; non-canonical ordering.

The conformance seed lives in this repo's test suite: a hand-authored graph over a fake Python
tree (no tsconfig anywhere) that must validate clean and answer through the whole verb suite —
blast over `calls` edges, `untested` tiers, `rank --since` over a `.py` diff, the extractor-owned
fresh/LAGS banners, and the schema-mismatch refusal. "webway supports «language»" means exactly:
your extractor's output passes `validate` with zero errors and behaves like that fixture. Open an
issue with your extractor and we will grow the kit around it.

## Producer tiers (guidance, not requirements)

- **Tier 2 — native compiler/language service** (the built-in TS extractor): richest symbols,
  `uses`/`calls` edges, symbol-level tests.
- **Tier 1 — SCIP or LSIF converters**: compiler-grade definitions/references already exist for
  Python, Go, Java, Rust and friends via maintained indexers; a converter maps an index dump to
  this contract. References resolve → `exact`; anything heuristic → `inferred`.
- **Tier 0 — syntax-only extractors** (tree-sitter grade): imports you resolve are `exact`;
  call-ish name matches are `inferred`; tests by the language's filename/marker conventions.
  Fully legitimate under the honesty rule — the labels carry the uncertainty. The shipped
  `webway build-python` and `webway build-go` (`src/build-python.ts`, `src/build-go.ts`) are the
  reference Tier-0 producers: file-granularity, path-resolved imports only, each language's own test
  conventions, `meta.note` stating their limits.

Per-language test conventions are the hidden cost line: "a test references this" means pytest
files, `#[cfg(test)]` modules, `_test.go` files — each producer owns its convention and documents
it in `meta.note`.
