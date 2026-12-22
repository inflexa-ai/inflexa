# Proposal

## Why

Provenance specs and comments describe behavior that the code does not have (issue 1101). A reader who builds the provenance log on them would build on the wrong merge policy, the wrong digest of an exported file, and the wrong failure rule of the inputs.

## What Changes

- `prov-run-events`: a conflict of a single-valued attribute keeps the last recorded value, and nothing logs it. The spec named the policy `"first"` and a log record.
- `prov-verify`: `prov verify-file` compares the payload digest of the file with the attestation. The spec named the chain hash. The spec now also names the result of a file that cannot be read, and the exit code of a missing attestation.
- The doc comment of `fillInputHashesFromDisk` holds one table with the outcome of each input read. Each other comment, and `harness/CONTEXT.md`, gives only its conclusion and points to that table. Before, some of them said that an input with no possible hash fails the step.
- The comment on `occurrenceTime` of the kernel says that the guard keeps the first start. It named a throw that the shared unify options do not make.

No behavior changes.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `prov-run-events`: the merge policy of the replay-idempotent recording.
- `prov-verify`: the digest of the file-based verification, and the result of a missing or unreadable file.

## Impact

- Spec text, `harness/CONTEXT.md`, and comments in `cli/src`, `harness/src`, and `prov-kernel/src`. One error text of `prov_bridge.ts` changes with its comment. New tests pin rules that no test covered: the first start of a run, and `verify-file` on a missing file.
