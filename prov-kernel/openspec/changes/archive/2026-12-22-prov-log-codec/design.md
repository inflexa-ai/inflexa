# Design

## Context

`vectors/README.md` owns each format rule. This file gives the reason of each new rule and the shape of the code.

Probe of the real code (Node 24.24, Bun 1.4.2, `@inflexa-ai/tlog` at `e0c2cde5`):

| Question | Result |
| --- | --- |
| Can a person forge a signature for a trusted key of small order? | Yes in Bun: `R` = the identity and `S` = 0 verifies for 64 of 64 messages under the identity key, and for a part of the messages under each other small-order key. No in Node. |
| Does WebCrypto refuse a JWK `x` with padding, or with pad bits that are not zero? | No, in each runtime. Thus one key can have two texts and two key ids. |
| Can the present `ProvSigner` sign a PAE? | Yes. It decodes hex and signs the raw bytes, of each length. |
| Does tlog give base64 or a bare Ed25519 verification? | No. |
| Does a signature of a wrong length, or a key off the curve, cause an exception? | No. The verification gives `false`. |
| Do Node, Bun, and Go give one answer for "this text is canonical" (RFC 8785)? | Yes, for 70 texts by hand and 40,000 random texts. The three PROV documents of tsprov and the golden document keep each number, and they have one canonical SHA-256 in the three runtimes. |
| Does a strict zod object refuse each unknown field? | No: it drops an own field `__proto__` and gives no error. |

## Goals / Non-Goals

**Goals:** one implementation of each format in TypeScript, that the recorder, the CLI log, and the verifier share. One reader decides if a value is correct, and the writer uses that reader. The TypeScript code and the Go code give one answer for each input.

**Non-Goals:** the bundle verifier, the fold, the recorder, the storage, the removal of the chain hash, the fallback of Ed25519 for a runtime that has none (it comes with the verifier).

## Decisions

**D1. One rule for each signed text.** The envelope and the payload are each equal to their canonical form (RFC 8785), with at most 64 levels. `canonical.ts` has the rule in one function. It closes two fields of one name, lossy numbers, other number forms, white space, and the order of the fields. The alternative is a list of such rules, and each language must then hold each one. The cost: the names in `delta` get a sorted order. The order of names has no meaning in PROV-JSON.

**D2. The writer uses the reader.** `formatLeafRecord` makes the text and reads it with `parseLeafRecord`. `signStatement` makes the payload text, gives it to `readStatement`, and signs only what that accepts. `advanceHead` compares the record with the record that `nextLeafRecord` makes. Thus no second copy of a rule exists.

**D3. No field is ignored.** There is one strict schema for each kind. An unknown field is refused, and a new field needs a new version of the kind. An old reader then says that it does not know the record. If a reader ignores the field, it gives a wrong meaning and no error. The one exception is an `operator` with an unknown type: it is marked. `isWhole` compares the canonical text of the result of a schema with that of the input. For the envelope and the Statement, it is the only check. For a kind, the strict schema also gives the name of the field, but it does not see a field `__proto__`.

**D4. The present `ProvSigner` signs an entry.** No second signer interface. `sign` takes the PAE as hex, and `exportPublicKeyJwk` gives the key id. A PAE starts with `DSSEv1`, and an old signature covers 32 raw bytes, thus no old signature is valid for an entry.

**D5. A trusted key exists only after the check of the key.** `trustedKey(jwk)` refuses a key that is not canonical, that is not on the curve, or that has small order. The type `TrustedKey` has a mark that only `trustedKey` gives. The trust file and the predicates read a public key with the same schema. The check uses `@noble/curves`, which tlog brings already. The alternative, a table of the small-order points, does not find a point that is not on the curve.

**D6. The errors are the reasons of the vectors.** Each reader gives `{ type: <reason> }` in a `Result`. The error `signature` also has `keyNamed`: the log service divides this case into `key_unknown` and `bad_signature`, and a recorder keeps an entry only for the first one.

**D7. Two steps.** `openEnvelope` obeys the DSSE profile and gives the bytes of the payload. `readStatement` reads these bytes. `openStatement` does the two, and it is the call for a product. The two steps have separate vectors.

**D8. The in-memory log copies the append route of the log service, not its storage.** It takes the kinds of a recorder, and it has the bounds and the identity rule of the route, and its refusal codes for an entry and for a request. It has no code for the state of a log or of a key. Each check that can wait comes first. Then one synchronous block places the entries, thus two appends cannot interleave. It gives the stored hashes as a `HashReader`, and tlog makes a root or a proof from it.

**D9. The answer of the log holds the leaf hash.** A `snapshot` and a `redact` name the leaf hash of the last leaf that they cover. Thus the in-memory log gives `leafHash` for each result of an append and for each entry of a read.

### The reasons of the format

| Choice | Reason | Alternative |
| --- | --- | --- |
| Six kinds: `entry`, `snapshot`, `gap`, `key`, `redact`, `operator`. | Each one has a user in the design. A reader accepts and marks an unknown kind, thus a later kind is no break. | `legacy` and `install-head` now: nobody can test them. |
| A subject id has a type prefix. | The ids of an analysis, a key, and a log are then different for each value. | A rule for the start of an origin: each deployment then needs our domain. |
| The two salted hashes each have a tag. | A value of one cannot be a value of the other. | No tag: the lengths of the inputs are the only control. |
| A `snapshot` and a `redact` hold the leaf hash of the last leaf that they cover. | The signature then covers the full chain to that leaf. | The sequence number only: another chain with the same length has the same record. |
| A `redact` covers each earlier leaf, and it is the last leaf of its chain. | The unit of an erasure is one analysis. No leaf then has an absent payload with no declaration. | A list of leaves: it has no bound. |
| A `key` predicate has no key id. | The id is a function of the key. Two fields can disagree. | The two fields, and a compare. |
| A `revoke` for `compromise` with no `untrusted` means that no leaf of the key is trusted. | An absent field must not give trust. | The leaf after the revoke. |
| `keyid` is necessary. | One envelope then costs at most 8 verifications. | A reader tries each trusted key. |
| base64 has one alphabet. | One content has one text. No other tool writes our envelopes. | The two alphabets of DSSE. |
| `part` `1/1` is refused. | One event with one part has one content. | The two forms. |
| The `subject` of the Statement holds no fact for a reader. | in-toto needs the field, and the predicate holds the facts. | A compare of the digest in each reader. |

## Responsibility map

A path is under `src/`. `vectors` is `test/vectors.test.ts`, and the file with the cases is in parentheses. Another test is in the test file with the name of the module.

| # | Rule | Enforced by | Test | Findings |
| --- | --- | --- | --- | --- |
| R1 | The envelope and the payload are each equal to their canonical form, with well-formed Unicode and at most 64 levels. | `canonical.ts:16`, `canonical.ts:27` | vectors (dsse, predicates); 200,000 levels | |
| R2 | The writer signs only what the reader accepts, and only a value that a parse of its text gives again. | `predicates.ts:156`, `predicates.ts:170` | vectors: each correct predicate makes the round trip, and each wrong one is refused before the signer runs; toJSON, BigInt, a cycle, a raw number | |
| R3 | The envelope and a signature have each of their fields, and no other field. | `dsse.ts:25`, `dsse.ts:63` | vectors (dsse) | |
| R4 | A signature counts only for the trusted key that its `keyid` names. The content comes out only with one valid signature. | `dsse.ts:76` | vectors (dsse); the two values of `keyNamed` | |
| R5 | The limits: an envelope of 1.5 MiB, a payload of 1 MiB, 8 signatures. | `dsse.ts:60`, `dsse.ts:72`, `dsse.ts:28` | vectors (dsse) for the signatures; each size and one more byte | |
| R6 | One strict schema for each kind, for the reader and the writer. | `predicates.ts:56`, `predicates.ts:145` | vectors (predicates): one table gives each field each wrong form of its type, absent, null, and one more field | K45, K53, K56 |
| R7 | The predicate type gives the kind. A leaf of an unknown kind is read and marked. An entry of an unknown kind gives the error `kind`. | `predicates.ts:137`, `leaf_record.ts:60` | vectors (predicates, leaf-record) | |
| R7a | An `operator` with an unknown type is read and marked. A writer does not write one. | `predicates.ts:138`, `predicates.ts:171` | vectors (predicates); the writer refuses it | |
| R8 | A text has 1 to 256 bytes and no control character. A reason is a word. | `predicates.ts:19`, `predicates.ts:23` | vectors (predicates) | |
| R9 | An origin is 1 to 255 printable ASCII characters with no `+`. | `predicates.ts:28`, `trust_file.ts:46` | vectors (predicates); `logKeysOf` | |
| R10 | The subject id has the prefix of its type. | `predicates.ts:189` | vectors (predicates, leaf-record) | |
| R11 | The subject key and the commitment each have a tag. | `leaf_record.ts:91` | vectors (leaf-record), also equal bytes behind the two tags | |
| R12 | A leaf names the last leaf of its subject and has a higher index. A `redact` is the last leaf of its chain, and it is not the first one. | `leaf_record.ts:79` | vectors (leaf-record); an index that is equal, lower, or not an integer | K47 |
| R13 | A `snapshot` has `throughSeq` and `throughLeafHash`. | `predicates.ts:58` | vectors (predicates, leaf-record) | |
| R14 | A `redact` covers the full chain before it. | the fields: `predicates.ts:81`. The compare with the leaf: #1104 and the log service | vectors: the fields, and one chain that shows the relation. The README lists the compare as open | K46, K48 |
| R15 | A `gap` has `eventIds` or `count`, its own rules for `eventId`, and at most one order for each lost event. | `predicates.ts:59` | vectors (predicates) | |
| R16 | A public key is a canonical point on the curve and has no small order. One key has one text and one id. | `public_key.ts:17`, `public_key.ts:59` | vectors (keys); a forged signature for each small-order encoding, refused by `trustedKey`, the trust file, and a predicate | |
| R17 | A `bind` after a `revoke` of the same key has no effect. An `untrusted` that names another log has in this log the effect of an absent `untrusted`. | the README. The code is in #1104 and the log service, because it needs the chain of the key | none here | K49, K50 |
| R18 | For `entry`, `snapshot`, and `gap`: a retry is the same if the canonical predicate without `writer` is the same. | `memory_log.ts:93` | vectors (predicates, `retries`) | |
| R19 | The in-memory log gives the answer of the log service for each entry. A request is all or nothing. | `memory_log.ts:108` | each predicate vector through the log; bounds, codes, one refused entry of two, two appends at one time, the root and an inclusion proof | |
| R20 | A trust file is read in full or refused, and the name of a verifier key is the origin. | `trust_file.ts:10`, `trust_file.ts:45` | an unknown status, one key two times; a checkpoint opens for its origin only | K55 |
| R21 | The README owns each rule. Each rule has a vector or is in a list: the rules with no vector, the relations that are open until the verifier, or the open inputs. | review | none: it is a rule for text | K46, K48, K50, K54, K55 |
| R22 | `src/` imports no `node:` module, and no code of tlog is copied. | `test/browser-safety.test.ts:21` | the same | |

Access:

| Caller | Action | Answer |
| --- | --- | --- |
| A holder with no trusted key | read the content | `signature` |
| A recorder with a trusted key | append an `entry`, a `snapshot`, or a `gap` of its analysis | accepted |
| The same | name another log or another analysis | `wrong_target` |
| The same | append a `key`, a `redact`, or an `operator` | `bad_entry` |

Copies:

| Copy | Of | Writer | Staleness |
| --- | --- | --- | --- |
| The key id in a trusted key and in `keyid` | the public key | computed | none |
| `throughLeafHash` | the leaf hash of the log | the recorder, from the answer of an append or a read | none: it names one old leaf |
| The vectors in the repository of the log service | `prov-kernel/vectors` | a copy from one commit | until the next copy |
| The refusal codes in the in-memory log | the append route of the log service | this change, by hand | until a person changes the route |

Concurrency:

| Pair | Result |
| --- | --- |
| append, append of the in-memory log | each verifies its signatures first, then each places its entries in one synchronous block |
| append of one event two times | one leaf, and the second one is a duplicate |

Questions for the user: none is open. The approval of the pull request approves the format.

## Risks / Trade-offs

- [A later field needs a new version of its kind] → that is the purpose: an old reader must not give a wrong meaning.
- [The in-memory log and the log service differ] → the two run the same predicate vectors.
