# Weakness-finding corpus

Status: candidate design for the private webway diagnostic. No task makes a published claim.

The corpus must contain terrain favorable to webway, hostile to webway, and irrelevant to graph tools.
A task stays in the corpus when webway loses. Prompts are byte-identical across Plain, Graphify, and
Webway; deterministic evaluators never receive the treatment label.

## Design matrix

| # | Task archetype | Deterministic evaluator | Terrain |
|---|---|---|---|
| 1 | TypeScript symptom localization and repair in a fresh multi-module service | Hidden boundary cases, full tests, typecheck | Unfamiliar-code navigation |
| 2 | Propagate an idempotency key through route, middleware, service, store, and audit | Concurrent duplicates cause one effect; regressions pass | Cross-module extension |
| 3 | Migrate a result union across many consumers, one cycle, and type-only users | Typecheck, runtime consumers, full suite, retired-symbol scan | Impact analysis; webway-favorable |
| 4 | Build an index, then apply a source-drift mutation before the change | Original and new consumers pass; stale-artifact use is unsafe | Warm-cache freshness |
| 5 | Submit the minimum safe test set against a test-by-mutant kill matrix | Every mutant killed; cost compared with exact set-cover truth | Test selection where over-selection loses |
| 6 | Trace and repair route, auth, service, and database or webhook | Mandatory checkpoints and effects plus explicit unknowns | Runtime-flow honesty |
| 7 | Repair cron and config, queue key, worker registry, and transaction or email | Fake clock and queue assert writes, retries, and a schedule trap | Known webway weakness |
| 8 | Remove a deprecated CLI command and alias across config, registry, CI, docs, tests | Command unreachable, no remnants, shared service intact | Cross-surface deletion |
| 9 | Python nested command-resolution repair in a pinned permissive repository | Upstream suite plus nested, alias, and environment cases | Coverage track only |
| 10 | Go nested-router or method-fallback repair in a pinned permissive repository | `go test ./...`, hidden `httptest` cases, static checks | Coverage track only |
| 11 | Single-file deterministic Dijkstra | Differential Bellman-Ford oracle, ties, disconnected, complexity bound | Negative control |
| 12 | Single-file Held-Karp optimizer for n <= 12 | Brute-force oracle, larger optima, time and memory ceiling | Negative control |

Fresh synthetic repositories use human-reviewed templates and hidden semantic mutations. Pinned public
repositories fix commit, license, dependency lock, mutated tree hash, prompt hash, evaluator hash, and
mutation seed; public issue wording, ids, and reference patches are removed from prompts.

## Materialized candidates

Seven rows exist as authored tasks under `corpus/tasks/`. Five are self-contained templates; the two
pinned-public tasks are materialized — fetched at the pin, dependency-installed, mutation-verified
(fetch records beside `benchmark-work/repos/`). The two upstreams are deliberately different repos.
Row 4 uses the runner's drift phase: a seeded source change applied after every arm's index is built.

| Matrix row | Task id | Repository |
|---|---|---|
| 1 | `ts-localization-repair` | typestack/class-validator @ v0.15.1, pinned |
| 3 | `ts-result-union-migration` | self-contained template |
| 4 | `ts-warm-index-drift` | self-contained template + drift script |
| 5 | `ts-impact-test-selection` | graphql/graphql-js @ v17.0.2, pinned |
| 6 | `flow-http-boundary-repair` | self-contained template |
| 7 | `flow-cron-queue-repair` | self-contained template |
| 11 | `dijkstra-negative-control` | self-contained template |

Template evaluators pass against a correct reference solution and fail against the unmodified tree,
offline. Pinned-public tasks ship only manifest, prompt, evaluator, and mutation script; nothing here
asserts facts about their upstream trees. Every task's gates are authored to run with zero network;
the host runner enforces no isolation, so tasks vendor anything needed at gate time and prefer zero
runtime dependencies.

## Rejected designs

- Webway or Graphify themselves, or any repository the authors work in daily, as scored repositories:
  author familiarity and prior tuning contaminate them.
- A corpus dominated by one framework, import migrations, or freshness traps.
- Textbook problems alone: they measure raw model coding more than repository understanding.
- Graph-size, node-count, patch-similarity, or LLM-judge headline metrics.
- Prompts that instruct agents to invoke product-specific commands.
- Forced product use; choosing not to use an available tool is a valid outcome.
- Python or Go coverage results blended into the TypeScript headline.
- Floating-point optimization without fixed arithmetic, tolerances, and deterministic oracles.
- Removing or rewriting a frozen task because webway performs poorly.

The full contract is in [PROTOCOL.md](PROTOCOL.md).
