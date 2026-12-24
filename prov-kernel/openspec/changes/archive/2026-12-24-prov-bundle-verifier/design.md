# Design

## Context

The layout of a bundle, the head claim, and the leaf record are in `vectors/README.md`. No code reads a bundle. An earlier text wrote the relations as tables with no code, and each review found a pair of rows that gave two answers: a row applied to an input that another row refused. The cause is that a verifier is a sequence, and a table is a set. Thus this change writes the sequence as code first, then the vectors, and the README last.

Facts of the real code that decide the design:

| # | Fact | Source |
| --- | --- | --- |
| F1 | `advanceHead` compares a leaf with the head before it, and it refuses a leaf after a `redact` and an index that does not increase | `src/leaf_record.ts` |
| F2 | `openEnvelope` says `keyNamed` when one signature names a known key. It does not say that another one names an unknown key | `src/dsse.ts` |
| F3 | `openCheckpoint` of tlog refuses a note with a wrong signature of a known key, and it does not say which key signed | tlog `checkpoint.js` |
| F4 | `verifyInclusion` gives one error for a wrong count of hashes and for a wrong hash | tlog `tree.js` |
| F5 | A key id is a hash of the public key. Thus a signature that names a key id and does not verify is wrong for each state of the key | `src/public_key.ts` |
| F6 | 100,000 leaves of 2.5 KB take 28 s. 16 signatures at one time take half of the time of one at a time, and 64 give little more | a probe |

## Goals / Non-Goals

**Goals:** the results inclusion, authorship, completeness, and freshness. One vector for each relation. Two tests over a whole bundle: each part goes away alone, and each byte changes alone.

**Non-Goals:** the document, the receipts, the old format, the list of the `operator` records, the text for an auditor, the front door. They are in the next change.

## Decisions

**D1. The result of a step is the argument of the next one.** The checkpoint step gives a `Checkpoint` or nothing. Each later function takes a `Checkpoint`, thus the compiler stops a comparison with a checkpoint that nobody trusts. Without one, the verification stops. The alternative, to continue and to show the conflicts of an unsigned bundle, accuses a person with data that nobody signed.

**D2. One function reads each chain folder.** The analysis, a key, and the log have one form. The caller gives the kinds and the subject id that the folder can have, and a function that gets each record. The order is the keys, the log, the analysis. A key folder uses only the trust file, thus no cycle is possible.

**D3. A reason has its state from one table.** The code decides the state, and no caller gives one. The place of the call decides the question. A reason of a key folder goes to authorship, when that key signed a record. A reason of `log/` goes to inclusion.

**D4. The reader asks for the next page by its number.** The host gives no list of files, thus a name of a file never comes from the bundle. A page that does not start with the expected number shows itself as an absent leaf or as a broken chain. A line that is not in its format ends the reading of the folder, because the place of the next leaf is then not known.

**D5. After a hole, the chain continues from the head that the next leaf claims.** Thus the same function examines each leaf, and a hole hides no other problem.

**D6. The index of a leaf needs no comparison with the size.** The index of the last leaf is that of its proof. If it is not below the size, the proof is for another checkpoint. In a chain with no hole, each earlier index is lower. The index of a leaf before a hole is not proven, and the hole itself makes inclusion `not checked`.

**D7. The count of the hashes of a proof is examined first.** A removed line makes a proof with another count (F4). That is an absent proof and not a wrong one.

**D8. The signature of each record gives one result for each signature, and the mildest one counts.** A person can add a signature to an envelope only with a new commitment, thus this is a case of a recorder and not of an attack. A record with a wrong signature and an unknown one is `not checked` (F2).

**D9. The key of a recorder comes from its `key` record.** The key id is not sufficient to verify, and the record has the public key. A folder with no such record gives no key, and the records are then `SIGNER_NOT_BOUND`.

**D10. The order of the head claim is the envelope, the signature, the payload, the target, the root, the leaf.** A claim with no good signature, or for another tree or subject, says nothing about this bundle. The step stops there, thus no later row accuses because of it.

**D11. An `entry` with a signature that does not pass still counts in the events.** The log holds the leaf. A record that declares something (`bind`, `revoke`, `redact`, `gap`, `close`) needs a good signature, because the declaration changes another result. The numbers of a `gap` with no good signature still count for the highest number of the scope. Else the removal of the head claim of the signer hides a hole.

**D14. A line with no payload has a reason for inclusion.** No relation of the record with its leaf runs without the payload. Thus the removal of the payload hides a conflict, and inclusion must then not be a `pass`. The only honest bundle with such a line is one after an erasure. It has no `subject.json`, thus its inclusion is `not checked` in each case.

**D12. A trusted key has a function `verify`.** It hides if WebCrypto or `@noble/curves` does the work. The alternative, a `CryptoKey` or bytes in the type, makes each caller decide. tlog has the same fallback for a checkpoint, and it does not export it.

**D13. A case of `bundle.json` holds only the files that differ from the good bundle.** The program of the vectors builds each case as a full log with a correct tree, and it computes the difference. Thus only the relation of the case is wrong, and the file stays small.

**D15. One budget of bytes for all files.** Each read takes its bytes from one count. A limit of the leaves is not sufficient: a small ZIP file can hold large files with no leaf or with one large leaf in each. The count bounds the reads, the time, and the memory together. The alternative, a limit for each kind of thing, needs more rules, and a new kind of file can escape it.

The bytes bound the memory only when the memory for one byte has a bound. `z.array` makes an error object for each wrong item, also above its maximum. Thus the two lists of a record with no small bound, the signatures of an envelope and the lists of a `gap`, stop at the first wrong item or at the count. Before this, 89 MiB of wrong signatures took 24 s and a peak of 4.7 GB. Now they take 3 s and 432 MB.

**D16. The signatures of one envelope run one after the other.** Thus the queue of 16 records is also a queue of 16 signatures. Most records have one signature, thus the time is the same.

**D17. A conflict needs a leaf that the log holds.** The index of a leaf and its record are facts only when the chain and the proof are complete. Without them, each person can move an honest record to an index after a `revoke`, or write a record that names the key of another person. Thus the folder gives no conflict but the two that say that its leaves are not proven. The rule has one place, where a folder gives its reasons to the verdict. Thus it is the same for the analysis, for each key, and for the log.

**D18. A signature of a `compromised` log key has one result, valid or not.** Each person can hold that key. Thus a wrong signature of it says nothing about the operator.

**D19. The state of a signature includes the reasons of its key folder.** The verdict gets these reasons with the signature that counts. If the choice of that signature does not see them, an absent part of one key folder makes the signature of another key count, and a conflict of that other folder then shows. Thus absent evidence reads as tampering. The alternative, to show no conflict of a key folder, hides from an auditor that two parts do not agree.

**D20. A case decides a rule, then the code decides.** The prose of a rule can have two readings, and each new sentence can have two more. A case has one reading. Thus the README explains the relations, and it does not decide them. An input that needs the code becomes a case.

**D21. A limit has no fixed order of its results.** At a limit, a bundle with one part less leaves room, and the verifier then reads more of the other parts. The result that then shows is true. No budget can prevent this, thus V11 names it as an exception. The reason `LIMIT` says that the result is not complete.

The codes and their states are in `vectors/README.md`, "The relations of a bundle".

## Responsibility map

| # | Rule | Enforced by | Test |
| --- | --- | --- | --- |
| V1 | Another manifest than the exact text of version 1 stops the verification | `src/bundle.ts:199` | `bundle.json` |
| V2 | Only a checkpoint with a good signature of a key that is not `compromised` gives an origin, a size, and a root | `readCheckpoint`, `src/bundle.ts:49` | `bundle.json` |
| V3 | No key comes from a source outside the trust file and the `key` records that it covers | `src/bundle.ts:214` and `src/bundle.ts:261`. `src/chain_folder.ts:231` selects the source by the kind | `bundle.json`: the bundle of another operator, the wrong `policy.txt` |
| V4 | The chain and the proof use no payload and no `subject.json` | `advance`, `src/chain_folder.ts:192`, and `checkProof`, `src/chain_folder.ts:159` | `bundle.test.ts`: each part goes away alone |
| V5 | A record passes only with its commitment, its kind, its subject, and its origin | `openLine`, `src/chain_folder.ts:126`, and `compare`, `src/chain_folder.ts:205` | `bundle.json` |
| V6 | A declaration has an effect only with a good signature | `isSigned`: `src/bundle.ts:164`, `src/bundle.ts:165`, `src/bundle.ts:237`, `src/bundle.ts:271`, `src/chain_folder.ts:251` | `bundle.json`: a `gap`, a `redact`, a `close`, a `bind`, a `revoke` of a wrong signer |
| V7 | The mildest signature of a record counts, and the worst rule of one key. The state of a signature includes that of its key folder | `judge`, `src/chain_folder.ts:86`, `refusalsOf`, `src/bundle.ts:102`, and `ofFolder`, `src/bundle.ts:260` | `bundle.json` |
| V8 | A key whose folder has a reason of its own gives no `pass` | `src/bundle.ts:104` | `bundle.json` |
| V9 | A head claim says something only for this tree and this subject | `checkClaim`, `src/chain_folder.ts:257` | `bundle.json` |
| V10 | A question is a `pass` only when inclusion is a `pass` | `requireInclusion`, `src/verdict.ts:123` | `bundle.test.ts`: each case of `bundle.json` |
| V11 | An absent part gives no new `conflict` and no new `pass`. The exceptions are `log/`, a wrong extra part, and a limit: a smaller bundle can be read in full | the state of each code, `src/verdict.ts:11`, V8, D11, and D14 | `bundle.test.ts`: each file, line, optional field, hash of a proof, and folder, for each case of `bundle.json`, and for 120 random logs with a fixed seed. Not in the test: the cases of "The format of a file", and the cases that the test names. There the removal takes away a wrong extra part |
| V12 | A changed bit gives no verdict with each result a `pass` | V2, V4, V5, V7, V9, V10 together | `bundle.test.ts`: one bit of each byte of the smallest bundle with the three kinds of folder |
| V13 | Each read has a maximum, all reads together have one, each collection has a limit, and a wrong list does not make an error for each item | `readText`, `src/chain_folder.ts:74`, for each read. `src/bundle.ts:246` for the key folders, and `src/bundle.ts:154` for the values of the events. `src/predicates.ts:47` and `src/dsse.ts:30` for a list | `bundle.test.ts`: one past each limit. `predicates.test.ts`: the count of the errors of a wrong list |
| V14 | One page and 16 signatures at one time | `inQueue`, `src/chain_folder.ts:139`, the loop of `checkSignatures`, `src/dsse.ts:91`, and the loop over the pages, `src/chain_folder.ts:290` | `bundle.test.ts`: a host that counts, with two signatures on each record, and a measurement of the memory |
| V15 | No bundle makes the verifier throw. An error of the host is not a verdict | `src/bundle.ts:42`, `src/chain_folder.ts:166`: only a `TlogError` is a fact of the bundle | `bundle.test.ts` |
| V16 | The two implementations of Ed25519 give the same results | `trustedKey`, `src/public_key.ts:80` | `vectors.test.ts` with no Ed25519 in WebCrypto, and with a WebCrypto that throws for a signature of another length |
| V17 | No published vector changes, and the program makes `bundle.json` with no code of the kernel | `scripts/vectors/bundle.mjs` | `vector_generator.test.ts`, and a compare with the base for the proof |
| V18 | The bundle of the log service verifies | the full sequence | a check by hand of its example, for the proof. The next change brings a bundle that its code made, as a fixture |
| V19 | A conflict counts only when the log holds the leaves of its folder. The exceptions are `CHAIN_BROKEN` and `PROOF_WRONG` | `counted`, `src/verdict.ts:86` | `bundle.json`, "The steps": a false index, a wrong record, a false `close`, each with no proof. A wrong record with a wrong proof, and with a line of another version. `bundle.test.ts`: with a page above its maximum |
| V20 | Each rule has one owner: a case of `bundle.json`. For an input with no case, the code decides, and the input becomes a case. The prose explains | the program of the vectors and the review of a pull request | `bundle.json`: a case for each reading that a review found |

Access: the verifier reads only what the host gives, and the verdict holds no payload.

Copies: none. Nothing stays between two calls.

Concurrency: two calls share nothing. In one call, the signatures of one page run at one time, and the records of the page have their effect after them, in their order.

Questions for the user: none.

## Risks / Trade-offs

- [The verifier and the program of the vectors have the same wrong idea of a rule] → The reviewers read the README against the vectors. The log service can read them in another language.
- [A person removes `log/`, and a leaf after a `close` does not show] → The README says it. The next change says it in the verdict.
- [The limit of the bytes is too small for a real analysis] → 512 MiB hold 367,000 entries of 1.4 KB. At this limit the verifier needs 25 s and has a peak of 716 MB. A hostile bundle with the smallest lines has 1,790,000 of them, 13 s, and a peak of 1.4 GB. The probe itself has 305 MB of each of these peaks. A hostile bundle with the largest wrong lists takes 46 s, with a peak of 519 MB. The reason `LIMIT` is never an accusation.
