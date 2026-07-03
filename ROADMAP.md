# Roadmap

webway's job is the change loop: you change X, it tells you what breaks, which tests to run, and whether each answer is exact or inferred — and it refuses to answer from a graph built by different rules. Everything below serves that loop.

The order is intent, not a schedule; nothing here is a dated promise. Items move up when someone needs them for real work, and anything that would compromise the exact-vs-inferred labeling doesn't ship at all.

## Now — shipped

- **The change-loop verbs.**
  - `blast` — who breaks if you change this, ranked, exact vs inferred.
  - `tests` — which test files exercise it, transitively.
  - `impact` — union blast of your diff plus the tests to run.
  - `init` — wire the graph into AGENTS.md / CLAUDE.md so agents actually reach for it.
- **Symbol-level `uses` edges.** Named imports and named re-exports resolve to the declaring symbol (through barrel aliases), so `blast` answers at symbol granularity with exact edges — and `dead` lists exports nothing references, caveated because dynamic access exists.
- **`--why` receipts.** `blast`/`deps <seed> --why <dep>` prints the evidence chain behind an answer — per-hop kind and confidence, chain confidence, cycle marker — so a surprising row is auditable, not just asserted.
- **Per-project state.** Everything generated lives in `<your-repo>/.webway/`, gitignored; the hand-kept sidecars (annotations, wires) stay at your repo root, committable and PR-reviewable.
- **The freshness gate, culprit named.** Every query re-checks that the graph was built by the same rules; a mismatch refuses (exit 3) and names what changed. Source drift since the build shows as a LAGS banner naming the files.
- **Incremental builds.** A rebuild re-derives only changed files plus the dependents their export-surface change can reach, driven by a per-file facts cache keyed on content shas; adds/deletes, global-script changes, and any rules change fall back to the full build; warm and cold builds are equivalence-tested byte-identical; `reconcile` stays the drift-free floor.
- **The three-lens offline viewer.** One self-contained HTML file, no server, no network:
  - the treemap — every file a box, blast-sized, tested vs untested;
  - focus — one node's dependencies on one side, dependents on the other, tests tallied;
  - Wiring — every exact import as a hierarchically-bundled strand, cycles in amber.
- **A daemon with three faces.** One resident process exposed as a fast CLI socket (same verbs, no per-call boot), an MCP server (the read verbs as agent tools), and the keep-warm watcher folded in — every face fails open to direct execution, so the plain CLI stays the always-correct floor.
- **A GitHub Action + ratchet.** Every PR gets one comment — impact, tests to run, exact/inferred totals — plus a test-debt ratchet that exits 4 when untested exports or cycles grow; the comment is idempotent via a marker (updated in place, never duplicated).
- **A live-demo pipeline.** A script clones a real repo, builds the graph, and stages the full viewer for GitHub Pages; the gh-pages branch is pushed manually (the script prints the exact commands, never runs them).
- **A docker compose recipe.** One service beside your app runs `webway daemon run` in the foreground; the recipe lives in the README, with the honest caveat that a unix socket does not cross the Docker-Desktop VM boundary.

## Next — accuracy

The graph gets sharper before it gets bigger.

- **Diff-aware impact.** Classify each changed file: interface change (the export surface moved → reference sites, exact) vs behavior change (body only → call-reachable, inferred). Same diff, much tighter answer. Deferred — groundwork shipped in schema 7 (`GNode.endLine`) + `--since` ref validation; remaining: old export-surface comparison + a no-regex hunk parser.

## Then — measured

The resident faces shipped; what stays open is proving the value, not asserting it — the README carries no efficacy claim until this runs.

- **An eval.** Measure an agent with webway against the same agent without it, on seeded refactor tasks:
  - corpus — seeded breaking changes (export rename, signature change, export deletion) in pinned OSS repos;
  - metric — broken callers remaining when the agent declares done, with vs without webway tools;
  - arbitration — tsc plus the target repo's own test suite.

## Later — universal

The TypeScript extractor is the first of many, not the point. The engine, CLI, and viewer already work from the graph file alone.

- **The schema as a protocol.** Document `webway.json` as a contract and ship a conformance kit (fixture repo + assertions), so any extractor that produces a valid graph gets the engine, the CLI, and the viewer for free.
- **More languages.** SCIP-based extractors first (semantic accuracy by riding maintained indexers), a tree-sitter tier next (syntactic: imports exact, calls inferred). The exact-vs-inferred labels are what make a cheaper tier acceptable — the honesty model is the multi-language adapter.
- **Monorepos and project references.** Cross-package edges are currently dropped silently; that is an honesty gap to close, not a feature to bolt on.

## Non-goals

Ruled out on purpose, so the tool stays what it is:

- **Runtime tracing.** webway stays static, zero-config, and honest about what static analysis cannot see; instrumenting your running app is a different tool.
- **Code search / embeddings.** Finding where a concept lives is a separate, well-served layer; webway owns what happens after you have found it.
- **A graph database you query.** The point is pre-composed, token-cheap change-loop answers — not a query language and a schema to learn.

---

Issues and PRs are welcome. If you want webway for a language it does not speak yet, the schema-as-protocol path above is the intended route: produce a conforming `webway.json`, inherit the whole toolchain. Open an issue and we will shape the conformance kit around real extractors.
