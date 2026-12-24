# Design

## Context

The verifier of the last change answers four questions about a bundle (`openspec/changes/archive/2026-12-24-prov-bundle-verifier/design.md`, with the rules V1 to V20). This change adds the document, the receipts, the `operator` records, the text, the old format, and the front door. The rules V1 to V20 stay.

Facts of the real code that decide the design:

| # | Fact | Source |
| --- | --- | --- |
| F7 | The fold is a function of the set of the entries. It has no way to take an entry out again | `src/fold.ts` |
| F8 | A `snapshot` comes after the leaf that it names, and an `entry` can be between the two | `src/predicates.ts`, the append of the log service |
| F9 | An error of the fold names the `eventId` and the path of a delta. The path can have each character of a JSON key | `src/fold.ts` |
| F10 | `verifyConsistency` of tlog gives one error for a wrong count of hashes and for a wrong hash. It throws for the size 0 | tlog `tree.js` |
| F11 | The log service writes no `document.prov.json` before it stores snapshots. It writes a consistency proof only for a receipt that is not newer than the checkpoint | the log service |
| F12 | `origin` is printable ASCII, `type` and `role` are words, and an analysis id is hex. `incident`, `eventId`, `scope`, `writer`, and each delta are free texts | `src/predicates.ts` |

## Goals / Non-Goals

**Goals:** a result for each question of the issue, a text for each state and each code, no open relation, and a bundle of the log service as a fixture.

**Non-Goals:** the command of the CLI, a release, the audit of a full log, and the second form of the evidence of a fork (the leaf hashes of the larger tree).

## Decisions

**D22. The document is a step after the folder of the analysis.** It runs only when that folder has no reason for inclusion and has no unreadable record. Then each payload is there and each `snapshot` is known. Without this rule, the removal of one payload hides the `snapshot` that names the document, the fold goes to the wrong leaf, and absent evidence reads as `DOCUMENT_DIFFERS`. It also keeps a stranger away from the fold: only leaves that the log holds reach it. A reason of `log/` does not stop the step, because the removal of `log/` must not start it.

**D23. The fold needs a second read of the pages.** The leaf where the fold ends is known only after the last leaf (F7, F8). The second read compares each leaf hash with that of the first read, and each commitment. Thus a host that gives another file gets `FILE_UNREADABLE`, and never a conflict. The second read has its own budget of the same size, because it reads the same bytes. The comment of `BUNDLE_LIMITS` and the spec say it. The alternative, one read when no `entry` is between the two leaves, is a second path for the same result.

**D24. A `snapshot` selects the leaf also with no good signature.** It is a pointer, and the comparison of the bytes decides. If only a good signature selected it, the removal of a key folder would change the leaf, and the comparison would give a conflict. For the same reason, a good signature does not win over a `snapshot` with none. But nobody vouches for a `snapshot` with no good signature, thus a difference is then `SNAPSHOT_NOT_SIGNED`, which is `not checked`. If more than one `snapshot` names the document, one that the verifier can fold wins, then the one with the highest leaf.

**D24a. An absent event excuses only a document that no `snapshot` names.** An event that is absent in the log can be in the document, and the README calls an absent part `not checked`. Thus the difference is then `HISTORY_NOT_COMPLETE`. A declared `gap` does not change it: completeness is a `pass`, and no more evidence comes. A signed `snapshot` names the fold of the leaves through one leaf, and an absent event is not one of these leaves. Thus a difference is `SNAPSHOT_DIFFERS` there. This is narrower than the accepted answer "a changed file must fail": a changed file with no `snapshot`, beside a hole of the history, is "cannot confirm".

**D25. The verifier compares digests.** It reads the document after the folder of the analysis, computes the SHA-256, and drops the bytes. Thus the document and the fold are not in memory together, and the document takes no byte from the budget of the four other questions.

**D26. A receipt goes through the step of the checkpoint.** One function reads a signed note, and it gives a tree only for a good signature of a key that is not `compromised`. A wrong signature of a receipt is `RECEIPT_UNREADABLE`, which is `not checked`: a mail program can damage the text, and it accuses nobody. A receipt under a `compromised` key is `not checked` (D18). Thus no person who holds that key can make evidence of a fork.

**D27. The count of the hashes of a consistency proof is examined first**, as D7 for the inclusion proof. A removed line is an absent proof.

**D28. The receipts have two passes.** The first pass finds what each receipt is: its tree, and if this tree is of this log, or the reason why that is not shown. A tree is of this log when it has the root of the checkpoint, or when a proof connects it, and it never gets a reason. The second pass compares the roots of one origin and one size, and gives the reasons. Two roots of one size need no part of the bundle but the two notes. One pass gave an answer that changed with the order of the receipts, and a reason for a receipt that is good. One exception stays: when the bytes of all files run out, the order decides which consistency proof the verifier can read. The others give `LIMIT`, which is `not checked`. One map from the origin and the size to the roots keeps the work linear in the receipts. A reason holds the origin of another log, because the text must know which operator can declare a loss.

**D26a. A stop gives no reason to the receipts.** A wrong signature of the checkpoint says nothing about a receipt that nobody compared. Thus the receipts get `NEEDS_INCLUSION` after a stop, as each other question.

**D29. A declaration explains a lost receipt: each reason of its proof but a limit, and one second root.** The log service writes the proof for the size of the receipt, and it does not see its root. Thus the correct proof of the log is beside a lost receipt, and `CONSISTENCY_WRONG` is not a sign of a wrong file there. A limit of the verifier says nothing about the tree, thus `LIMIT` stays. A loss explains one lost tree beside one tree of this log. This log has no tree above the size of the checkpoint. Thus two roots of such a size, and a third root of each size, stay a `fork`. Two lost receipts of one size with two roots, and no receipt of this log with this size, are a `declared reset`: one of the two can be of this log. A correct proof gives the root of this log also, but the verifier takes only the roots of signed notes: a second implementation of the proof brings more risk than this case is worth, and the text says that only the operator declares the loss. The effect needs a good signature and proven leaves of `log/`. Without `log/`, or without a part of it that the declaration needs, two roots of one size are a `fork`, and a proof that does not connect a lost tree is a `conflict`. The line of that reason then says that the bundle does not show each record of the operator, and that one of them can declare a loss. It says this for a reason about another log also, because the `close` of that log is never in the bundle. It does not say it for a reason about this log when `log/` is complete through the checkpoint. The answer of the question does not say it, because an answer can be about two logs. A `close` after the checkpoint is a record that no bundle shows, and the text does not name it. To hide the fork when a part of `log/` is absent would let the operator hide it: the operator makes the bundle.

**D30. `recovery`, `rotation`, and `successor` get their relations.** A `recovery` has a `sizeAfter` that is not more than its own index: the log had that size before the record. A `rotation` gives no key, because the trust file is the only root. A `successor` has a relation only with a receipt.

**D31. The text prints no free text of a bundle.** It has numbers, codes, words, origins, and analysis ids, and none of them can hold a line feed or a character that changes the direction (F12). Thus no function that escapes a text is necessary. A reason of the fold has no place: the fold gives the `eventId`, which is a free text, and an event can have more than one record. The host has the bundle for the rest.

**D32. The text is a function of the verdict only.** One table has a sentence for each code, and the compiler needs a row for each code. The verdict has each fact that the text needs. Thus two hosts show the same words.

**D33. The summary is not stored.** A function computes it from the results. A stored summary is a second owner of one fact.

**D34. The old format has the type of the verdict.** Its codes are `LEGACY_FORMAT` and `LEGACY_DIFFERS`. It verifies with `trustedKey`, thus it works in each runtime in which `verifyBundle` works, and a failure of the runtime is an error. `verifyAttestation` stays as it is.

**D35. A key has one state, computed one time.** The last change read all reasons of all folders of a key for each signature. A bundle with 1000 folders of one key multiplied that work. The reasons of the folders are complete before a record is read, thus the codes are computed before the root.

**D36. The memory has one limit.** A record needs 8 bytes in a bundle and up to 850 bytes in memory, thus the limit of the bytes is no bound for the memory. The leaves, the keys, the events, the records of the operator, and the document are in memory together. Two limits that each have their own measurement say nothing about their sum: a history below each of three limits needed 4.5 GB in Bun. Thus `memory` is one number, and each step takes from it what it keeps: a fixed cost for each kind (not less than the live bytes in Node and in Bun), and the characters of each text. A text with a character above U+00FF counts two bytes for each character. The file of the document can have only the bytes that the budget still has.

The default is 2^28. The estimate counts live bytes, and an engine needs more before it collects. The peak of the process has two parts: what the verifier keeps, and the garbage of the parse. The verifier controls the first part only.

A hostile history of each kind that the verifier keeps, just below the limit, with a host that reads asynchronously:

| History | Bun, peak in MB | Node, peak in MB |
| --- | --- | --- |
| 955,000 leaves with no payload | 900 | 567 |
| 204,000 ids of a `gap`, with 170 wide characters in each | 921 | 554 |
| 102,000 of these ids, and a document file of 125 MB | 742 | 744 |
| 3,280,000 `orders` of a `gap` | 896 | 602 |
| 160,000 entries, each with a scope and an id of the maximum length | 910 | 621 |
| 388,000 entries of one scope with a name of the maximum length | 906 | 624 |
| 355,000 `snapshot` records | 881 | 639 |
| A key folder with a `bind` of 145,000 keys | 698 | 1088 |
| 240,000 `replay` records of the operator | 631 | 541 |
| 235,000 `successor` records with an origin of 200 characters | 648 | 533 |
| 120,000 `replay` records, and 448,000 records of the document | 897 | 676 |
| 1000 key folders with a subject of 64 KiB, and 800,000 records of the document | 770 | 729 |
| 1,050,000 records of the document | 897 | 926 |
| 360,000 records, each one from two entries | 693 | 784 |
| 1,040,000 relations with no name | 948 | 714 |
| 410,000 sections with one record in each | 769 | 692 |
| 255 sections with a name of 520,000 characters | 942 | 778 |
| One record with as many attributes as the limit permits | 930 | 931 |
| A list with 1,400,000 short values | 515 | 464 |
| A list with 122,000 values of 1000 wide characters | 1048 | 761 |
| A list with 1310 values of 100,000 wide characters | 1293 | 762 |
| 100,000 signed entries, and the document of 51 MB: each question that has evidence is a `pass` | 876 | 689 |

The garbage of the parse adds to it. An entry of 1 MiB can hold 330,000 empty objects. Thirty of these entries after a full budget:

| History | Bun, peak in MB | Node, peak in MB |
| --- | --- | --- |
| After 204,000 ids of a `gap` | 1311 to 1429 | 945 to 1010 |
| After 900,000 records of the document | 1348 to 1505 | 1285 to 1327 |

The two tables have different claims. For what the verifier keeps, the peak is below 1.5 GB in the two engines. For the garbage, the numbers are a measurement and no promise: the collector of the engine decides when it frees the memory. Two runs of one history differ by up to 420 MB in Bun, and the highest number of all runs was 1592 MB. The bytes of all files are the bound for that part.

- The host decides also. With a host that reads each file synchronously, Bun does not get back to its event loop, and one history needed 2690 MB in place of 1405 MB.
- An id of a `gap` counts three times: one record can hold thousands of them, and Bun needs more memory for each byte there.
- The honest history of the last row needs 211 MB of the budget.

Six changes make this possible:

- The fold keeps a record of one statement as its text, and it makes the maps only for a second statement.
- It hashes the document in pieces, and a list value by value. It makes neither the full text nor the text of a full list.
- The union of the values of one attribute was quadratic in the entries, and it is linear now.
- A section of the document, a record of the operator, and the subject of a folder take from the budget.
- An event keeps its scope and not the name of it. Each record has its own copy of that text.
- `isWhole` compares two structures. Before, it made the two texts for each check, and that was most of the garbage.

None of them changes a byte of a document.

**D37. A receipt keeps no note.** The caller can give very many receipts, and each note can have 64 KiB. The first pass keeps the origin, the size, and the root of a tree. The origin is a decoded copy: an engine keeps the full note in memory for a slice of it. With 240 MB of receipts, the verifier needed 480 MB more in Bun and 576 MB more in Node. Now it needs 47 MB and 141 MB, and these numbers do not grow with the count of the receipts.

## Responsibility map

| # | Rule | Enforced by | Test |
| --- | --- | --- | --- |
| V21 | Bytes is a `pass` only for the exact bytes of the fold through n, with no `entry` after n | `src/bundle_document.ts:93` and `src/bundle_document.ts:102` | `bundle.json`, The document |
| V22 | The step of the document runs only when the root has no reason for inclusion and no unreadable record | `src/bundle.ts:362` | `bundle.json`: a snapshot of the document with no payload, a record of a later version, a leaf after a close |
| V23 | The second read takes only the leaves of the first read | `readEntriesAgain`, `src/chain_folder.ts:356` | `src/test/bundle.test.ts:537` |
| V24 | The document and the receipts change no result of the four other questions | `src/bundle.ts:360`: their reasons go to a list of their own | `src/test/bundle.test.ts:528` |
| V25 | A receipt gives a tree only with a good signature of a key of the trust file that is not `compromised` | `readCheckpoint`, `src/checkpoint.ts:42` | `bundle.json`, The receipts |
| V26 | The trees of one origin and one size are compared one time, after each receipt is read. `fork` needs two notes of V25 with two roots, and no declaration that explains them. The order of the receipts changes nothing, when no limit stops a read | `src/checkpoint.ts:160` and `src/checkpoint.ts:150` | `bundle.json`: the cases with two roots of one size, and `src/test/bundle.test.ts:475` |
| V27 | A proof with another count of hashes is an absent proof | `src/checkpoint.ts:79` and `src/checkpoint.ts:73` | `bundle.json`, `src/test/bundle.test.ts:872`, and `src/test/bundle.test.ts:881` against tlog |
| V28 | A declaration has an effect only with a good signature, in a proven `log/` | `src/bundle.ts:313` and `src/bundle.ts:373` | `bundle.json`, The log |
| V29 | Each state and each code has a text, and no line has a free text of the bundle | the type of `REASONS`, `src/verdict_text.ts:20`, and `src/bundle.ts:351` | `src/test/bundle.test.ts:614` over each case, and `src/test/bundle.test.ts:754` |
| V30 | The summary is confirmed only when each result is a `pass`, or when the only other reason is `NO_RECEIPT` | `bundleSummaryOf`, `src/verdict.ts:196` | `src/test/bundle.test.ts:632` |
| V31 | The old format gives no `pass` | `verifyLegacyCopy`, `src/bundle.ts:390` | `src/test/bundle.test.ts:801` |
| V32 | The verdict never says that no `operator` record exists | `src/bundle.ts:377` and `src/verdict_text.ts:190` | `src/test/bundle.test.ts:702` |
| V33 | The bundle of the log service verifies with no change of its files (V18) | the full sequence | `src/test/bundle.test.ts:566` and `scripts/smoke.mjs` |
| V36 | A hole of the history excuses only a document that no `snapshot` names, and a `snapshot` with no good signature gives no conflict | `src/bundle_document.ts:95` | `bundle.json`: the cases with an absent event, and with a snapshot that nobody signed |
| V37 | After a stop, no reason of the checkpoint goes to the receipts | `src/verdict.ts:182` and `src/bundle.ts:236` | `bundle.json`: a checkpoint with a wrong signature, and no manifest |
| V38 | A tree of this log never gets a reason. A loss explains one other tree of a size that is not more than the checkpoint, and each further root is a `fork` | `src/checkpoint.ts:146`, `src/checkpoint.ts:150`, and `src/checkpoint.ts:152` | `bundle.json`, The log: the cases with a lost range |
| V39 | The verdict gives the analysis, the last record, the signers, the gaps, and the count of a `replay` only from proven leaves | `src/bundle.ts:348` | `src/test/bundle.test.ts:762` |
| V40 | The text of a bundle has a bound of its lines | `src/verdict_text.ts:165` and `src/verdict_text.ts:170` | `src/test/bundle.test.ts:791` and `src/test/bundle.test.ts:783` |
| V41 | The verdict of an old export throws for no attestation, and a failure of the runtime is an error | `src/bundle.ts:390` | `src/test/bundle.test.ts:841` and `src/test/vectors.test.ts:212` |
| V42 | A limit of the verifier is never replaced by another reason | `src/checkpoint.ts:152` | `src/test/bundle.test.ts:279` |
| V43 | The hint about a declaration stands on the line of its reason, and it is about the log of that reason | `canDeclarationExplain`, `src/verdict_text.ts:125` and `src/verdict_text.ts:162` | `src/test/bundle.test.ts:655` |
| V44 | The leaves, the keys, the events, the records of the operator, the subjects, and the document take from one budget of memory, and no kind takes less than its live bytes. At the default, the peak of the process is below 1.5 GB in Node and in Bun for each kind that the verifier keeps. The garbage of the parse has a measurement and no promise | `src/chain_folder.ts:268`, `src/bundle.ts:284`, `src/bundle.ts:176`, `src/bundle.ts:314`, `src/chain_folder.ts:320`, `src/fold.ts:206`, `src/bundle_document.ts:63`, and `src/bundle_document.ts:81` | `src/test/bundle.test.ts:364` for each kind, `src/test/bundle.test.ts:397`, `src/test/fold.test.ts:208`, and the measurement of D36 |
| V45 | A receipt keeps no note, thus the memory does not grow with the bytes of the receipts | `treeOf`, `src/checkpoint.ts:106` | the measurement of D37 |
| V35 | The time of the document step and of the reasons has a bound that the entries cannot multiply | `unite`, `src/fold.ts:178`, and `src/verdict.ts:145` | `src/test/fold.test.ts:201` and `src/test/bundle.test.ts:518` |
| V34 | No row of `bundle.json` of the last change has another text | the program of the vectors | a compare with the base, for the proof |

Access: the verifier reads only what the host gives. The verdict holds the origin, the analysis id, the key ids, the roles, and the numbers of the `operator` records. It holds no payload.

Copies: the leaf hashes of the first read, for the second one. The origin of each receipt. They go away with the call.

Concurrency: as before. The second read verifies no signature.

Questions for the user: none.

## Risks / Trade-offs

- [The memory of the fold grows with the document] → Only leaves that a signed checkpoint covers reach it, and D36.
- [The numbers of the memory are of two engines of today] → The estimate has a cost for each kind, and a host can give another limit.
- [A local export with an event that did not reach the log is `DOCUMENT_DIFFERS`] → The statement is true: the file is not the document of this history. The text names an export of another state as a possible cause.
- [The operator declares a false loss to explain two histories] → A verifier cannot see it. The text says that only the operator says this, and that the person must keep the receipt.
- [A person removes a part of `log/` to make a declared loss read as a fork] → D29. The two notes stay true, and the text names the folder.
