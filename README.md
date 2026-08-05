# webway

**Honest blast-radius for TypeScript: if I change X, what breaks — and which tests cover it?**

webway builds one graph from the TypeScript compiler and answers change questions from it, with three properties most dependency tools skip. Every answer is labeled **exact vs inferred** — a guess can never masquerade as a fact. **Tests are fused into impact** — it names the test files to run, not a coverage count. And a **fail-closed freshness gate** refuses to answer from a graph built by different rules, with a sub-second staleness check on every query.

It is built for AI coding agents the way LSP was built for editors: token-cheap ranked answers, a machine envelope (`--json`), and context-file integration via `webway init`. Humans get a readable offline project brief over the same evidence.

The viewer is one self-contained HTML file — library and data inlined, no server, no network. **Project** opens with known entry boundaries, bounded structural areas, and three concrete change concerns. **Entry points** shows semantic evidence only. **Change risk** ranks readable causes, and **Dependencies** shows one selected area's incoming/outgoing imports. The dense file heatmap and all-edge ring remain available only as labeled expert drill-downs. Selecting a file enters Focus and returns to its originating section.

## Quickstart (60 seconds)

An npm-registry release is imminent and shortens all of this to `npx webway …`. Until then (Node 18+):

```sh
git clone https://github.com/onurycolak/webway.git
cd webway && npm install && npm run bundle && npm link
```

Then, from inside any TypeScript project:

```sh
webway build                     # -> .webway/webway.json + flow.json + webway.html
webway blast src/db/client.ts    # who breaks if you change this — ranked, exact vs inferred
webway impact                    # union blast of everything you changed + the tests to run
webway open                      # the project viewer (offline, self-contained)
webway init                      # wire it into AGENTS.md / CLAUDE.md so your agent uses it
```

Rather not `npm link`? `node <clone>/bin/webway.mjs <verb>` is the same thing.

## Verbs

`webway build [root] [--cold]` builds the graph (root defaults to the nearest `tsconfig.json`; `--cold` forces a full rebuild). `webway build-python [root]` and `webway build-go [root]` build Tier-0 graphs for Python and Go trees (file granularity, path-resolved imports = exact; pytest / `_test.go` conventions; roots default to the nearest `pyproject.toml`/`go.mod`). Reads run the freshness gate before answering.

| verb | answers |
|---|---|
| `blast <id\|substr>` | who breaks if you change this: transitive dependents, ranked, hop-bounded, exact vs inferred split (`--why <dep>` prints the evidence chain) |
| `deps <id\|substr>` | what this transitively needs |
| `tests <id\|substr>` | which test files exercise this, transitively — run these before/after changing it |
| `impact [--staged\|--since <ref>]` | union blast of the diff (default: everything changed since the graph was built) + the tests to run |
| `rank [--staged\|--since <ref>]` | changed files ranked by blast importance and tested status — the review-partition primitive |
| `neighbours <id\|substr>` | direct dependents + dependencies (1 hop, ranked) |
| `path <from> <to>` | a concrete dependency chain — the evidence a link is real |
| `node <id\|substr>` | facts: file, line, tested, importance, degree |
| `find <substr>` | list matching node ids |
| `untested [module]` | exported functions with no symbol test, split none vs file-incidental |
| `dead [module]` | exported symbols with zero known references — deletion candidates, heavily caveated |
| `cycles` | dependency cycles (non-trivial SCCs; blast/deps among members is mutual) |
| `stats` | graph summary |
| `entries [--kind <kind>]` | evidence-backed application entrypoints plus explicit adapter coverage; unavailable never means zero |
| `flows` | known trigger-to-effect flows, effects, evidence, and gaps; imports are never relabeled as execution |
| `context --budget-bytes N [--id <exact-id> ...\|--staged\|--since <ref>]` | one canonical agent packet: task scope, bounded blast/deps, evidence paths, every in-depth affected test, relevant entrypoints and complete flow stories, independent freshness, and explicit omissions; default scope is graph drift |
| `validate <graph.json>` | conformance-check any graph against the [SPEC.md](SPEC.md) contract — foreign extractors start here (ERROR = unusable, exit 1; warn = a feature degrades, exit 0) |
| `diff <old-graph.json>` | deltas vs a saved graph; `--ratchet` exits 4 when untested exports or cycles increase |
| `review --base <old-graph.json> --since <ref> [--preset next] [--out <dir>]` | writes the full review evidence bundle (rank + per-file blast/tests + diff vs the base) to `.webway/evidence/` — exit-0 evidence builder, the gate stays `diff --ratchet` |
| `init` | build if needed + wire this repo: agent fragment into AGENTS.md/CLAUDE.md, `.webway/` into .gitignore |
| `open` | open the project viewer from this project's `.webway/` |
| `reconcile` | full rebuild — the drift-free floor (ordinary `build` is incremental) |
| `watch` | foreground daemon: keeps the graph warm AND answers socket queries (`webway daemon start` for background) |
| `daemon start\|stop\|status\|run` | resident graph server — answers query verbs with no per-call boot; optional, the CLI falls back to direct execution |
| `mcp` | Model Context Protocol server on stdio — the query verbs as agent tools |
| `install-hooks [root]` | git hooks that rebuild after branch switch / pull / rebase — use watch OR hooks, not both |

Query flags: `--depth N` (default 3), `--cap N` (default 15), `--json`; `blast`/`deps` also take `--why <id>` (the evidence chain for one dependent). Ids are `path/file.ts` (a file) or `path/file.ts#symbol` (a function/class/const); a substring resolves if unique, otherwise you get a pick-list.

## For AI agents

**What `init` injects.** `webway init` builds the graph if absent, then maintains a marker-fenced block in `AGENTS.md` (or `CLAUDE.md`, if that is what the repo has) teaching the loop: blast at plan time, impact + its tests before commit, `webway build` to refresh (incremental; `reconcile` forces the full drift-free rebuild), the exit-code semantics. Re-running replaces the block in place; it also adds `.webway/` to `.gitignore`.

**The envelope.** `--json` on any query verb prints a single JSON line; the human freshness banner goes to stderr, never stdout:

```json
{ "v": 1,
  "freshness": { "fresh": false, "mustRebuild": false, "builtAt": "2026-07-02T09:00:00.000Z",
                 "changed": 2, "added": 0, "deleted": 0,
                 "changedFiles": ["src/db/client.ts", "src/api/checkout.ts"], "reason": null },
  "answer": { "…": "the verb's payload" } }
```

`changed/added/deleted` are counts; `changedFiles` carries at most 10 names; `reason` is set on a continuity break.

**One-call task context.** `webway context --id src/service.ts --budget-bytes 12000 --depth 3` compiles one canonical JSON packet without natural-language or fuzzy target guessing. Repeat `--id` for an explicit multi-node task, or replace the ids with `--staged` / `--since <ref>`; with no scope flag it uses files that drifted since the graph build. Node ids are exact for this verb—unknown ids remain in `scope.unknown` instead of resolving by substring.

`--budget-bytes` is a hard cap on a successful JSON payload, measured as UTF-8 rather than pretending a provider-neutral tokenizer exists. Scope, graph/Flow honesty metadata, and every affected test reachable within `--depth` are mandatory; only ranked dependents, dependencies, matched entry facts, and relevant complete flow stories are trimmed. A story is relevant only when an authored step intersects the seed/dependent/dependency scope; it carries the ordered flow, trigger, terminal effects, supporting evidence, and the matched step's scope relation. If the mandatory packet cannot fit, `answer.status` is `budget_too_small` and `minimumRequiredBytes` names the floor; that refusal is deliberately compact, returns counts rather than test/scope detail, and labels each withheld section `budget_too_small`. Every trim has `{ included, omitted, total, reason }`. Depth omissions count only the unexpanded `maxDepth + 1` boundary and say `deeper: "unscanned"`; Webway never traverses an unbounded closure and calls it bounded. No test edges yields `tests.status: "unknown"`, not a fabricated empty result. Structural freshness is the ordinary outer envelope. Flow Atlas status remains independent: a stale, invalid, or absent overlay contributes its status/reason but no semantic facts.

**Exit codes.** `0` answered; `1` usage or environment error (no tsconfig.json, no graph yet, git unavailable); `2` the id didn't resolve to exactly one node, or a `--why` target wasn't reached from the seed (or is part of the seed itself); `3` stale-graph refusal — the graph was built by different rules, rebuild first (`stats` and `open` are exempt, so a stale graph can still be inspected); `4` (only from `diff --ratchet`) the ratchet regressed — untested exported functions or cycle count increased vs the baseline. On exit 3 nothing is written to stdout, even with `--json`.

**diff / ratchet.** `webway diff <old-graph.json> [--ratchet] [--json]` reports what moved between a saved graph and the current one — nodes and edges by kind, plus two test-debt metrics: **untested exported functions** and **dependency cycles**, each old→new with the NEW/FIXED id lists. `--ratchet` turns those two counts into a gate — it exits 4 if either rose, else 0 (the CI ratchet). The counts are absolute, so legitimate repo growth raises them and a rename reads as one FIXED plus one NEW; judge the NEW list, not the total. Refresh the baseline after accepting growth so the next diff measures against the new floor.

**Programmatic surface.** `import { SCHEMA_VERSION } from 'webway/schema'` for the graph contract (types + version), `'webway/graph-core'` for the typed traversal engine, and `'webway/flow'` for the Flow Atlas builder/validator/types. The published package includes `SPEC.md` and [FLOW-SPEC.md](FLOW-SPEC.md).

**Discipline.** `blast` is a planning tool — run it before editing, not after every edit (your own in-progress edits don't change who the existing callers are). Before committing, run `webway impact` and the tests it names. Refresh with `webway build` at task boundaries — it is incremental (re-derives only changed files plus the dependents their export-surface change can reach); `reconcile` forces the full rebuild when you want the drift-free floor. Answers are bounded and ranked because unbounded transitive closure is unreadable: one hub file's raw closure measured ~7,600 tokens; bounded + ranked is ~400.

## Resident daemon

An optional background process that holds the graph in memory and answers the read verbs over a unix socket. `webway daemon start` spawns it, `stop` ends it, `status` reports it, and `run` is the same loop in the foreground (what `watch` now aliases). Once it is up the ordinary CLI uses it automatically — no flag, no change to any command: using a daemon is automatic, starting one is explicit, not having one is invisible.

The fail-open contract is the whole point:

> if the daemon is absent, stale, crashed, or version-skewed, the CLI answers directly — silently for absence, with at most a one-line stderr hint for anomalies; no daemon state can make the plain CLI worse.

What it buys is structural, not magic: it skips per-call node boot and graph JSON parse; the freshness gate still runs on every query — the daemon is faster, never fresher-looking than it is. A rebuild (the watcher, a git hook, or a manual `webway build`) is picked up on the next query, so a resident process can never serve what direct execution would refuse.

- `WEBWAY_DAEMON=off` forces every query to run direct; `WEBWAY_DAEMON=require` makes a served verb exit 1 rather than fall back — for a script that wants to prove the daemon is carrying the load.
- Runtime artifacts live at `<root>/.webway/daemon.{sock,pid,log}` (rendezvous state, never redirected by `WEBWAY_OUT`).
- Security: unix socket, chmod 0600, same-uid access expected.
- Unix-socket only. On Windows the daemon verbs are unsupported and the CLI simply always runs direct.
- Restart the daemon after upgrading webway — the version handshake refuses a skewed daemon and the CLI answers directly.

Keep it warm with the daemon (preferred) or `webway install-hooks`, never both — two rebuild loops on one repo just double the work.

### In a container

One compose service, the repo bind-mounted, the daemon in the foreground:

```yaml
services:
  webway:
    image: node:20        # or your project's own dev image
    working_dir: /app
    volumes:
      - .:/app
    command: webway daemon run
```

Honest caveat: a unix socket does not cross the Docker-Desktop VM boundary, so the daemon serves processes **inside** the container (your app service in the same compose project), not tools on the host.

## MCP

For agents that speak the Model Context Protocol, `webway mcp` serves the read verbs as tools over stdio. Register it once:

```sh
claude mcp add webway -- webway mcp
```

or drop a `.mcp.json` at the repo root:

```json
{ "mcpServers": { "webway": { "command": "webway", "args": ["mcp"] } } }
```

Fourteen tools — `blast`, `deps`, `tests`, `impact`, `rank`, `node`, `find`, `untested`, `dead`, `cycles`, `stats`, `entries`, `flows`, `context`. Every tool result is the same `{ v, freshness, answer }` envelope as `--json`, returned as text; a nonzero exit becomes an `isError` result carrying the CLI's stderr (the pick-lists on exit 2, the stale-graph refusal on exit 3), so recovery guidance rides every tool. `entries`, `flows`, and `context` consume the separate Flow Atlas overlay: unscanned trigger/effect kinds stay explicitly unavailable, and a flow-rules mismatch excludes only semantic facts while structural context remains usable.

## Weakness diagnostic

[`benchmark/`](benchmark/) is a dependency-free, private diagnostic harness for finding where webway is
weak, unhelpful, or misleading to a coding agent. It runs on a normal Claude Code subscription: it drives
`claude -p` in a clean copy of a task repo, once with webway wired in and once without, grades the result
with a deterministic evaluator, and keeps the transcript so you can read where the webway-assisted agent
still broke callers, missed tests, or got misled. No API key, no container, no receipts, no publication
ceremony. The generated self-test (33 runs, all terminal statuses) is execution-plumbing evidence only;
the failure autopsy is the point, not a win/loss score, and results are indicative, not a controlled or
published comparison. Details in [`benchmark/README.md`](benchmark/README.md).

The commit-pinned comparison with Graphify is in [`GRAPHIFY-GAP.md`](GRAPHIFY-GAP.md). It records observed
capability differences and claims no objective winner.

## PR comment (GitHub Action)

Add webway to a pull-request workflow and every PR gets one comment: the impact of the diff, the tests to run, the ratchet verdict, and exact/inferred edge totals.

```yaml
name: webway
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  webway:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - uses: onurycolak/webway@main
        with:
          fail-on-regression: 'false'   # opt-in teeth; 'true' fails the check on a ratchet regression
```

To compare against the base, the Action builds the base sha a second time in a temporary git worktree — 2x build cost, zero infrastructure (no cache, no artifact store). The base worktree is `npm install`ed only when the PR workspace already has `node_modules`, so both graphs see the same dependency-resolution state and the ratchet compares like with like. By default the comment is advisory; set `fail-on-regression: 'true'` to make a ratchet regression fail the check.

## How it stays honest

- **Exact vs inferred.** `imports`, `uses`, and file-level `tests` edges come from module resolution: exact. `calls`, symbol-level `tests`, and hand-declared `wires` come from type-checker symbol resolution: inferred — a static call graph is necessarily incomplete (Rice's theorem), so these read as "possible", never as a certain "safe". A `uses` edge is a named import or named re-export specifier, resolved through any barrel aliases to the declaring symbol — file → symbol; it is exact because the claim is "references by name" (static binding), not "exercises". Test files never emit `uses` edges: a test → symbol `uses` edge would share a pair with that symbol's `tests` edge, and exact-wins would silently relabel the symbol-test exact. Every answer carries the split, and a transitive row is exact only when **every** hop on its discovery path is exact — an under-approximation, since one shortest path is recorded and other paths may exist.
- **Type-only edges.** An edge carries `typeOnly` when the import or use is compile-time-only (`import type`, or specifiers used only in type position). A type-only dependent still breaks at compile time, so it stays in blast and counts toward importance — compile-time breakage is breakage. `blast` tags those rows `[type-only]` and counts them separately; a transitive row is type-only when any hop on its discovery path is.
- **Tested tiers.** `symbol` — a test references the function by name. `file` — a test imports the file but never that symbol: incidental, not real coverage. `none` — no test touches the file. `untested` reports the last two separately instead of one flattering number.
- **Code vs test fan-in.** `importance` = distinct dependent **code files** (a file that both imports and calls one symbol counts once); test dependents are excluded and surfaced separately (`+N tests`). Coverage stays visible but never inflates rank. The schema-7 rebuild changed this unit, so importance numbers from an older graph are not comparable to new ones — the freshness gate enforces the rebuild (exit 3 on an incompatible graph).
- **The freshness gate, fail-closed, culprit named.** Every query recomputes the continuity key — a hash of the extractor sources, your `tsconfig.json` + `package.json`, the TypeScript version, and the schema version. A mismatch means the graph was built by different rules: refuse (exit 3) and name the culprit (e.g. `package.json resolution fields changed (deps/exports/imports/type)`). `package.json` now folds only its resolution surface — `dependencies`/`exports`/`imports`/`type`/`overrides`/… — so a `version` or `scripts` edit no longer hard-refuses every query; `tsconfig.json` still folds whole-bytes, because it owns the analysed file set. Then it stat-sweeps every file the graph was built from, re-hashing only the ones whose mtime/size moved (the git-blob sha is the arbiter), and reports drift as a `LAGS` banner naming the files. The whole check is sub-second; reads never block on a rebuild.
- **Snapshot + gate, not rebuild-per-edit.** Blast depends on call edges, and refreshing those is the type-checker pass — a full build measured ~10s on a 3,300-node repo. Rebuilding per save would pay that per edit; patching only imports would leave blast half-fresh while looking current. So: an accurate snapshot, an honest gate, deliberate rebuilds — `reconcile`, or keep it warm with the daemon (`watch` in the foreground, or `webway daemon start` in the background) or the git hooks (one keeper only; two rebuild loops would double-build). Rebuilds are now incremental — per-file facts are cached in `.webway/webway.cache.json` keyed by the same content shas the freshness gate uses; a rebuild re-derives only changed files plus surface-affected dependents (blast radius applied to the build itself), reassembles the whole graph from facts, and is equivalence-tested byte-identical to a full build; a no-source-change rebuild creates no compiler program at all. Any add/delete, global-script change, rules change (tsconfig/package resolution/TS version/extractor), or cache anomaly falls back to the full ~10s build — fail-closed, never a wrong graph. The build summary reports `re-derived / reused / checker scope` as verifiable structure.

## Auditing an answer — `--why`

`blast <seed> --why <dependent>` (and `deps <seed> --why <dependency>`) prints the evidence chain the answer rests on, so a surprising row is auditable instead of asserted: each hop's kind and confidence, the overall chain confidence, and a `[cycle]` marker when seed and target share a dependency cycle. The chain is the path the traversal actually used to reach that row — one shortest path, not a fresh search.

```sh
$ webway blast src/core.ts --why src/app.ts
WHY  src/app.ts  breaks when  src/core.ts  changes   [chain: exact]
  src/app.ts
    --imports (exact)-->  src/consumer.ts
    --imports (exact)-->  src/core.ts
```

The chain is exact only when every hop is exact; a single inferred hop (a `calls` edge, say) makes the whole chain inferred, and `[type-only]` on a hop marks a compile-time-only link.

## Dead exports — `dead`

`webway dead [module]` lists exported symbols with **zero** known references of any kind — no `uses`, `calls`, `tests`, or `wires` edge points at them — the deletion candidates. Two exclusions keep it honest: symbols in a `package.json` entrypoint file, and symbols in a file star-re-exported (`export * from`) from an entrypoint, are externally visible, so they are listed separately rather than as candidates.

The caveats are the product, not fine print — a `dead` result is only ever "no reference the graph can see", never proof of safety:

- static view only: dynamic/string access, reflection, and consumers outside this tsconfig project are invisible (Rice)
- same-file references that are not calls, and namespace-object member references that are not calls, produce no edges
- a dead export may still leave an unused import line to remove
- verify with tsc + tests before deleting

`--json` carries the same candidates, the excluded lists, and these caveats verbatim.

## Files

| file | role |
|---|---|
| `src/build.ts` | the extractor: one TS-compiler pass over the target repo → writes `<root>/.webway/webway.json`, `flow.json`, and `webway.html` (atomic temp+rename) |
| `src/flow.ts` | Flow Atlas v1: exact package CLI entries, inferred Next.js boot/HTTP/UI entries, reviewed declarations, independent rule continuity, semantic freshness, strict validator, writer, and loader |
| `src/flow/declarations.ts` | deep adapter for `webway.flows.json`: validates reviewed triggers, effects, and ordered paths; emits `declared` evidence and withholds broken continuity |
| `src/context-packet.ts` | canonical byte-capped AI task context: exact scope, bounded graph relations, mandatory affected tests, relevant entrypoints and complete flow stories, explicit depth/budget omissions |
| `src/project-view.mjs` | pure human-scale read model: bounded path areas, aggregated import relationships, entry boundaries, and ranked test evidence |
| `src/flow-public.d.ts` | dependency-light public Flow Atlas declarations for `webway/flow` |
| `src/query.ts` | the CLI: freshness gate, then every read verb plus `open`/`reconcile` (routes `init` to its own module) |
| `src/query/verbs.ts` | the callable verbs layer every face shares: flag parsing, all verb closures, the gate, the switch → one deep module rendered to `{ stdout, stderr, exit }` |
| `src/query/session.ts` | locates + loads + reloads the graph (stat-pair cache) — the one reload rule the CLI, daemon, and MCP faces share |
| `src/query/client.ts` | the CLI's socket client: try a running daemon, fall open to direct on any absence or anomaly; validates the response shape before transporting |
| `src/graph-core.mjs` | pure shared traversal + ranking (blast/deps/ego/path/untested/resolve) — imported by the CLI and inlined into the viewer, so they can never disagree. The one `.mjs` among `.ts` is deliberate, not an inconsistency: plain JS with no build step, so the same file runs in Node and inlines into the offline viewer |
| `src/schema.ts` | the graph contract (`GNode`/`GEdge`/`Graph`) + `SCHEMA_VERSION`, co-located |
| `src/scc.ts` | Tarjan SCC over the dependency graph → the non-trivial cycles |
| `src/inline-viewer.ts` | packages the offline viewer: inlines graph-core, the project read model, structural graph, and Flow Atlas → `webway.html` |
| `src/init.ts` | the one repo-writing verb: agent fragment into AGENTS.md/CLAUDE.md + `.gitignore` wiring (builds first if no graph) |
| `src/manifest.ts` | the analysed-source boundary + per-file stamps (mtime/size/git-blob-sha) + the diff |
| `src/continuity.ts` | the "built by the same rules?" key + per-part hashes for culprit naming |
| `src/freshness.ts` | the gate: continuity check + manifest diff + the banner |
| `src/root.ts` | which project: explicit arg → `$WEBWAY_ROOT` → nearest `tsconfig.json` walking up |
| `src/runner.ts` | how entrypoints run: prebuilt `dist/*.js` under plain node when present, else the `.ts` source under tsx |
| `src/daemon.ts` | the resident graph server (`run`/`start`/`stop`/`status`): serves the verbs layer over a unix socket with no per-call boot, keep-warm watcher folded in |
| `src/mcp.ts` | the MCP face: hand-rolled ndjson JSON-RPC 2.0 over stdio — the query verbs as agent tools, in-process over the verbs layer |
| `src/install-hooks.ts` | optional git hooks (`post-checkout`/`merge`/`rewrite`/`commit`) firing a detached rebuild |
| `scripts/pr-report.mjs` | the GitHub Action engine: builds the PR + base graphs, runs `impact`/`diff --ratchet`, posts one idempotent PR comment (`--render` is the test seam) |
| `scripts/build-demo.mjs` | the gh-pages demo builder: clones a verified-public repo, builds its graph, stages the offline viewer + a landing page (fail-closed leak guard, never pushes) |
| `action.yml` | the composite GitHub Action (`uses: onurycolak/webway@main`): install, then run `pr-report.mjs` |
| `bin/webway.mjs` | the `webway` bin: dispatches verbs, prefers the `dist/` bundles |
| `dist/` | prebuilt CJS bundles (`npm run bundle`) — shipped in the package, not committed |
| `viewer/viewer-template.html` | the offline viewer (Project, Entry points, Change risk, Dependencies + expert drill-downs); `inline-viewer.ts` fills its safe data islands |
| `test/` | a frozen fixture repo + `node:assert` suite (`webway test` / `npm test`) |

In the repo you analyze: `.webway/webway.json` + `.webway/flow.json` + `.webway/webway.html` (generated, gitignored) and three optional hand-kept sidecars at the repo root — `webway.annotations.json` (notes attached to nodes; shape in [`webway.annotations.example.json`](webway.annotations.example.json)), `webway.wires.json` (runtime links the compiler cannot see), and `webway.flows.json` (reviewed semantic triggers, effects, and ordered paths; start from [`webway.flows.example.json`](webway.flows.example.json)). Sidecars are committable, PR-reviewable, and folded into freshness, so an edit requires a rebuild before the declaration can be trusted.

## Caveats

- `calls`, symbol-level `tests`, and `wires` edges are **inferred** — strong hints, not gospel (Rice's theorem). Always surfaced as such, never as a certain "safe".
- The freshness fast-path trusts mtime+size and re-hashes movers; a content change that preserves *both* (rare: `cp -p`, `tar` restore, coarse-mtime filesystems) can slip the gate. Accepted risk; a `reconcile` always heals it. The incremental planner inherits exactly this trust boundary (same manifest, same shas) — `reconcile` remains the unconditional re-read.
- "tested" means a test imports the file (file-level) or references the named symbol (symbol-level) — **not** runtime coverage.
- `.webway/webway.html` inlines the full graph; on a very large codebase it gets big. It stays gitignored — regenerate, don't commit.

## Beyond TypeScript

The TypeScript extractor is one producer of a documented, versioned graph contract — everything
else (the engine, every verb, the daemon, MCP, the viewer, the freshness gate) consumes the graph
file alone. [SPEC.md](SPEC.md) is the contract; `webway validate` is its checker; the readers
resolve a project root from the graph itself (no tsconfig needed), derive adjacency when a
producer omits it, and run the gate in extractor-owned mode — byte-based staleness detection works
for any language, and the banner names whose job the rest is. Emit a conforming `webway.json` for
your language — compiler-grade via a SCIP converter, or syntax-grade with honest `inferred` labels
— and the whole toolchain works.

Python and Go work out of the box: `webway build-python` and `webway build-go` are the shipped Tier-0
reference extractors — file-granularity, no dependencies, imports they can path-resolve are `exact`
(Go's land on every file of the imported package dir: that is the true compile surface), pytest /
`_test.go` conventions drive the test edges, and each graph states its own limits in `meta.note`.
blast, impact, rank, tests, cycles, the ratchet, review, and the project viewer all work on those repos
today; symbol-level depth is the SCIP tier's job. They are deliberately also the reference
implementations of the producer contract — read either to write your own extractor.

## Where it sits

madge and dependency-cruiser walk the same import graph and are strong at what they aim for — CI-enforceable dependency rules and cycle detection — but they are not test-aware (no answer to "which tests do I run"), don't label exact vs inferred, and have no freshness contract on a saved graph. MCP code-graph servers expose a graph database the agent composes queries against; webway instead pre-composes the change-loop answers (blast, impact, tests) into single token-cheap calls and refuses to answer stale. If you want lint-style dependency rules, run dependency-cruiser alongside — webway's job is the change loop.

## License

MIT — see [LICENSE](LICENSE). The name is the Aeldari Webway: the hidden network of paths linking everything.
