# Design

## Context

The code is correct in each case, thus the text moves to the code.

| Text | Code |
| --- | --- |
| `prov-run-events`: `formalAttributeConflict: "first"`, "keep-first-plus-log" | `PROV_UNIFY_OPTIONS` in `prov-kernel/src/document.ts` uses `"last"`, and tsprov replaces the value with no log record |
| `prov-verify`: `verify-file` recomputes the chain hash | `verifyPayload` in `prov-kernel/src/verify.ts` compares the SHA-256 of the UTF-8 text of the file with `payloadDigest` |
| `prov_bridge.ts`: `fillInputHashesFromDisk` fails the step on an unattestable input | The outcome is different for each class of read. The doc comment of the function holds the table |

## Goals / Non-Goals

**Goals:** each named text agrees with the code.

**Non-Goals:** a change of behavior, a key trust for `verify-file`, a chain.

## Decisions

- The spec names `PROV_UNIFY_OPTIONS` of the kernel as the owner of the policy. The cli has no policy of its own, thus a copy of the options in the cli spec can only become old again. The spec states the effect: last wins.
- The run start is the exception. The recorder stamps `prov:startTime` only when the slot is empty, thus a second `prov.run_started` with a different time keeps the first start.
- One place owns the outcome of an input read: the doc comment of `fillInputHashesFromDisk`. Each copy of the rule in one sentence was wrong for one class of read.

## Risks / Trade-offs

- A conflict of two times leaves no trace: tsprov replaces the value and logs nothing. A log record needs a change of tsprov, thus it is not in this change.
- `prov verify-file` exits 0 when the attestation is missing. The spec now says so. A change of the exit code is a change of behavior, thus it is not in this change.

## Responsibility map

| Rule | Enforced at | Test | Findings |
| --- | --- | --- | --- |
| M1. The doc comment of `fillInputHashesFromDisk` owns the outcome of each input read, in one table | `harness/src/execution/reconcile-manifest.ts`, the doc comment | `reconcile-manifest.test.ts` (own tree) and `reconcile-beyond.test.ts` (project, other analysis). No test covers a stat fault other than `ENOENT`, the `realpath` fault, a failed query, or the order of the throws | K5, N1, C15, R1 to R4, R6, R8, R9 |
| M2. Each other comment gives only its conclusion and points to the table | `prov_bridge.ts`, `collector.ts`, `exec-frame.test.ts`, `index-root-files.ts`, the headers of the two reconcile test files, the attest helpers of `reconcile-manifest.ts`, `harness/CONTEXT.md` | text | C1, K1, K3, K4, N2, R5, R11 |
| M3. A tracked input that reaches registration, not `own`, has a hash. If not, registration fails | `createBusArtifactRegistry` in `prov_bridge.ts` | `prov_bridge.test.ts` | C1, K1 |
| M4. The last value wins at a merge | `PROV_UNIFY_OPTIONS` in `prov-kernel/src/document.ts` | `prov.test.ts`: the formal-time conflict, the newer terminal outcome | K7, K8, T2 |
| M5. The first start of a run stays, also after a reload of the document | `occurrenceTime` in `prov-kernel/src/document.ts` | `prov.test.ts`: the second run start | C2, K2, K6, N3, C17 |
| M6. `verify-file` compares the digest of the UTF-8 text, and each file fault has its stated outcome | `verifyExportFile` in `verify_file.ts`, `runVerifyFile` in `verify.ts` | `verify.test.ts`. No test covers an unreadable or malformed attestation, or an unreadable provenance file | K10, K11, K12, T1, C16, N4, R10 |

Questions for the user: none.
