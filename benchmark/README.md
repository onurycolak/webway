# Webway weakness harness

A private diagnostic. It runs webway against a coding agent to find where webway is weak, unhelpful,
or misleading, for our own eyes. It is not a product benchmark and makes no public or superiority
claim.

## How it runs

Your logged-in Claude Code subscription drives the agent. Each task runs in a clean copy of a
repository, once with webway wired in (its MCP server plus the `webway init` fragment) and once with
plain tools; a Graphify reference arm runs alongside. The three treatments are counterbalanced within
a block, with independent model contexts and repository copies.

- The agent driver runs `claude -p --output-format stream-json` on the host. It removes the Anthropic
  key from the environment so the logged-in subscription authenticates the CLI; there is no separate
  credential and no container.
- A deterministic evaluator grades each run: four gates (task-specific, regression, static, invariant)
  plus unsafe evidence. Agents cannot report their own success.
- The full agent transcript is teed to `events.jsonl` per run. That is the failure autopsy.

## What to read

The autopsy, not the score. Where did the webway-assisted agent still break callers, skip tests, or
follow webway down a wrong path? Those failures are the point; the win/loss tally is not.

## Honest limits

- A subscription can be throttled. A rate-limited or not-logged-in response is scored
  `infrastructure_failure`, never `agent_crash`; rerun later.
- This is an indicative private diagnostic, not a controlled or published comparison.
- Static analysis cannot prove all runtime behavior.
- Token numbers come from the agent's own stream; there is no provider reconciliation.

## What is implemented

- Canonically serialized, SHA-256-addressed manifest, assignment, run plan, run records, and results.
- A seeded assignment with prefix-balanced counterbalancing across strata; a records-root scheduler
  lock and fsynced start/end ledger enforce the exact block and treatment order. Skipped, reordered,
  parallel, or incomplete-prefix runs are refused.
- Seven terminal statuses derived by the runner alone: `submitted`, `timeout`, `budget_exhausted`,
  `agent_crash`, `product_crash`, `invalid_output`, `infrastructure_failure`. Agents never declare
  status.
- Safe resolution = `submitted` and every required gate passes and no unsafe evidence, derived only
  from the deterministic evaluator.
- Five measured phases (setup, index, drift, agent, evaluator), four tree checkpoints, and
  reconstructable patch payloads.
- A condition-blind evaluator with condition-anonymous run-directory paths.
- Usage token accounting summed by one shared ledger that verification re-derives, so the driver and
  verifier cannot drift. Missing telemetry is `null`, never zero.
- Deep verification of every referenced artifact before scoring; a rewritten JSON record alone is
  never evidence.

## Running it

Node.js 18 or newer; no package dependencies. The deterministic self-test is the stable entry point:

```sh
node benchmark/harness.mjs self-test   # also: npm run benchmark:test
```

For a real diagnostic: build a webway graph over the task repository, run each block on your
subscription (once with webway, once plain, plus the Graphify arm), then verify, score, and read each
run's `events.jsonl` autopsy. The canonical contract is in [PROTOCOL.md](PROTOCOL.md); the task corpus
is in [CORPUS.md](CORPUS.md).
