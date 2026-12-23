# Design

## Context

`vectors/README.md` owns each format rule. This file gives the reason of each new rule, and the responsibility map of this change. See `proposal.md` for the motivation.

Probes of the real code, before the design:

| Question | Result |
| --- | --- |
| Does the kernel of today read a bundle that the codec of the log service made? | Yes. For an example of 8 leaves with the three kinds of chain folder, each signature, commitment, chain, subject key, inclusion proof, head claim, and consistency proof agrees. |
| Does the saved program of the vectors give the committed files? | Yes for `predicates.json`, `keys.json`, and `dsse.json`. `leaf-record.json` also, but only from an older output of itself. |
| Does a published vector use the operator type `import`? | Yes: six accepted vectors use it as the type that a reader does not know. |
| What does a reader of bytes (Go) say about a leaf record with a byte that is not UTF-8? | The reason of the line with that byte. It has no reason for the decoder. |

## Goals / Non-Goals

**Goals:** one text from which the log service writes a bundle and the kernel reads it. One source for each vector.

**Non-Goals:** the verifier, the relations between the parts of a bundle, the reader of the head claim, the vectors of a bundle (`vectors/bundle.json`), and the text for an auditor. They are in the next two changes. No limit on the count of the leaves: the verifier measures it first.

## Decisions

**D1. The head claim is an entry that is not a leaf.** It uses the envelope and the Statement as they are, thus no second signed format exists. Its predicate type is outside the six kinds, thus each reader of an entry refuses it today with the reason `kind`. The alternative, a seventh leaf kind, makes the log grow with each export, and the claim then names a tree that does not hold it.

**D2. A chain folder has one form.** The analysis, each signer key, and the log have the same files. Thus the writer and the reader have one path for the three. Each folder has its own head claim, thus a revoke that the bundle does not show makes the claim of that key name a later leaf.

**D3. The history starts at the first leaf.** Each leaf holds the count and the hash of the leaf before it, thus a start after the first leaf always shows. The alternative, a snapshot and the entries after it, is not sufficient for the fold: a run can continue after a snapshot.

**D4. A line can have no payload.** After an erasure, the envelope and the nonce are gone, and the leaf stays. The version 1 of the layout has the form now, although no writer makes it yet. Without it, the erasure needs a version 2.

**D5. The relations between the parts come with the verifier.** This change has the rules that a writer must obey, and no rule of a judgment: which two parts must agree, and what an absent part means. A verifier does its steps in an order, and each step uses the result of an earlier one. A table of relations with no code does not show that order, and two readers of it can give two results. Thus each relation comes with the code that runs it and with its vector. The log service only writes a bundle, thus it does not wait for them. The list "Open until the verifier" names each open relation, so that nobody reads its absence as a permission.

**D5a. The layout has the rules that make one reading possible.** Each key has exactly one folder. The numbers of the folders have no hole. The name of a history file is the `subjectSeq` of its first line. The subject id of each folder is of one class. `policy.txt` is for other tools, and a verifier takes no fact from it, because the trust file is the only source of a key of the log.

**D6. The operator type is `replay`, not `import`.** Six published vectors use `import` as the unknown type. A known `import` changes them from accepted to refused, and a published vector does not change. Its fields are `time` (a UTC time), and `first` and `last` (counts, the indexes of the first and of the last leaf of the replay, the two included). The record has no count of analyses, because each reader of one analysis can read it.

**D7. The program of the vectors shares no code with the kernel.** It uses `node:crypto` and its own canonical form of a few lines. The alternative, the functions of the kernel, copies a defect of the kernel into the vectors, and the test then passes. Each file comes from nothing: the program reads no vector file. It is JavaScript, as `scripts/smoke.mjs` is, and a test runs it as a program.

**D8. `readLeafRecord` replaces each byte that is not UTF-8, and it keeps the byte order mark.** Each line of a record has only ASCII. Thus a replaced character is wrong in its line, and the line gives its own reason, as a reader of bytes does. The alternative, a decoder that fails, needs a reason that the format does not have.

**D9. New rows go to the end of each list.** The rows of today keep their place and their bytes, thus a compare of two versions shows each new row and nothing else.

## Responsibility map

| # | Rule | Enforced by | Test |
| --- | --- | --- | --- |
| M1 | No published vector changes or goes away | a new row goes to the end of its list (`scripts/vectors/predicates.mjs:367`) | a compare of the rows of the base with the rows of the head, for the proof of the pull request |
| M2 | The program makes each committed file except `fold.json`, byte for byte, and it reads no vector file | `scripts/vectors/generate.mjs:14` | `vector_generator.test.ts` |
| M3 | The program uses no code of the kernel, also not from an install cache | `scripts/vectors/lib.mjs:3` | `vector_generator.test.ts`: the program runs in a copy of its own directory |
| M4 | Each absent vector of the format review is there | `scripts/vectors/predicates.mjs:367`, `scripts/vectors/leaf_record.mjs:199`, `scripts/vectors/leaf_record.mjs:334` | `vectors.test.ts` |
| M5 | A leaf record from bytes: a byte order mark, and a byte that is not UTF-8 in each line, are refused with the reason of a reader of bytes | `src/leaf_record.ts:64` | `leaf_record.test.ts`, and the row with `recordHex` in `vectors.test.ts` |
| M6 | A `replay` with a wrong field is refused by the reader and by the writer | `src/predicates.ts:97` | `vectors.test.ts`, from the table of the fields |
| M7 | A head claim is not a leaf | the predicate type is not a known kind (`src/predicates.ts:140`) | `vectors.test.ts` |
| M8 | The README and the bundle of the log service agree | `vectors/README.md`, "The head claim" and "The bundle" | a check of the example bundle against the text of each file, for the proof of the pull request |
| M9 | No name of a review and no internal name comes into the repository | the review | a search over the diff |
| M10 | Each relation with no code is in the list of the open relations, and no other text of the README gives its result | `vectors/README.md`, "Open until the verifier" | the review. The next change moves each line of the list to a rule with a vector |
| M11 | A new row in a list changes no other vector, also not through a counter | `firstNonce` in `scripts/vectors/leaf_record.mjs` | a compare of the file before and after one more chain, for the proof of the pull request |

There is no copy of state, no access rule, and no concurrent operation in this change.

## Risks / Trade-offs

- [The head claim and the bundle have a rule before they have a vector] → The README lists them under the rules with no vector. The next change brings the vectors and removes that line.
- [The verifier can find that the layout needs a change] → The kernel reads each file of an example that the codec of the log service made. No service writes a bundle yet.
- [The first `order` of a scope is a new rule for each recorder] → No recorder of the log exists yet, thus no log breaks the rule.
- [The program and the tests can have the same wrong idea of a rule] → The log service reads the same vectors in another language.
