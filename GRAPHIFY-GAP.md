# Graphify gap assessment

Verified 2026-07-10 against Graphify `v0.9.12`, commit [`4c075f9`](https://github.com/Graphify-Labs/graphify/commit/4c075f90abdb58d58aaf23f1d3a7335542da42e6). This is a product and evidence assessment, not a claim that either project is objectively better.

## Current position

| Capability | Graphify | Webway | Assessment |
|---|---|---|---|
| Change safety | Reverse dependency traversal exposed through `affected`; useful, but not ranked by change risk or coupled to evidence paths. | Ranked blast radius, statically affected tests, evidence paths, and a bounded `context` packet. These are static references, not proof of runtime coverage or safety. | Different contracts; comparative change outcomes are unmeasured. |
| Freshness | `check-update` reports whether the index should be refreshed, but normal queries do not fail closed on that result. | Query, context, and Flow artifacts carry independent freshness checks and refuse stale evidence where safety depends on it. | Webway implements stricter fail-closed behavior; outcome benefit is unmeasured. |
| Language and artifact breadth | Broad tree-sitter/config/document/media coverage with roughly three dozen grammars. | TypeScript/JavaScript is the semantic core; Python and Go support are intentionally shallower. | Graphify exposes broader coverage at the pinned commit. |
| Agent orientation | Natural-language query, token budget control, MCP tools, and vocabulary expansion support concept discovery. | Exact symbol/file queries and the new bounded context packet are compact and auditable, but discovery still benefits from a known seed. | Graphify exposes broader discovery; Webway exposes a bounded evidence packet. |
| Runtime and application flow | Call-flow views are derived from graph/community edges; they are not proof of runtime execution. | Flow Atlas separates routes, boot entries, UI entries, facts, gaps, and continuity. Next.js routes are extracted automatically; reviewed `webway.flows.json` declarations can add project-specific schedules, queues, webhooks, effects, and complete flows without relabeling imports as execution. Automatic coverage remains incomplete. | Webway distinguishes semantic facts from gaps; neither has complete runtime truth. |
| Human interface | Broad graph/query surfaces and integrations. | Task-oriented Project, Entry points, Change risk, and Dependencies views; dense treemap and all-edge ring are expert drill-downs. | Different information architecture; no comparative usability study exists. |
| Persistent agent memory | `save-result` and `reflect` retain discoveries and inferred knowledge beside the graph. | No equivalent reviewed experience-memory loop yet. | Graphify exposes the broader memory surface. |
| Workspaces and integrations | Multi-project/worktree and integration surfaces are present. | Primarily one local repository and a narrower CLI/daemon/MCP surface. | Graphify exposes the broader workspace/integration surface. |
| Comparative evidence | Public benchmark reports six ERPNext question-answering tasks and large token use, but the referenced runner is not present in the public tree at the pinned commit. | Product-neutral sealed host runner and an unsealed candidate corpus design exist, but only generated host-pilot self-tests have run. | **No objective winner. Neither project currently supplies reproducible head-to-head evidence.** |

## What Webway should build next

1. Run the discarded three-block Plain/Graphify/Webway smoke pilot through production adapters, with provider event receipts and a trusted sandbox. Do not publish this pilot as performance evidence.
2. Extend automatic Flow Atlas extraction through schedules, queues, workers, database writes, outbound effects, retries, and dynamic registration; keep reviewed declarations as the truthful bridge where runtime configuration prevents static proof.
3. Add deeper cross-language indexing through a stable semantic format such as SCIP before expanding a long list of shallow parsers.
4. Add a bounded orientation query that can find likely seeds without turning the safe-change interface into an open-ended chat system.
5. Add reviewed project/worktree memory only after provenance, invalidation, and contradiction handling are defined.

The strategic target is not “the biggest graph.” It is the smallest trustworthy evidence package that lets an AI make a correct change, choose sufficient tests, and explain the remaining uncertainty with fewer tool calls and fewer tokens.

## Evidence inspected

- Graphify [affected traversal](https://github.com/Graphify-Labs/graphify/blob/4c075f90abdb58d58aaf23f1d3a7335542da42e6/graphify/affected.py#L140-L227)
- Graphify [natural-language query command](https://github.com/Graphify-Labs/graphify/blob/4c075f90abdb58d58aaf23f1d3a7335542da42e6/graphify/cli.py#L353-L449)
- Graphify [index update check](https://github.com/Graphify-Labs/graphify/blob/4c075f90abdb58d58aaf23f1d3a7335542da42e6/graphify/watch.py#L1113-L1125)
- Graphify [language coverage](https://github.com/Graphify-Labs/graphify/blob/4c075f90abdb58d58aaf23f1d3a7335542da42e6/README.md#L326-L343)
- Graphify [MCP tools](https://github.com/Graphify-Labs/graphify/blob/4c075f90abdb58d58aaf23f1d3a7335542da42e6/graphify/serve.py#L889-L1025)
- Graphify [call-flow construction](https://github.com/Graphify-Labs/graphify/blob/4c075f90abdb58d58aaf23f1d3a7335542da42e6/graphify/callflow_html.py#L1357-L1386)
- Graphify [reflection and retained knowledge](https://github.com/Graphify-Labs/graphify/blob/4c075f90abdb58d58aaf23f1d3a7335542da42e6/graphify/reflect.py#L1-L52)
- Graphify [published benchmark description](https://github.com/Graphify-Labs/graphify/blob/4c075f90abdb58d58aaf23f1d3a7335542da42e6/BENCHMARKS.md#L142-L186)
- Webway [architecture](ARCHITECTURE.md), [Flow specification](FLOW-SPEC.md), [benchmark protocol](benchmark/PROTOCOL.md), and [candidate corpus design](benchmark/CORPUS.md)
