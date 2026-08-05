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
- **One bounded agent context packet.** `context` compiles exact node ids or a working/staged/since diff into one canonical UTF-8-byte-budgeted answer: independent structural/Flow freshness, evidence-folded blast and dependency rows, every in-depth affected test as non-droppable data in a successful packet, and counted omissions. It never fuzzy-resolves task intent, turns unavailable knowledge into zero, or trims tests to satisfy a budget; an undersized request gets a compact counts-only refusal.
- **Per-project state.** Everything generated lives in `<your-repo>/.webway/`, gitignored; the hand-kept sidecars (annotations, wires, reviewed flow declarations) stay at your repo root, committable and PR-reviewable.
- **The freshness gate, culprit named.** Every query re-checks that the graph was built by the same rules; a mismatch refuses (exit 3) and names what changed. Source drift since the build shows as a LAGS banner naming the files.
- **Incremental builds.** A rebuild re-derives only changed files plus the dependents their export-surface change can reach, driven by a per-file facts cache keyed on content shas; adds/deletes, global-script changes, and any rules change fall back to the full build; warm and cold builds are equivalence-tested byte-identical; `reconcile` stays the drift-free floor.
- **The human-scale offline viewer.** One self-contained HTML file, no server, no network: Project briefs known entries, structural areas, and analysis boundaries; Entry points exposes semantic evidence and gaps; Change risk ranks application and tooling concerns separately; Dependencies shows one selected area's imports; Focus is the universal selected-node state. The dense heatmap and all-file wiring views are optional expert drill-downs.
- **Flow Atlas v1.** A fingerprint-bound `flow.json` overlay keeps semantic application facts separate from dependency facts. Automatic adapters emit exact `package.json#bin` CLI entries and inferred Next.js boot/HTTP/UI entries. A reviewed `webway.flows.json` sidecar can declare schedules, queue/event boundaries, effects, and ordered paths without relabeling imports as execution; invalid endpoints are withheld. Unlisted behavior remains partial or unavailable. `entries`/`flows` ship on CLI, daemon, MCP, and the viewer renders complete paths as linear stories; [FLOW-SPEC.md](FLOW-SPEC.md) is the contract.
- **A daemon with three faces.** One resident process exposed as a fast CLI socket (same verbs, no per-call boot), an MCP server (the read verbs as agent tools), and the keep-warm watcher folded in — every face fails open to direct execution, so the plain CLI stays the always-correct floor.
- **A GitHub Action + ratchet.** Every PR gets one comment — impact, tests to run, exact/inferred totals — plus a test-debt ratchet that exits 4 when untested exports or cycles grow; the comment is idempotent via a marker (updated in place, never duplicated).
- **A live-demo pipeline.** A script clones a real repo, builds the graph, and stages the full viewer for GitHub Pages; the gh-pages branch is pushed manually (the script prints the exact commands, never runs them).
- **A docker compose recipe.** One service beside your app runs `webway daemon run` in the foreground; the recipe lives in the README, with the honest caveat that a unix socket does not cross the Docker-Desktop VM boundary.

## Next — accuracy

The graph gets sharper before it gets bigger.

- **Diff-aware impact.** Classify each changed file: interface change (the export surface moved → reference sites, exact) vs behavior change (body only → call-reachable, inferred). Same diff, much tighter answer. Deferred — groundwork shipped in schema 7 (`GNode.endLine`) + `--since` ref validation; remaining: old export-surface comparison + a no-regex hunk parser.

## Then — measured

The resident faces shipped; what stays open is proving the value, not asserting it — the README carries no efficacy claim until this runs.

- **A private weakness diagnostic is shipped.** `benchmark/` runs on a normal Claude Code subscription: it drives `claude -p` in a clean copy of a task repo with webway wired in vs not, grades with a deterministic evaluator, and keeps the transcript for the failure autopsy. No API key, no container, no receipts, no publication ceremony. It is for finding where webway is weak or misleading, for our own eyes; results are indicative, not a controlled or published comparison. What stays open: authoring more stress tasks (especially webway's weak terrain), and pinning the two public-repo tasks.

- **An eval.** Measure an agent with webway against the same agent without it, on seeded refactor tasks:
  - corpus — seeded breaking changes (export rename, signature change, export deletion) in pinned OSS repos;
  - metric — broken callers remaining when the agent declares done, with vs without webway tools;
  - arbitration — tsc plus the target repo's own test suite.

## Later — universal

The TypeScript extractor is the first of many, not the point. The engine, CLI, and viewer already work from the graph file alone.

- **The schema as a protocol — shipped.** `SPEC.md` documents `webway.json` as a versioned contract; `webway validate <graph.json>` is its conformance checker; the readers accept a graph-only root (no tsconfig required), derive adjacency when a producer omits it, and run the freshness gate in extractor-owned mode (byte-based LAGS stays live for any language; continuity belongs to the producer, and the banner says whose). Produce a conforming graph, inherit the toolchain.
- **More languages — Python and Go ship today.** `webway build-python` and `webway build-go` are the Tier-0 reference extractors: file granularity, no dependencies, path-resolved imports = exact (Go edges land on the imported package dir's files — the true compile surface), pytest / `_test.go` conventions, and a `meta.note` that states each one's limits. PHP (composer PSR-4) is next in line; SCIP-based extractors add symbol-level depth after (semantic accuracy by riding maintained indexers). The exact-vs-inferred labels are what make a cheaper tier acceptable — the honesty model is the multi-language adapter. The route for any new language is concrete: emit the SPEC.md shape, pass `validate` with zero errors, declare `meta.extractor` (name, version, `sourceExts`, `rulesFiles`).
- **Monorepos and project references.** Cross-package edges are currently dropped silently; that is an honesty gap to close, not a feature to bolt on.

## Non-goals

Ruled out on purpose, so the tool stays what it is:

- **Runtime tracing.** webway stays static, zero-config, and honest about what static analysis cannot see; instrumenting your running app is a different tool.
- **Code search / embeddings.** Finding where a concept lives is a separate, well-served layer; webway owns what happens after you have found it.
- **A graph database you query.** The point is pre-composed, token-cheap change-loop answers — not a query language and a schema to learn.

---

Issues and PRs are welcome. If you want webway for a language it does not speak yet, the schema-as-protocol path above is the intended route: produce a conforming `webway.json`, inherit the whole toolchain. Open an issue and we will shape the conformance kit around real extractors.
