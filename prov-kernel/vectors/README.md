# The vectors of the provenance log formats

These files are the contract between the implementations of the provenance log formats. The TypeScript code and the Go code must pass the same vectors. This file is the only source of each format rule. Each other document points to it.

| File | Content |
| --- | --- |
| `dsse.json` | The DSSE envelope of a log entry |
| `leaf-record.json` | The leaf record that the log commits |

A published vector does not change. A change of a format gets a new version and new vectors. The review of a pull request is the control of this rule.

## The leaf record format

A leaf record is UTF-8 text. It has these lines in this order. One line feed (`0x0A`) ends each line, also the last line.

```
inflexa.ai/prov/leaf/v1
<kind>
<subjectKey>
<subjectSeq>
<prevLeafIndex>
<prevLeafHash>
<commitment>
```

- **Lines.** A record has these lines and no other line. Only a line feed ends a line. A carriage return is a character of its line.
- **Header.** The first line is the exact text above. A different format gets a different first line.
- **Kind.** A word of the letters `a` to `z` and hyphens. The first and the last character is a letter. The maximum length is 64 characters.
  - The known kinds are `entry`, `snapshot`, `gap`, `key`, `install-head`, `legacy`, `redact`, and `operator`.
  - A reader accepts a kind that it does not know, and it marks the kind as unknown. Thus an old reader can read a log that has a new kind.
  - A writer writes only a known kind. The log service refuses an entry whose kind does not match its predicate.
- **Subject key.** `SHA-256(salt || subject id)`. The salt is 32 raw bytes. The subject id is its exact UTF-8 bytes, with no change of the case or of the Unicode normal form. An empty subject id is not permitted. Text that is not well-formed Unicode has no UTF-8 bytes, thus it is not a subject id.
  - The salt is a random value from a secure generator. All leaves of one subject have the same salt. The salt is not in the leaf.
  - The vectors use an analysis id. The subject id of a `key`, an `operator`, and an `install-head` leaf is not defined yet.
- **Numbers.** `subjectSeq` is the count of the earlier leaves of the subject. `prevLeafIndex` is the index of the last of these leaves in the log, or `-1`. A number is a decimal with the digits `0` to `9` and no leading zero. The maximum is 2^53 - 1.
- **Hashes.** SHA-256 as 64 lowercase hex digits. `prevLeafHash` is the leaf hash of the leaf at `prevLeafIndex`, or 64 zeros.
- **Fields that agree.** For the first leaf of a subject, `subjectSeq` is `0`, `prevLeafIndex` is `-1`, and `prevLeafHash` is 64 zeros. No other leaf has one of these values. `subjectSeq` is not more than `prevLeafIndex + 1`.
- **Commitment.** `SHA-256(nonce || envelope)`. The nonce is 32 raw bytes. The envelope is the exact bytes of the DSSE envelope.
  - The nonce is a new random value from a secure generator for each envelope. The nonce is not in the leaf. The salts and the nonces of the vectors are for tests only.
- **Chain.** Each leaf names the last earlier leaf of its subject: `subjectSeq` is one more than in that leaf, `prevLeafIndex` is its index, and `prevLeafHash` is its leaf hash. A reader of a full log makes sure of this for each leaf.
- **Leaf hash.** `SHA-256(0x00 || record)`, from RFC 6962 section 2.1.

## The DSSE profile

An entry is a DSSE v1.0.2 JSON envelope around an in-toto Statement v1. The signature algorithm is Ed25519 (RFC 8032). Where DSSE gives a choice, the profile has these rules:

- **base64.** A reader accepts the standard alphabet and the URL-safe alphabet. One text does not mix the two alphabets. The padding is necessary, the pad bits are zero, and no other character is permitted.
- **keyid.** One valid signature of a trusted key is sufficient. A `keyid` with a value selects each trusted key with that id. If no trusted key has that id, the reader skips the signature. If the `keyid` is absent or empty, the reader tries each trusted key. A `null` is not permitted.
- **payloadType.** Only `application/vnd.in-toto+json`.
- **JSON text.** The envelope and the Statement are UTF-8 with no byte order mark. A field name is exact: a name in another case is an unknown field. A reader ignores an unknown field.
- **Statement.** A reader does a check of these fields:
  - `_type` is `https://in-toto.io/Statement/v1`.
  - `subject` is an array of objects. The `digest` of each one is an object with one or more fields, and each value is a string. An empty `subject` and the encoding of a digest value are open inputs.
  - `predicateType` is a string. The reader compares it with the predicate types that it knows in a later step.
  - `predicate` is absent or an object. A `null` is an open input.

A malformed envelope is refused also when one of its signatures is valid. Thus a reader decodes each signature before it stops at a valid one. Malformed means one of these:

- text that is not JSON
- a field of the envelope (`payloadType`, `payload`, `signatures`, `keyid`, or `sig`) that is `null` or has another type
- `payloadType`, `payload`, `signatures`, or `sig` that is absent
- base64 that breaks a rule

### The open inputs

The vectors cover the rules of this file that a test with fixed inputs can show, and no other input. A test that passes does not show these rules:

- The salt and the nonce come from a secure generator. The nonce is new for each envelope, and all leaves of one subject have the same salt.
- A subject id is well-formed Unicode.
- A `keyid` selects each trusted key with that id. The names of the keys in the vectors are unique.
- A writer writes only a known kind, and the log service refuses a kind that does not match its predicate.

These inputs are open: two correct readers can give different results. A writer must not make them.

- **Two JSON fields with one name.** RFC 8259 does not define the result. The signature does not cover the text of the envelope, thus each person who moves an envelope can add such a field. The log service must refuse it before it commits the envelope.
- **An empty `subject`, or `"predicate": null`.** The in-toto specification does not define the result. The rules of the predicates will define it.
- **A digest value that does not have the encoding of its algorithm.** The in-toto specification defines the encoding for each algorithm, and the set of algorithms is open. The rules of the predicates will define the digest that they use.
- **Another field of the in-toto specification with a wrong type,** for example a `name` that is a number. This profile does not use the field. A decoder with a fixed type for it refuses the Statement, and another decoder ignores it.
- **An Ed25519 signature on which verifiers differ.** RFC 8032 section 5.1.7 permits an equation with the cofactor and one without it, and some verifiers refuse an R of small order. Only the holder of the key can make such a signature.
- **A trusted public key of small order.** Each person can sign for such a key. The rules of the trusted keys must refuse it.

## The files

- A field with a name that ends in `Hex` holds bytes as lowercase hex.
- `envelope` and `record` are JSON strings. Their UTF-8 bytes are the input. A vector with an envelope that is not UTF-8 has `envelopeHex` in place of `envelope`.
- `rule` names the source of the rule. `Leaf record format` and `Inflexa DSSE profile` are the sections above.
- An `accept` vector holds the inputs and each intermediate value.
- A `refuse` vector holds an input that a reader must refuse, and the `reason`.

`dsse.json`:

- `keys`: the test keys of RFC 8032. Ed25519 is deterministic, thus a writer can make each `sig` again from the seed. `trustedKeys`, `signedBy`, and `keyid` hold their names. The format of a real key id is not part of these vectors.
- `pae`: the bytes that a signer signs.
- `accept` and `refuse`: envelopes, with the keys that the reader trusts. `signedBy` is the set of the trusted keys with a valid signature. A test of the vectors collects each one. Other code can stop at the first valid signature, after it decodes each signature. `predicateType` is the value that the reader takes from the Statement.

`leaf-record.json`:

- `subjectKeys` and `commitments`: the two salted digests.
- `chains`: full logs from index 0. A `refuse` vector holds only the records. Each record is correct alone.
  - In the first `accept` vector, the leaves of two subjects interleave. The second one has a leaf of an unknown kind. `key-1` of `dsse.json` signs each envelope.
  - The envelopes have an example predicate, thus the kind does not match the predicate. These vectors are for the leaf layer only. The rule of a verifier for the kind and the predicate comes with the predicates.
- `records`: single records. `kindKnown` is false for a kind that the reader accepts and marks as unknown.

An implementation can use its own error codes. Its test must map each code to a reason and compare the two, because some inputs break more than one rule. A reader does the checks in the order of this table, and it gives the first reason that applies.

| Input | Reason | The input breaks |
| --- | --- | --- |
| Envelope | `envelope` | the JSON text, or the presence or the type of a field that the profile defines |
| | `base64` | the base64 of the payload or of a signature |
| | `signature` | the rule of one valid signature |
| | `payload-type` | the payload type |
| | `statement` | the Statement in the payload |
| Record | `lines` | the count or the end of the lines |
| | `header` | the first line |
| | `kind` | the form of the kind |
| | `number` | the form or the limit of a number |
| | `hash` | the form of a hash |
| | `fields` | the rule of the fields that agree |
| Chain | `chain` | the rule of the chain |
| Subject key | `salt`, `subject-id` | the length of the salt, the empty id |
| Commitment | `nonce` | the length of the nonce |

## The use from Go

Copy the two JSON files from one commit of this repository into the `testdata` directory of the Go module, with no change. Write that commit in a file beside them.

The standard library of Go does not obey these rules by default:

- When `encoding/json` decodes into a struct, it accepts a field name in another case. An absent field and a `null` give an empty string and no error.
- `encoding/json` replaces invalid UTF-8 with U+FFFD and gives no error.
- `encoding/base64` ignores a line break, also in the strict mode.
