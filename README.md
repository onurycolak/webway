# webway

**Honest blast-radius for a TypeScript codebase.** It answers one question cheaply and honestly: **if I change X, what else is affected, and is it tested?** — token-cheap ranked answers for an AI agent, plus a self-contained offline treemap for humans.

> The name is from the Aeldari Webway (Warhammer 40k): a vast hidden network of paths linking everything — like your codebase's dependency graph, and this is your map through it.

This file is a **standalone handoff** - it assumes no prior context. A fresh session should be able to read only this and continue. The tool is repo-agnostic: point it at any project with a `tsconfig.json`. (The example paths below are illustrative — swap in your own.)

---

## 1. The idea: one model, two consumers

webway builds **one** graph from the TypeScript compiler and serves it to two very different consumers:

- **An AI / CLI** doing lookups - wants a short, exact, token-cheap answer ("blast radius of X"), never a picture. Served by `query.ts` over `webway.json`.
- **A human** wanting to understand structure and see impact - served by a self-contained interactive page, `webway.html`.

The graph is a **projection of the code**: regenerated, never hand-edited. A thin annotations layer is the only hand-kept part.

---

## 2. Install & where it points

webway is its own package (MIT). It analyses **your repo's own TypeScript** (the version is folded into the freshness key), so `typescript` is a peer dependency; `tsx` is bundled to run the scripts.

```
npm install        # in the webway repo: pulls tsx + dev typescript
```

**Which project does it analyse?** `resolveRoot()` picks, in order: an explicit path argument → `$WEBWAY_ROOT` → the nearest `tsconfig.json` walking up from the current directory. So running `webway build` from inside your project just works — no hardcoded paths. A read (`blast`/`deps`/…) instead uses the root the graph was *actually* built against (`meta.root`), so it can never gate the wrong tree.

---

## 3. Quickstart

```
# build / refresh the graph (~9-12s) -> webway.json + webway.html
webway build                       # run from inside your project (finds tsconfig.json)

# AI lookups (all print a freshness banner to stderr first) — paths are illustrative
webway blast src/db/client.ts
webway deps fetchUser
webway neighbours saveOrder
webway path src/api/checkout.ts src/db/client.ts
webway untested src/services
webway cycles
webway reconcile                   # = full rebuild

# human view
webway open                        # opens webway.html in your browser
```

Without installing the `webway` bin, every command also works as `npx tsx <webway>/<script>.ts …` (e.g. `npx tsx ../webway/build.ts`), or via the npm scripts (`npm run build`, `npm test`). Paths are resolved by the scripts, so cwd only matters for the tsconfig walk-up.

---

## 4. Files

| File | Role |
|---|---|
| `build.ts` | The extractor. Full TS-compiler pass over your project root -> writes `webway.json` + `webway.html`. Also stamps `meta.{manifest, continuityKey, schemaVersion, builtAt}`. Atomic writes (temp + rename). |
| `graph-core.mjs` | The shared brain (pure traversal + ranking): `indexGraph`, `blast`, `deps`, `ego`, `evidencePath`, `importance`, `resolve`, `untested`. Imported by `query.ts` AND inlined into the viewer, so the AI and the picture never disagree. Plain JS (no build step, browser-safe). |
| `query.ts` | The CLI / AI face. Runs the freshness gate, then answers. |
| `schema.ts` | The graph data contract: `GNode`/`GEdge`/`Graph` types + `SCHEMA_VERSION`, co-located so the shape and its version can't drift. One owner for what every consumer relies on. |
| `manifest.ts` | Change detection: `buildManifest` (per-file mtime/size/git-blob-sha), `diffManifest` (changed/added/deleted), `listSources`, and `isIgnoredSource` - the single source-boundary predicate `build.ts` + the watcher share. |
| `continuity.ts` | `computeContinuityKey` (re-exports `SCHEMA_VERSION` from `schema.ts`) - "is this graph even built by the current rules?". |
| `freshness.ts` | `checkFreshness` + `freshnessBanner` - the gate logic. |
| `watch.ts` | Optional keep-warm watcher: debounced, single-flight, gated background rebuild on source edits (see Freshness). Not auto-run. |
| `install-hooks.ts` | Optional: writes host-side git hooks (see Freshness). Not auto-run. |
| `viewer-template.html` | The viewer source. `build.ts` inlines cytoscape + `graph-core.mjs` + the data into `webway.html`. |
| `vendor/cytoscape.min.js` | Vendored graph lib (the only inlined lib; viewer is fully offline). |
| `test/fixture/` + `test/run.ts` | A frozen tiny fixture repo + a `node:assert` runner that builds it and asserts exact/inferred edges, the tested tiers, cycles, the untested split, code fan-in, and the freshness gate. Run: `webway test` (or `npm test`). |
| `webway.json` | Generated graph (gitignored). |
| `webway.html` | Generated self-contained viewer (gitignored). |
| `webway.annotations.example.json` | Example of the hand-kept notes layer. |

---

## 5. Data model (`webway.json`)

```
{
  meta: {
    fileCount, symbolCount, nodeCount, edgeCount, edgeKinds,
    untestedExportedFunctions, builtAt, schemaVersion, tsVersion,
    continuityKey,                 // freshness: rules fingerprint
    manifest: { [relPath]: { mtime, size, sha } },   // freshness: content receipt
    ...
  },
  nodes: [ { id, kind, name, file, dir, module, line, exported, tested, testedHow, annotations? } ],
  edges: [ { from, to, kind, confidence } ],
  adjacency: { [id]: { dependsOn: [...], dependedOnBy: [...] } }   // precomputed both directions
}
```

- **Node id:** `path/to/file.ts` (a file) or `path/to/file.ts#symbolName` (a function/class/const).
- **Edge kinds + confidence:** `imports` (file->file) and file-level `tests` are **exact**. `calls` (function->function), symbol-precise `tests`, and `wires` are **inferred** (the TS checker / runtime dispatch; never complete - Rice's theorem). Every answer carries this so an inferred link reads as "possible," never a false "safe."
- **importance** = **code fan-in** — `dependedOnBy` with test edges excluded, derived live in `graph-core` (the single seam). `testFanIn` is surfaced beside it (`+N tests`) so coverage stays visible but never inflates the rank. Folding tests in conflated two questions; PageRank and other centralities were computed on the real graph and rejected (each adds opacity for a signal fan-in already gives).

Current scale: ~3,345 nodes, ~8,300 edges (imports ~2,000 / calls ~3,190 / tests ~3,110), 43 exported functions with no symbol test (17 with no test at all + 26 file-incidental).

---

## 6. CLI reference (`query.ts`)

`webway <cmd> <arg> [--depth N] [--cap N] [--json]`

| Command | Answers |
|---|---|
| `blast <id\|substr>` | Who breaks if you change this (transitive dependents, ranked, hop-bounded, exact vs inferred split) |
| `deps <id\|substr>` | What this transitively needs |
| `neighbours <id\|substr>` | Direct dependents + dependencies (1 hop, ranked) |
| `path <fromId> <toId>` | A concrete dependency chain (the evidence a link is real) |
| `node <id\|substr>` | Facts: file, line, tested, importance, degree |
| `find <substr>` | List matching node ids |
| `untested [module]` | Exported functions with no test |
| `stats` | Graph summary (meta) |
| `reconcile` | Full rebuild |

Defaults: depth 3, cap 15. A substring resolves if unique, else prints a short pick-list. Output is terse keyed lines (token-cheap); `--json` for compact machine output. The freshness banner goes to **stderr** so it never pollutes `--json` stdout.

---

## 7. The viewer (`webway.html`)

Open in a browser - one self-contained file, lib + data inlined, no server, no network.

- **Map (landing):** a recursive treemap (canvas). Every file is a box, nested by folder, **sized by blast-rank** (sqrt-compressed so the long tail stays legible), colored **teal = tested / amber = untested** (a CVD-safe blue-orange pair; untested also carries a corner wedge so the signal survives grayscale / colour-blindness). No edges, so it can't hairball. Click a folder to drill; click a file for its Focus.
- **Focus:** click a file/function -> a small ego diagram: what it depends on (left) -> the node (centre) -> what *code* breaks if you change it (right; tests are tallied separately, not drawn). High-degree hubs show the top ~14 per side + a "+N more" marker. Inferred call-links dashed.
- **Search** jumps to a node's Focus; **`#focus=<id>`** deep-links (shareable, survives reload + Back); **Esc** steps back.

---

## 8. Freshness / change-tracking (how it stays current)

The graph is a **snapshot**. The system guarantees the AI is **never silently served a stale answer**, without rebuilding on every edit.

**On every query, before answering, the gate (`freshness.checkFreshness`) does two checks:**
1. **Continuity:** recompute `continuityKey` (a hash of the extractor source + `tsconfig.json` + `package.json` + TS version + schema). If it differs from the one in the graph, the graph was built by **different rules** -> `query.ts` **refuses** (exit 3) and tells you to rebuild. Fail-closed.
2. **Content drift:** `diffManifest` stats every file in the manifest (cheap), re-hashes only the ones whose mtime/size moved (the sha is the arbiter), and reports changed / added / deleted.

Then it prints a one-line banner to stderr (`# webway fresh` or `LAGS (N changed): all their edges may be stale until reconcile`) and answers. The check is a stat-sweep (~tens of ms), never a rebuild - so **reads never block**.

**Why it doesn't auto-rewrite on every change (important):** blast radius depends on the **call edges**, and refreshing those is the ~3s TS-checker pass (a full rebuild is ~9s - measured). Auto-rewriting on every save would be ~9s per edit - the exact per-change blowup we want to avoid. A cheap sub-ms patch would only refresh *imports*, leaving blast misleadingly half-fresh. So the design keeps an accurate snapshot + an honest gate + deliberate rebuilds, instead of churning.

**Refresh triggers:**
- `reconcile` (= full rebuild) on demand, or at task boundaries.
- **The watcher** (optional): `webway watch` keeps the graph warm while you edit. It watches your project's source via `fs.watch` (recursive, zero new deps), **debounces** (rebuilds ~600ms after edits *settle*, with an ~8s max-wait ceiling so a sustained burst still flushes), coalesces the 4-12 events one atomic save emits, and runs the existing `diffManifest` before each rebuild so a no-op / generated-file save rebuilds **nothing**. **Single-flight**: at most one build at a time plus one trailing rebuild - never a build storm. AI-session-safe by construction: background, atomic write (a reader never sees a partial graph), debounced, touches only `webway.json` / `.html`. **Optional + non-load-bearing** - the freshness gate is still the correctness floor without it; the watcher just removes the LAGS window during active editing.
- **Git hooks** (optional): `install-hooks.ts` writes scripts into your project's `.git/hooks/` (`post-checkout`, `post-merge`, `post-rewrite`, `post-commit`) that fire a **detached background** reconcile after branch-switch / pull / rebase. Git hooks are git's built-in `.git/hooks/` mechanism - local to the clone, never committed, never shipped. The installer won't clobber a non-webway hook. **Not auto-installed** - run it yourself if you want them.
- **Use the watcher OR the git hooks, not both** - both fire full rebuilds, so a `git checkout` with both installed would trigger two ~12s builds (the atomic writes keep them safe, just wasteful).

**Usage discipline (matters for AI sessions):** blast is a *planning* tool. Check it up front to scope a change; don't re-check after every edit (your own in-progress edits don't change what the existing callers are). Reconcile at task boundaries, not per-keystroke. This keeps multi-file work from compounding.

---

## 9. Design decisions + rationale

The viewer and freshness designs each came from cited research (kept as internal design notes). Key conclusions:

- **Never render the whole graph.** A ~3,300-node node-link view is a hairball regardless of layout (Cytoscape maintainers, verified). The fix is *reduction/representation*, not layout: a treemap (no edges) for orientation + a focused ego-graph for impact.
- **The AI must not get a picture** - it gets a pre-assembled, ranked, hop-bounded, confidence-tagged answer. The old unbounded blast dumped ~7,600 tokens for one hub file; bounded+ranked is ~400. Transitive closure is mostly non-actionable (Semgrep: ~2% reachable), so we bound + rank by hops.
- **Call graphs are inferred and incomplete** (Rice's theorem) - so flag exact vs inferred everywhere; bias to recall, rank precision at query time.
- **You can't cheaply keep blast live** - the call tier is the ~3s checker; that drove the snapshot+gate design in section 8.
- **Decided against:** a sub-millisecond incremental graph patch. It only freshens imports (not blast), carries real drift risk, and the full reconcile is the single drift-free writer. Not worth it.

---

## 10. Current state

**Built + verified:**
- AI face (`graph-core` + `query.ts`): bounded/ranked/honest lookups. CLI validated; a fixture regression suite (`webway test`) pins the extraction + gate invariants.
- Human face (`webway.html`): recursive treemap Map + Focus ego-graph, CVD-safe encoding, deep-linking. Verified by rendering in headless Chrome (hit-testing, deep-link round-trip, ego truncation, Esc all checked).
- Change-tracking (section 8): manifest + continuity + gate + fail-closed + reconcile + atomic writes + optional watcher + optional hook installer. Verified by adversarial review; corrupt/incompatible graphs fail closed.

---

## 11. Caveats / honesty

- `calls` and symbol-precise `tests` edges are **inferred** - strong hints, not gospel (Rice's theorem). Always surfaced as such, never as a certain "safe".
- The freshness fast-path trusts mtime+size and re-hashes movers; a content change that preserves *both* mtime and size (rare: `cp -p`, `tar` restore, coarse-mtime FS) can slip the gate. Accepted risk; a `reconcile` always heals it.
- "tested" means a test imports the file (file-level) or exercises the named symbol (symbol-level) — **not** runtime coverage.
- The viewer ships the full graph inlined (one self-contained file); on a very large codebase that HTML can get big. It stays gitignored — regenerate, don't commit it.
