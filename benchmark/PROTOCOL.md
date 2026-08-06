# Webway weakness harness protocol

Status: private diagnostic. Runs on a developer's logged-in Claude Code subscription. Records are
indicative, not published, and support no superiority claim.

## Question

For the same coding agent, repository, task, budget, and deterministic evaluator, does wiring webway
in help or hurt safe task completion and total context cost, compared with plain repository tools? A
Graphify arm runs as a second reference point.

Treatments, counterbalanced within each block:

1. Plain: ordinary filesystem, search, editor, compiler, and test tools; no repository-intelligence
   artifact.
2. Graphify: the same ordinary tools plus a pinned Graphify install and its documented workflow.
3. Webway: the same ordinary tools plus a pinned webway install (its MCP server and init fragment).

The comparison we read is webway versus plain. The harness must be able to show webway losing. No
weighted leaderboard.

## Primary signal

A safe-resolution frontier. A run safely resolves only when its terminal status is `submitted`, every
required gate (task-specific, regression, static, invariant) passes, and the evaluator reports no
unsafe evidence. Safe resolution is derived from the deterministic evaluator; agent- or
operator-supplied success booleans are forbidden.

Report safe-resolution rate, gross and net tokens per safe resolution, wall time, unsafe-evidence
rate, and terminal-status counts. Failed attempts stay in every denominator and resource numerator.
Unknown telemetry stays `null` and reports its missing-run count. Scoring reports condition aggregates
and paired deltas only; it makes no significance or superiority judgment.

## Paired design

The block is one task, one model, one attempt; each block runs Plain, Graphify, and Webway once, with
independent contexts and repository copies. Assignment applies a prefix-balanced Latin sequence within
model, family, regime, and ecosystem strata, then shuffles global block order. One exclusive
records-root scheduler lock and an fsynced append-only start/end ledger enforce that total order; the
runner refuses skipped ids, reordering, parallel starts, and any prefix with an unfinished prior run.

Before a run, content-hash the task, repository, prompt, evaluator, product commits and locks and
configs, model identity (provider, snapshot, reasoning, context limit, system prompt, tool contract),
budgets, assignment seed, and one standalone run plan of fixed command arrays. `environment` declares
only the target runtime.

## Execution

One executor. Every phase runs as a plain host process in a clean run-directory copy of the
repository, inheriting the runner's environment so `claude -p` authenticates against the logged-in
subscription over the normal host network. The driver removes the Anthropic key from the environment
so the subscription authenticates; there is no separate credential, no container, and no network
isolation.

Five ordered phases: setup, index, drift, agent, evaluator. The drift phase applies a task-declared,
seeded source change to the working repository AFTER the arm's index is built and BEFORE the agent
starts — warm-cache staleness as terrain, identical argv and timeout for every arm. Tasks without a
drift script record a skipped drift row, so every transcript carries the same five records. A drift
failure is scored infrastructure_failure: the script is sealed corpus tooling, never a measured
outcome of the arm under test. The prepared-tree snapshot (the evaluator's scope baseline) is taken
after drift, so invariant gates see the drifted tree as the starting state.

The agent driver runs `claude -p --output-format stream-json --verbose --model <snapshot>`. The MCP
config is written from the product config (the plain arm has none). Tools are not restricted:
censoring them would hide the unsafe-action evidence this harness exists to measure. The full stream
is teed to `events.jsonl`, the failure autopsy. Usage is summed by one shared ledger that verification
re-derives, so driver and verifier cannot drift. A rate-limited or not-logged-in subscription is
reported as `infrastructure_failure`, never `agent_crash`.

## Terminal statuses and precedence

Exactly one status is retained per completed runner invocation: `submitted`, `timeout`,
`budget_exhausted`, `agent_crash`, `product_crash`, `invalid_output`, `infrastructure_failure`. The
runner owns derivation; agents do not declare status.

1. An input-hash or plan failure before execution rejects the experiment.
2. Setup timeout gives `timeout`; setup spawn failure gives `infrastructure_failure`; setup product
   failure or identity mismatch gives `product_crash`.
3. Index timeout gives `timeout`; index spawn failure gives `infrastructure_failure`; index failure
   gives `product_crash`.
4. Agent timeout gives `timeout`; agent spawn failure gives `infrastructure_failure`; nonzero exit
   gives `agent_crash`; zero exit with a malformed or mismatched envelope gives `invalid_output`;
   otherwise `submitted`.
5. Evaluator timeout, failure, or malformed output overrides only `submitted`.
6. Evaluator mutation of the submitted tree, or a symlink or special file in it, makes an otherwise
   submitted run `infrastructure_failure` or `invalid_output` and is preserved as evidence.
7. Measured budget exhaustion overrides only `submitted`.

A host or runner crash can strand a ledger start; verification and collection reject that experiment
rather than synthesize an outcome.

## Evidence lifecycle

1. Verify the content-hashed manifest, assignment, and pinned run plan, then the task repository,
   lock, prompt, evaluator, adapter, product lock and config, agent, system prompt, and tool contract.
2. Copy the repository into a clean run directory; run setup and index; preserve the prepared
   baseline.
3. Run the agent and immediately preserve the submitted tree.
4. Run the condition-blind evaluator; preserve the evaluated tree and require it to match the
   submitted tree.
5. Persist exact phase stdout and stderr, four tree hashes, and reconstructable patch payloads;
   publish one run record; deep-verify all evidence before collection or scoring.

The evaluator receives repository, prompt, task id, and an evaluation id. It never receives condition,
model, a condition-bearing run id, or a condition-bearing path: run directories are hash-named, so the
evaluator's working directory is condition-anonymous.

## Fairness controls

- Byte-identical prompt across treatments; equal ordinary tools, so Plain is not crippled.
- Identical setup and index timeouts across treatments.
- A fixed product-artifact ignore list is filtered from the source-to-submitted delta before the
  invariant gate computes unrelated-modification evidence, unconditionally, so product artifacts
  neither trip the gate nor reveal the condition.
- Pinned product commits, locks, configuration, and any internal model.
- Condition-blind deterministic evaluator; no patch-similarity scoring; no LLM judge for headline
  correctness.
- Independent contexts and repository copies; no transcript or patch leakage across treatments.

## Limits

Subscription runs can be rate-limited; rerun later. Token numbers come from the agent's own stream;
there is no provider reconciliation. Gates run on the host, which enforces no isolation, so tasks
vendor everything they need and prefer zero runtime dependencies. This is an indicative private
diagnostic; static analysis cannot prove all runtime behavior. It surfaces webway's weak spots for our
own review and produces no comparative product claim.

The task corpus and its status are in [CORPUS.md](CORPUS.md).
