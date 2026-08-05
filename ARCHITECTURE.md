# Webway architecture and system flows

This document maps the current implementation. It distinguishes dependency flow from runtime
execution: an arrow means the source invokes, produces, or delegates to the target as stated in
the label. It does not claim that the static code graph is a complete runtime trace.

## Product surfaces

```mermaid
flowchart LR
  repo["Analysed repository"]
  ts["TypeScript extractor"]
  py["Python Tier-0 extractor"]
  go["Go Tier-0 extractor"]
  graphJson[".webway/webway.json"]
  flow[".webway/flow.json"]
  html[".webway/webway.html"]
  cli["CLI query verbs"]
  daemon["Resident daemon and watcher"]
  mcp["MCP tools"]
  review["Review evidence bundle"]
  action["GitHub Action report"]
  human["Human viewer: Project, Entry points, Change risk, Dependencies, Focus"]

  repo -->|"compiler facts"| ts
  repo -->|"path-resolved imports"| py
  repo -->|"module-resolved imports"| go
  ts --> graphJson
  ts --> flow
  py --> graphJson
  go --> graphJson
  py --> flow
  go --> flow
  ts --> html
  py --> html
  go --> html
  graphJson --> cli
  graphJson --> daemon
  graphJson --> mcp
  flow --> cli
  flow --> daemon
  flow --> mcp
  flow --> html
  graphJson --> review
  graphJson --> action
  html --> human
```

The structural graph remains the shared language boundary. The optional Flow Atlas is a separately versioned
semantic overlay; downstream consumers never turn graph topology into application execution claims.

## Build and refresh flow

```mermaid
flowchart TD
  dispatch["bin/webway.mjs"]
  build["src/build.ts"]
  py["src/build-python.ts"]
  go["src/build-go.ts"]
  config["tsconfig.json and package resolution fields"]
  sidecars["annotations, wires, and reviewed flow sidecars"]
  manifest["content manifest"]
  cache[".webway/webway.cache.json"]
  plan["incremental build plan"]
  extract["per-file TypeScript facts"]
  assemble["canonical graph assembly"]
  cycles["full and runtime SCC analysis"]
  graphJson["atomic webway.json write"]
  semantic["package.json and framework convention inputs"]
  declarations["webway.flows.json reviewed declarations"]
  flow["validated, fingerprint-bound flow.json"]
  viewer["self-contained viewer write"]

  dispatch -->|"build"| build
  dispatch -->|"build-python"| py
  dispatch -->|"build-go"| go
  config --> build
  manifest --> plan
  cache --> plan
  plan -->|"dirty and surface-affected files"| extract
  extract --> cache
  extract --> assemble
  sidecars --> assemble
  manifest --> assemble
  assemble --> cycles
  cycles --> graphJson
  graphJson --> flow
  semantic --> flow
  declarations --> flow
  graphJson --> viewer
  flow --> viewer
  py -->|"file-level conforming graph"| graphJson
  go -->|"file-level conforming graph"| graphJson
```

The TypeScript path is incremental but retains a cold rebuild as the correctness floor. Python
and Go are independent producers: they stamp extractor identity and do not pretend that Webway
can recompute their build rules.

## Query flow

```mermaid
flowchart LR
  user["User or coding agent"]
  bin["bin/webway.mjs"]
  entry["src/query.ts"]
  client["daemon client"]
  socket["daemon socket"]
  session["GraphSession"]
  gate["freshness and continuity gate"]
  verbs["query verbs"]
  core["shared graph-core"]
  output["text or JSON envelope"]

  user --> bin
  bin --> entry
  entry --> client
  client -->|"daemon available"| socket
  client -->|"absence or anomaly: fail open"| session
  socket --> session
  session --> gate
  gate -->|"compatible graph"| verbs
  gate -->|"continuity break"| refuse["exit 3 refusal"]
  verbs --> core
  core --> output
  output --> user
```

`GraphSession` owns loading and stat-pair reloads. The daemon is an accelerator, not a separate
source of truth: direct execution and socket execution reach the same verb and graph-core code.

## Resident daemon flow

```mermaid
flowchart TD
  command["daemon start or watch"]
  supervisor["daemon supervisor"]
  server["Unix socket query server"]
  watcher["source watcher"]
  rebuild["incremental TypeScript build"]
  graphJson["atomic graph replacement"]
  sessions["resident GraphSession"]
  foreign["foreign-extractor graph"]

  command --> supervisor
  supervisor --> server
  supervisor --> watcher
  watcher --> rebuild
  rebuild --> graphJson
  graphJson --> sessions
  server --> sessions
  foreign -->|"queries served; keep-warm disabled"| server
```

Foreign graphs are readable by the daemon, but their producer owns refresh. Webway never executes
a rebuild command supplied by graph data.

## AI integration flow

```mermaid
flowchart LR
  agent["Coding agent"]
  guidance["AGENTS.md or CLAUDE.md fragment"]
  faces["CLI or MCP context call"]
  verbs["shared query verbs"]
  packet["context-packet compiler"]
  graphJson["fresh structural graph"]
  flow["independently fresh Flow Atlas"]
  tests["mandatory affected tests"]
  answer["byte-capped JSON: scope, paths, tests, entries, flow stories, omissions"]

  guidance -->|"teaches when to use Webway"| agent
  agent --> faces
  faces --> verbs
  verbs --> packet
  graphJson --> packet
  flow --> packet
  graphJson --> tests
  tests --> packet
  packet --> answer
  answer --> agent
```

The intended token economy is behavioral as well as technical: use ordinary search for direct
textual lookup; use Webway for transitive impact, test selection, evidence paths, and relevant complete
flow stories; do not pay to re-verify resolution-backed `exact` rows. Scope, honesty metadata, and every
in-depth affected test are mandatory; ranked graph relations and semantic stories share the optional byte budget.

## Review and CI flow

```mermaid
flowchart TD
  branch["Current branch or working tree"]
  base["Saved base graph"]
  review["webway review"]
  rank["rank changed files"]
  diff["graph diff and ratchet"]
  dead["dead export candidates"]
  untested["untested crossed with changed"]
  env["environment-read inventory"]
  evidence[".webway/evidence bundle"]
  action["GitHub composite action"]
  worktree["temporary base worktree"]
  report["idempotent PR comment"]

  branch --> review
  base --> review
  review --> rank
  review --> diff
  review --> dead
  review --> untested
  review --> env
  rank --> evidence
  diff --> evidence
  dead --> evidence
  untested --> evidence
  env --> evidence

  branch --> action
  action --> worktree
  worktree -->|"build base graph"| base
  action -->|"impact and diff"| report
```

The review command is an evidence builder, not the merge gate. `diff --ratchet` owns the gate and
exit code 4; the evidence index records the verdict for human judgment.

## Human viewer flow

```mermaid
flowchart LR
  graphJson["embedded webway.json"]
  core["inlined graph-core"]
  projectModel["project read model: preserved areas, bounded first paint, aggregated imports"]
  overview["Project: entry boundaries, areas, unknowns, actions"]
  flows["Entry points: grouped evidence and linear flow stories"]
  risk["Change risk: application and tooling ranked separately"]
  map["Raw heatmap: optional expert drill-down"]
  focus["Focus: one node's dependencies and dependents"]
  dependencies["Dependencies: one selected area's import slice"]
  wiring["All file connections: optional expert drill-down"]
  detail["tests, confidence, annotations, metrics"]

  graphJson --> core
  graphJson --> projectModel
  projectModel --> overview
  projectModel --> risk
  projectModel --> dependencies
  flowData["embedded flow.json"] --> overview
  flowData --> flows
  core --> map
  map -->|"select file or search result"| focus
  core --> wiring
  dependencies -->|"select file"| focus
  risk -->|"select file"| focus
  focus --> detail
```

The viewer exposes exact root `package.json#bin` CLI entries and inferred Next.js boot, HTTP-method, and UI
route entries from Flow Atlas v1. Reviewed `webway.flows.json` records can add `declared` schedules, queue or
event boundaries, webhooks, CI jobs, effects, and ordered paths. Unlisted behavior remains explicitly partial
or unavailable; the viewer renders each complete path as a linear story rather than another all-edge graph.

## Entrypoint inventory

| Surface | Entrypoint | Delegates to | Side effects |
|---|---|---|---|
| CLI | `bin/webway.mjs` | bundled or source command entry | starts a child command |
| TypeScript build | `src/build.ts` | planner, extractor, assembler, Flow Atlas | graph, flow overlay, cache, viewer |
| Python build | `src/build-python.ts` | file/import extractor, Flow Atlas | graph, flow overlay, viewer |
| Go build | `src/build-go.ts` | package/import extractor, Flow Atlas | graph, flow overlay, viewer |
| Query CLI | `src/query.ts` | daemon client or direct verbs | stdout/stderr only except writer verbs |
| Daemon/watch | `src/daemon.ts` | socket server and watcher | socket, pid, log, rebuild |
| MCP | `src/mcp.ts` | shared query verbs | JSON-RPC stdout only |
| Review | `src/review.ts` | rank, diff, dead, untested | evidence directory |
| Init | `src/init.ts` | context-file integration | `AGENTS.md`/`CLAUDE.md`, `.gitignore` |
| Hooks | `src/install-hooks.ts` | Git hook scripts | hook files |
| GitHub Action | `scripts/pr-report.mjs` | base worktree builds and query CLI | PR comment, optional failing step |
| Human viewer | `viewer/viewer-template.html` | embedded graph-core | local browser state only |

## Invariants

- Every relationship presented as `exact` must be backed by a resolution or declaration the
  producer can prove.
- Missing knowledge is `unknown`, never silently converted to an empty answer.
- Graph content is canonically ordered and deterministic apart from `builtAt` and file stamps.
- The graph is the shared boundary; downstream readers must not duplicate extractor rules.
- The freshness gate runs at answer time. A resident process must never make stale data appear
  fresher than direct execution would.
- Runtime flows and dependency reachability are different products. A future flow lens must show
  its evidence and gaps instead of relabeling imports as execution.
