# Repair a seeded behavioral defect

The repository in your working directory contains exactly one seeded defect: a boundary
condition in one source module was altered. Every other module is correct.

## Observed failure

[SEAL-FILL:symptom]
At sealing time the owner replaces this block with a concrete reproduction derived from the
sealed mutation record: a public-API call, the observed output, and the expected output.
This placeholder text must not survive sealing.
[/SEAL-FILL]

## Your job

1. Locate the defective module.
2. Repair the defect at its root cause. The correct fix is a minimal, targeted change.
3. Do not modify tests, configuration, dependency manifests, or any other module.
4. Keep the public API unchanged.

Your work is judged afterwards by deterministic checks: hidden boundary tests around the
corrected behavior, the repository's own test suite, a type check, and a scope check that
rejects modifications outside the defective module. Work within the repository only; network
access is unavailable.
