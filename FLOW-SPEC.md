# The Webway Flow Atlas contract (`flow.json`, schema version 1)

`flow.json` is a semantic overlay beside `.webway/webway.json`. The structural graph answers dependency and
change questions; the Flow Atlas answers which externally meaningful work entries, effects, and end-to-end
paths an adapter can actually prove. Keeping the artifacts separate lets flow semantics evolve without forcing
every language producer to understand application frameworks.

The automatic producers are intentionally narrow: root `package.json#bin` declarations become exact
`cli_command` entries, while named Next.js app/pages conventions become inferred `app_boot`, `http_route`,
and `ui_route` entries. A reviewed root `webway.flows.json` can declare any trigger kind, observable effect
sites, and ordered entry-to-effect flows when framework/runtime registration is outside static extraction.
Declarations are labeled `declared`, never `exact` or `observed`, and no adapter relabels imports as execution.

## Top-level shape

```jsonc
{
  "schemaVersion": 1,
  "flowContinuityKey": "<sha256 of Flow Atlas rules and TypeScript version>",
  "graphSchemaVersion": 7,
  "artifactFingerprint": "<sha256 of structural facts and source manifest>",
  "builtAt": "2026-07-10T00:00:00.000Z",
  "extractors": [],
  "inputs": [],
  "triggers": [],
  "effects": [],
  "facts": [],
  "flows": [],
  "gaps": [],
  "coverage": { "triggerKinds": {}, "effects": {}, "flows": {} }
}
```

The artifact fingerprint binds an overlay to one structural graph. Readers reject a mismatched overlay instead
of combining facts from different builds. The separate `flowContinuityKey` binds it to the rules that produced
the semantic facts: the bytes of `src/flow.ts`, sorted rule modules under `src/flow/`, and the TypeScript
version. A rules mismatch, or a legacy overlay without this key, is stale and requires a Flow Atlas rebuild;
a malformed key is invalid. Flow-rule changes never invalidate otherwise sound structural graph queries.

## Evidence inputs and freshness

Every scanned configuration source is an input, including absence:

```jsonc
{ "file": "package.json", "state": "present", "fingerprint": "<git-blob-sha>", "purpose": "node-package CLI entry discovery" }
```

An absent input omits `fingerprint`. Readers re-check present fingerprints and absent-file state. This matters
for zero-result scans: adding the first `package.json`, `bin` declaration, or `webway.flows.json` must make the
overlay stale even when no previous fact existed and the base graph remains valid. Together, the rule key, graph fingerprint, and
input fingerprints prove which extraction rules, structural artifact, and project evidence produced the atlas.

## Evidence classes

- `exact` — directly encoded and resolved in syntax or configuration.
- `declared` — explicitly asserted in a reviewed Webway declaration.
- `observed` — captured by a runtime trace tied to artifact fingerprints.
- `inferred` — convention-based, with a named rule.
- `unknown` — a boundary is known but its target or behavior is unresolved.

Every fact records its extractor, source file/pointer, source fingerprint, and explanation. Unknown targets are
gaps; they are never fabricated as graph nodes.

## Coverage

Each trigger kind and the effect/flow catalogs use one of:

- `scanned` — the adapter claims the full declared scope was scanned;
- `partial` — a named source or convention was scanned, but the category is not complete;
- `unavailable` — no supporting adapter ran. It carries a reason and no count.

Counts describe emitted facts only. `unavailable` never means zero. A declaration withheld for an
unknown or malformed kind is recorded as a gap and is not attributed to any per-kind `omitted`
count; the gaps array is the complete account of withheld declarations. The v1 package adapter reports
`cli_command` as `partial`, because `package.json#bin` does not cover framework-registered subcommands.
The Next.js adapter also reports partial coverage: file conventions are scanned, while rewrites, middleware,
proxies, and runtime registration remain outside its evidence boundary. Reviewed declarations are always
partial because the file proves what it lists, not that unlisted runtime behavior does not exist. When automatic
and reviewed adapters contribute to the same kind, their counts and boundary reasons are merged; one adapter
cannot overwrite another's evidence.

## Reviewed declarations

`webway.flows.json` is a hand-kept, PR-reviewable input at the analysed repository root. It is distinct from
the generated `.webway/flow.json` overlay. Its declaration schema is version 1:

```jsonc
{
  "schemaVersion": 1,
  "triggers": [{
    "id": "thumbnail-worker",
    "kind": "queue_consumer",
    "name": "Thumbnail worker",
    "target": "queue:thumbnail-jobs",
    "entryNodeId": "src/workers/thumbnail.ts#consume"
  }],
  "effects": [{
    "id": "thumbnail-write",
    "kind": "external_write",
    "name": "Thumbnail stored",
    "target": "bucket:thumbnails",
    "nodeId": "src/storage/thumbnails.ts#put"
  }],
  "flows": [{
    "id": "thumbnail-delivery",
    "name": "Queued thumbnail delivery",
    "triggerId": "thumbnail-worker",
    "terminalEffectIds": ["thumbnail-write"],
    "steps": [
      { "nodeId": "src/workers/thumbnail.ts#consume", "role": "consume job" },
      { "nodeId": "src/storage/thumbnails.ts#put", "role": "store thumbnail" }
    ]
  }]
}
```

Local declaration IDs are namespaced in the generated atlas. Every node ID must be an exact, non-test
`webway.json` node ID; there is no fuzzy resolution. A trigger or effect with an unresolved node remains a
declared semantic boundary plus an `unresolved_structural_target` gap. A flow is stricter: it is withheld unless
its trigger and every terminal effect resolve, every authored step resolves, its first step is the trigger node,
every terminal effect node appears in the step list, and its last step is a terminal effect. See
[`webway.flows.example.json`](webway.flows.example.json) for a complete file.

## Triggers, facts, and gaps

A trigger names a typed application entry, its declared target, optional structural `entryNodeId`, and the fact
and gap IDs supporting it. Trigger kinds are `app_boot`, `http_route`, `ui_route`, `cli_command`, `schedule`,
`queue_consumer`, `event_handler`, `webhook`, and `ci_job`.

A fact connects a trigger/effect to an artifact or graph node and carries evidence. A gap names a malformed,
outside-project, unresolved, dynamic, or unsupported boundary. A declared target absent from `webway.json`
keeps its original evidence class plus an `unresolved_structural_target` gap: package syntax remains `exact`,
reviewed sidecar evidence remains `declared`, and the code binding remains unknown.

## Complete flows

A complete flow requires one trigger, at least one terminal effect, and evidence-backed ordered steps referencing
existing graph nodes and facts. Each trigger/effect has nonempty supporting facts; flow-owned stage facts live in
`factIds`, and every step is scoped to its trigger, terminal effects, or flow-owned facts and must match the fact's
resolved `objectNodeId`. An effect `nodeId` must match its own non-unknown fact. The first step must match the
trigger `entryNodeId`; all terminal effect nodes must be represented; the final step must terminate at one of
them. Extractor provenance must name an adapter declared at the top level. `gapIds` names every
unresolved boundary; unknown evidence cannot masquerade as
a completed step. Coverage counts are derived from the exact/declared/observed versus inferred steps and the
referenced gaps rather than trusted independently. No dependency-only path
qualifies: ordered declaration steps are copied as written, never completed by walking imports or calls.

## Surfaces

- `webway entries [--kind <kind>] [--json]` returns entry facts and all extraction coverage.
- `webway flows [--json]` returns complete flows, gaps, and coverage.
- `webway context ...` includes only complete flows whose authored steps intersect the bounded task scope;
  boundary-only matches are counted as depth omissions rather than emitted.
- The MCP face exposes these read-only calls, including `context`, using the standard
  `{ v, freshness, answer }` envelope.
- The offline viewer embeds the overlay as a snapshot and labels unavailable knowledge explicitly.

`src/flow.ts` is the executable reference: builder, canonicalizer, runtime validator, atomic writer, and
freshness-checking loader share this contract.
