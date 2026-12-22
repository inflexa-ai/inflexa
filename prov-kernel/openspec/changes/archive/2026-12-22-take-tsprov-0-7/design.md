# Design

## Context

See proposal.md for the motivation. The changelog of tsprov 0.7.0 lists the changes of the bytes. The kernel reads and writes documents through tsprov only (`src/document.ts`, `src/lineage.ts`), and the verification uses the stored text.

## Goals / Non-Goals

**Goals:** the done condition of #1134 for the kernel, each part with a test.

**Non-Goals:** identifiers for the lifecycle relations, `occurrenceTime`, the fold, the recorder, and the pins of the CLI.

## Decisions

1. **No migration of stored documents.** A stored text stays as it is until the next append, and that append writes the new form. The signature covers the stored text, thus a rewrite would break it.
2. **The kernel does not accept 0.6.0 as a peer.** A range of `^0.6.0 || ^0.7.0` lets two hosts write other bytes for one history, which is the fault that this change removes.
3. **The stored fixture is frozen output of 0.6.0.** `stored-document-0.6.0.json` holds the document, its chain hash, a signature, the public key, and the lineage model that the kernel gave with 0.6.0. The private key is not kept. The alternative, a lineage that the test computes from the new golden document, compares 0.7.0 with itself.
4. **The golden history covers the changed rules.** It gets a removed input that is added again, which gives equal anonymous relations, and a file larger than the range of `xsd:int`. The two are real cases, and the golden document did not have them.
5. **The first-declaration guard of the report entity stays.** `unified()` now collapses equal anonymous relations, but the generation edge lands on a fresh action, thus two copies are not equal.
6. **The pin of tsprov in the CLI stays at 0.6.0.** The kernel that npm gives the CLI does not accept 0.7.0, thus a pin of 0.7.0 before the release of this kernel makes the install of a released CLI wrong. The comparator accepts the two forms until the pins move. Then it accepts text only.
7. **The PHI audit skips a literal when its type is numeric and its text is a number.** A digit pattern of the caller must not match a file size, and 0.6.0 did not show a number to the patterns. The two conditions are necessary. Digits in a plain string can be a patient id, thus the text alone never causes a skip. The type is a claim of the document, thus an email with the type `xsd:int` is inspected. The accepted limit is the one of 0.6.0: digits only with a numeric type are not inspected. Equal copies in the array form of 0.6.0 count one time. Different records below one id are each inspected.

## Responsibility map: the PHI audit

| # | Rule | Enforced by | Test in `src/test/phi_audit.test.ts` | Findings |
| --- | --- | --- | --- | --- |
| R1 | The two forms of one history give equal findings. | `src/phi_audit.ts`, `isNumericLiteral` and `distinctRecords` | gives equal findings for one history | K1, K4, S2 |
| R2 | Digits in a text with no numeric type give a finding. | `isNumericLiteral`, the type | skips digits by their numeric type only | K1 |
| R3 | A text that is not a number is inspected, for each type. | `isNumericLiteral`, the text | inspects a text that is not a number | 1134-18 |
| R4 | Each different record below one id is inspected. | `distinctRecords` | inspects each different record | K4 |
| R5 | The de-identification rewrites the two forms. | `deidentifyProvDocument` | rewrites the document that tsprov 0.6.0 stored | K4 |

Copies and concurrency: none. Access: the audit reads one file that the caller names. Questions for the user: none.

## Risks / Trade-offs

- [The CLI jobs of CI run the kernel source with tsprov 0.6.0 until the CLI part merges] → the runtime code of the kernel works with the two versions.
- [A reader that expects a JSON number in `$` fails] → the W3C schema requires text. Two readers in this repository read `$` with no tsprov: the comparator of the CLI and the PHI audit. This change corrects the two.
