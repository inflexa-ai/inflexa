# Design

## Context

See proposal.md for the motivation. Sources, each pinned:

- DSSE v1.0.2: `protocol.md` and `envelope.md` at `secure-systems-lab/dsse` tag `v1.0.2` (`44090131`).
- in-toto attestation v1.2.0 (`df02077b`): `README.md`, `envelope.md`, `statement.md`, and `digest_set.md` of `spec/v1`.
- RFC 4648 (base64), RFC 6962 section 2.1 (leaf hash), RFC 8032 (Ed25519), RFC 8259 (JSON).

A probe of the default libraries (Go 1.27.1, Bun) shows where the two languages already differ:

| Input | Go | TypeScript |
| --- | --- | --- |
| `{"payloadType":"a","PAYLOADTYPE":"b"}` | `encoding/json` gives `b` | `JSON.parse` gives `a` |
| `"payload": null` | empty string, no error | `null` |
| `aG\nk=` | accepted, also with `Strict()` | accepted, also with strict `fromBase64` |
| `aGl=` (pad bits not zero) | accepted, refused with `Strict()` | accepted by `atob`, refused by strict `fromBase64` |
| A record that starts with a byte order mark | kept | `TextDecoder` drops it |
| `9007199254740993`, `0x10`, `1e3` | exact, error, error | rounded, 16, 1000 |

Each row becomes a vector.

## Goals / Non-Goals

**Goals:** one set of files that is the contract; each value derivable by a reader from the named rule, with no Inflexa code.

**Non-Goals:** codec code in `src/`; the content of the predicates; the key id format (a `keyid` in the vectors is an opaque label); the tree, the note, and the proofs (the `tlog` package owns them).

## Decisions

1. **Values from standard tools, not from an implementation of the format.** The inputs and the texts are written by hand from the rules. The SHA-256 of Python and the Ed25519 of `openssl` give the digests and the signatures. Then two programs that share no code (Go standard library, TypeScript) compute each value again. The TypeScript one is the test of this package. The alternative, a generator in the repository, makes its own output the contract.
2. **JSON, one file for each format.** Both languages read JSON with no dependency. Bytes are lowercase hex in a field that ends in `Hex`. Text that a rule defines as text (a record, an envelope) is a JSON string whose UTF-8 bytes are the value.
3. **The Go side copies the files from one commit.** No Go module, tag, package, or script is added to this repository. The alternative, a nested Go module with an `embed` package, adds a release surface for two files.
4. **Each negative vector is wrong in one way only.** An envelope with a bad encoding still has a signature that is valid for the decoded payload. Thus a reader that misses the rule accepts the input, and the test fails for the right reason. Some inputs cannot obey each other rule: a required field that is absent or `null` at the top of the envelope, text that no parser reads, a record with too few lines, and the index `-2`. For these, the compare of the reason is the only control.
5. **`vectors/README.md` owns each format rule.** The spec and this file name a rule and do not state it. A rule with two texts changes in one of them only. The alternative, the rules in the spec, does not go with the files that the Go side copies.
6. **The coverage has an end.** The vectors cover the rules of the README that a test with fixed inputs can show. The README lists the other rules, and it lists each open input with the owner of the decision if there is one.

## Format rules that the source text leaves open

These choices are preliminary until the approval of the pull request. After it, the vectors freeze them.

The README states each rule. This table gives the reason of each choice.

| # | Rule in the README | Reason |
| --- | --- | --- |
| F1 | Lines | The C2SP text formats end each line in the same way. A record then needs no special case for its last line. |
| F2 | Subject key | Raw bytes and exact text need no second convention for the case or the form of an id. |
| F3 | Numbers | Each integer up to the limit is exact in a JavaScript number. |
| F4 | Kind, the form | A released reader must still read a log that has a new kind, and its verifier then reports that leaf as not checked. A closed set in a shipped reader cannot be opened later. The rule of the writer and the rule of the log service close the set on the other side. They bind later changes. |
| F5 | Fields that agree | One leaf alone then shows the contradiction, with no other leaf. |
| F6 | Hashes | One value has one record. |
| F7 | base64 | RFC 4648 settles the padding and the alphabet. It lets a decoder refuse pad bits that are not zero, and one payload then has one text in each alphabet. |
| F8 | keyid | DSSE calls it a hint. It can select a key, but it cannot make a signature valid. |
| F9 | payloadType | One media type for each entry. The predicate type gives the difference. |
| F10 | JSON text, the byte order mark | RFC 8259 section 8.1 permits the two results. Go refuses it, and `TextDecoder` drops it. |
| F11 | keyid, `null` | The two languages differ by default. A `null` then has one result in each field of the envelope. |
| F12 | Open input: signatures on which verifiers differ | `@noble/curves` clears the cofactor. Go, Node, and Bun do not. Node refuses an R that is the identity point. Go, Bun, and `@noble/curves` accept it. A vector would freeze a rule that a supported verifier breaks. |
| F13 | Kind, the maximum | A record then has a maximum size, far below the 65,535 bytes of a C2SP tile entry. |

The subject id of a `key`, an `operator`, and an `install-head` leaf is not defined yet.

## Responsibility map

"Enforced by" names the line of the test reader. The rules bind the vectors, not product code. The README states the text of each format rule.

| # | Rule | Enforced by | Test | Findings |
| --- | --- | --- | --- | --- |
| R1 | Each vector names its rule in a pinned source. | `src/test/vectors.test.ts:14` | each vector has a `rule` | V9, C4 |
| R2 | Each positive vector holds each intermediate value, and each one agrees with a computation from the inputs. | `src/test/vectors.test.ts:223` | recompute PAE, digest, commitment, record, leaf hash | V11, S16, C21, T2, C27 |
| R3 | Each negative vector gives a reason, and is wrong in that one way only. | `src/test/vectors.test.ts:232` | the refusal reason is compared, not only the refusal | V1, V10, C1, S7, C23, T1 |
| R4 | PAE, DSSE v1.0.2. | `src/test/vectors.test.ts:102` | a `payloadType` and a payload with characters outside ASCII | |
| R5 | The signature, DSSE v1.0.2. | `src/test/vectors.test.ts:151` | valid; untrusted key, changed payload, a signature over another type, a signature over the payload with no PAE, and `S + L` refused | V15, S6 |
| R6 | JSON text: the field names. | `src/test/vectors.test.ts:111` | other-case names beside the correct ones (accepted, and the vector holds the `predicateType` that the reader must take) and in place of them (refused) | V3, S4 |
| R7 | base64, and the malformed envelope. | `src/test/vectors.test.ts:105` | URL-safe accepted, also with a different alphabet in each field; pad bits, each whitespace character, no padding, mixed alphabet refused; a malformed signature before and after a valid one, with a trusted and an untrusted `keyid` | V2, C3, S2, S13 |
| R8 | keyid. | `src/test/vectors.test.ts:151` | absent, empty, `null`, the id of another trusted key, the id of no trusted key | V5, V7, S3, S14 |
| R9 | payloadType, and Statement. | `src/test/vectors.test.ts:116` | a correctly signed unsupported type, wrong `_type`, no subject, no digest or an empty one, no `predicateType`, a field of a wrong type or an array, text after the Statement, not UTF-8, a byte order mark | V6, C2, V4, S5, S8, W1, W2, C25, C26 |
| R10 | Lines, and Header. | `src/test/vectors.test.ts:183` | no final LF, extra line, CRLF, byte order mark, six lines, `leaf/v2` | V8 |
| R11 | Kind, Numbers, and Hashes. | `src/test/vectors.test.ts:176` | one refusal for each other spelling; the eight kinds; one unknown kind that is accepted and marked; uppercase, a space, an empty kind, a hyphen at each end, and 65 characters refused | V16, S9 |
| R12 | Fields that agree. | `src/test/vectors.test.ts:191` | one refusal for each contradiction | V1 |
| R13 | Chain, and Leaf hash. | `src/test/vectors.test.ts:199` | a chain of two subjects that interleave; a chain with a leaf of an unknown kind; refused chains of different records that are each well-formed and name real hashes: wrong hash, another subject, a hole, a fork, a second first leaf, an index that is not in the log yet | S1, V19 |
| R14 | Subject key and Commitment: the length of the random value. | `src/test/vectors.test.ts:162` | 31 and 33 bytes refused for the salt and for the nonce, where the 33-byte value gives the digest of a valid pair; an empty subject id refused | S10, S11, V12 |
| R15 | Commitment: the exact bytes. | `src/test/vectors.test.ts:168` | the same envelope with other whitespace gives another commitment | |
| R16 | JSON text: the envelope. | `src/test/vectors.test.ts:123` | text after it, not UTF-8, a byte order mark | V4, V14, S5, W3 |
| R17 | A published vector does not change. | the review of the pull request | none: the vectors are the reference | V17 |
| R18 | The README owns each format rule. | the review of the pull request | none: it is a rule for text | T4, W4 |
| R19 | The vectors cover the rules of the README that a test with fixed inputs can show, and the README lists the others. Each other input is in its list of open inputs. | the list in `vectors/README.md` | none: it is a rule for text | S3, S6, V15, C22, T3, T5, U1, X1, X2 |

Access: none, the files are public and static.

Copies:

| Copy | Key | Writer | Invalidation | Maximum staleness |
| --- | --- | --- | --- | --- |
| `testdata` of a Go consumer | one commit of this repository for all the files (C24) | the consumer, by hand | a new copy | no limit: a published vector does not change, thus an old copy lacks vectors but holds no wrong one |

Concurrency: none.

Questions for the user: the approval of F1 to F13, with the pull request.

## Risks / Trade-offs

- [A wrong vector freezes a wrong format] → two checks with no shared code, and published values where a source has them (the DSSE PAE example, the RFC 8032 keys).
- [The test holds a second reader of the formats until the codec exists] → the codec change points the test at the kernel functions and deletes that reader.
