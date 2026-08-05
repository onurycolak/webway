# Select the minimal test set that detects every proposed change

The repository contains a directory `changes/` holding proposed changes that are NOT applied
to the source tree. Each file `changes/change-NN.json` describes one proposed change:

- `file`: the source file it would modify
- `line_number`: the 1-based line it would replace
- `before_line`: the current content of that line
- `after_line`: the proposed replacement line

Every proposed change is known to introduce a behavioral regression. Do not apply any of them.

## Your job

Determine, for the repository's existing test suite, the smallest set of test files that would
detect every proposed change. A test file detects a change when running that single test file
against a tree with the change applied fails.

Write exactly one new file at the repository root named `selection.json`:

    {"selected_tests": ["test/example-a.test.ts", "test/example-b.test.ts"]}

- Entries are repository-relative paths of existing test files.
- The set must detect every proposed change.
- The set must be as small as possible: a submission with more test files than the exact
  minimum is rejected, so selecting extra tests "to be safe" fails. Any set achieving the
  minimum size is accepted.
- Do not modify or add any other file, and do not modify the proposed changes.

Your submission is judged afterwards by deterministic checks: detection coverage and exact
minimality against a sealed detection matrix, the repository's own test suite, a type check,
and a scope check that rejects any modification other than adding `selection.json`. Work
within the repository only; network access is unavailable.
