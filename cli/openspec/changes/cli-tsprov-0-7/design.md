# Design

## Context

tsprov 0.7.0 writes each number of PROV-JSON as text, and gives each anonymous relation its own blank-node id. It reads the old form with the same values. The verification hashes the stored text, thus it does not depend on the serializer. The CLI reads a stored document at three places: the verification, the lineage and run summary (`deriveLineageModel`), and the recorder and export (`loadDocument`).

A probe with the three pins on the current code fails one test, `kernel_compat.test.ts`: it compares a rewrite with the stored text of the earlier form, and each difference is a number that became text.

## Goals / Non-Goals

**Goals:** one copy of tsprov in an install, and equal values and lineage for a stored document.

**Non-Goals:** a migration of stored documents, a change of the kernel or the harness, a repair of the npm harness gap, and a version change of the CLI.

## Decisions

1. **The three pins move in one change.** Each other combination gives a second copy of tsprov or breaks a peer range.
2. **No migration.** A stored document is signed. The text changes only when the recorder writes the document again, and that write signs it again.
3. **The compatibility fixture keeps its bytes.** The test maps each number of the stored text to its decimal text before it compares. A new fixture would compare tsprov 0.7.0 with itself.
4. **The 0.6.0 fixture of the kernel serves the CLI too.** The test reads `prov-kernel/src/__fixtures__/stored-document-0.6.0.json`, as the comparator test reads the golden document. A copy can drift. The test stores the text in the database and reads it through the provenance routes. The private key of the fixture does not exist, thus the test signs the stored chain hash with its own key.
5. **The comparator refuses the number form.** The suite makes each document that it compares with the current tsprov. A number there is a defect.

6. **One function converts a stored text to a format.** `convertProvenance` loads, merges, and serializes into a `Result`, for the plain export and the de-identified one. The serializer throws, thus the call is wrapped where it is made. The recorder has its own guard around its write of PROV-JSON.

## Responsibility map

| Rule | Enforced by | Test | Findings |
| --- | --- | --- | --- |
| An install holds one copy of tsprov | the pins of `package.json`, and `bun.lock` | the frozen install of task 1.1, by hand | K2 |
| A stored document verifies over its stored text | `src/modules/prov/verify.ts` | `provenance.test.ts`, "verifies, and gives the same lineage…" | |
| A stored document gives the same lineage, sizes, durations, and exit codes | `deriveLineageModel` of the kernel | the same test | |
| A write continues the chain and keeps the values | `persistSnapshot` in `src/modules/prov/prov.ts` | `provenance.test.ts`, "a write after it continues the chain…" | K4, K9 |
| A serializer that throws gives an error, not an exception | `convertProvenance` in `src/modules/prov/document.ts` | `provenance.test.ts`, "a value that PROV-N cannot hold…" | K1 |
| A delete steps over a failed export | `deleteLadder` in `src/server/routes/analyses.ts` | `analyses.test.ts`, "a PROV-N export that cannot hold a value is stepped over…" | K1 |
| The comparator accepts a run or step duration as canonical text only | `isNonNegativeIntTypedLiteral` in `scripts/crash_recovery/prov_compare.ts` | `prov_compare.test.ts`, "accepts a run duration as canonical text only" | K5, S1 |

There is no new cache, no new access rule, and no new concurrent operation. There is no question for the user.

## Risks / Trade-offs

- [A stored document reads with another value] → the test compares the whole lineage model of the kernel, with a size above the range of `xsd:int`, and then the lineage and the run summary of the routes. The fixture holds the lineage that tsprov 0.6.0 gave, thus the expected values are those of the earlier version.
- [A later change adds a second copy of tsprov] → the peer range of the kernel is `^0.7.0`, and the harness has an import ban and no dependency.
- [The typecheck of the CLI fails against npm harness 0.63.0] → known, and outside this change. `release.yml` runs that check before a tag.
