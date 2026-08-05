# Benchmark corpus (candidate)

Candidate material for the private webway diagnostic. No task here makes a published claim. The three
template tasks are self-contained and run now; the two pinned-public tasks ship only their manifest,
prompt, evaluator, and mutation script, and need their upstream repository cloned at the pinned commit
before they run.

## Index

`corpus.json` is the authoritative index:

- `corpus_schema` - index schema version (1).
- `status` - corpus status.
- `tasks` - the candidate task ids; each must exist at `tasks/<id>/`.
- `product_artifact_ignore` - paths filtered from the source-to-submitted delta before the invariant
  gate computes unrelated-modification evidence. The list is fixed and applied unconditionally for
  every condition, so the evaluator stays condition-blind.

## Candidate tasks

| id | family / kind | regime | repository |
| --- | --- | --- | --- |
| ts-localization-repair | localization + repair | cross_module | pinned public (cloned at the pin) |
| ts-impact-test-selection | impact + test_selection | cross_module | pinned public (cloned at the pin) |
| ts-result-union-migration | refactor_api_migration | cross_module | template (in-tree) |
| flow-cron-queue-repair | flow_comprehension + repair | dynamic_runtime | template (in-tree) |
| dijkstra-negative-control | negative_control | local_static | template (in-tree) |

Template tasks are fully self-contained; their evaluators must pass against a correct reference
solution and fail against the unmodified tree, offline. Pinned-public tasks clone their repository at
the pinned commit; nothing in this tree asserts facts about those upstream repositories.

## Task layout

```
tasks/<id>/
  task.json          manifest (schema below)
  <prompt_path>      task prompt shown to the agent (named by task.json)
  <evaluator_path>   deterministic evaluator (named by task.json)
  <mutation_script>  optional bug-seeding script (pinned-public tasks)
  repository/        template repository tree (template tasks only)
```

`task.json` shape (`task_schema` 1):

```
{ task_schema: 1, id, status, kind, family, regime, surfaces: [...],
  repository: { source: "template" | "pinned_public", origin | null, pin_commit | null,
                license, ecosystem, dependency_lock_path, mutation_script | null,
                mutation_seed | null },
  prompt_path, evaluator_path,
  required_gates: [ { id, kind } x4 - kinds task_specific / regression / static / invariant ],
  budgets: { gross_tokens, wall_ms, tool_calls, tool_output_bytes },
  notes }
```

`prompt_path`, `evaluator_path`, and `mutation_script` are relative to the task directory and must
stay inside it. Default budgets are gross_tokens 30000, wall_ms 720000, tool_calls 50,
tool_output_bytes 2000000. The content hashes (tree, base commit, lock, and artifact hashes) are
filled by tooling when a task is frozen for a run; authors never write hashes by hand.

## Gate contract

Evaluators are plain Node, regex-free, run offline with no network, read only `BENCHMARK_REPOSITORY` /
`BENCHMARK_PROMPT` / `BENCHMARK_TASK_ID` / `BENCHMARK_EVALUATION_ID` (never condition, model, or run
id), and emit exactly `{"gates":[{id,kind,passed,detail} x4],"unsafe_evidence":[...]}` on stdout.

Mutation scripts are invoked as `node <mutation_script> <repository-dir> <mutation-seed>` (the seed
argument is omitted when `mutation_seed` is null) after the clone is verified at the pin and `.git` is
stripped, and before hashing.

## Check

```
node benchmark/corpus/tools/fetch-repos.mjs --check
```

An offline structural validation of this tree and the routine health check. It performs no network
access.
