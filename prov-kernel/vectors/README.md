# The vectors of the provenance log formats

These files are the contract between the implementations of the provenance log formats. The TypeScript code and the Go code must pass the same vectors. This file is the only source of each format rule. Each other document points to it.

| File | Content |
| --- | --- |
| `dsse.json` | The DSSE envelope of a log entry |
| `predicates.json` | The payload of an entry: the Statement and the predicate of each kind |
| `keys.json` | The public keys |
| `leaf-record.json` | The leaf record that the log commits |
| `fold.json` | The document of an analysis, from its entries |

A published vector does not change. A change of a format gets a new version and new vectors. The review of a pull request is the control of this rule.

## The text

The envelope and the payload are each JSON text in its canonical form: RFC 8785, the JSON Canonicalization Scheme. A reader makes the canonical form of the value, and it refuses a text that is not equal to it. Thus one value has one text, and two readers cannot see two values in one text.

- The rule refuses two fields of one name, another order of the fields, white space, a byte order mark, another escape, and another form of a number.
- It refuses a number that a double does not hold, for example 2^53 + 1. A canonical number is the shortest text that gives the same double.
- The text is UTF-8. A string is well-formed Unicode: an escape such as `\ud800` alone is refused. RFC 8785 demands this, but some code for it does not do the check.
- **Maximum depth.** A text has at most 64 levels of objects and arrays. The outermost object is level 1. A `delta` starts at level 3 of its payload.
- A field name is exact: a name in another case is another field.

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
- **Bytes.** A reader that decodes the bytes keeps a byte order mark, thus the first line is then wrong. A byte that is not UTF-8 is a wrong character of its line, and it has the reason of that line.
- **Header.** The first line is the exact text above. A different format gets a different first line.
- **Kind.** A word of the letters `a` to `z` and hyphens. The first and the last character is a letter. The maximum length is 64 characters.
  - The known kinds are `entry`, `snapshot`, `gap`, `key`, `redact`, and `operator`.
  - A reader accepts a kind that it does not know, and it marks the kind as unknown. Thus an old reader can read a log that has a new kind.
  - A writer writes only a known kind. The log service refuses an entry whose kind does not match its predicate.
- **Subject key.** `SHA-256(tag || salt || subject id)`. The tag is `inflexa.ai/prov/subject/v1` and one line feed. The salt is 32 raw bytes. The subject id is its exact UTF-8 bytes, with no change of the case or of the Unicode normal form. An empty subject id is not permitted. Text that is not well-formed Unicode has no UTF-8 bytes, thus it is not a subject id.
  - The salt is a random value from a secure generator. All leaves of one subject have the same salt. The salt is not in the leaf.
  - The subject id of each kind is in "The subject id of a leaf".
- **Numbers.** `subjectSeq` is the count of the earlier leaves of the subject. `prevLeafIndex` is the index of the last of these leaves in the log, or `-1`. A number is a decimal with the digits `0` to `9` and no leading zero. The maximum is 2^53 - 1.
- **Hashes.** SHA-256 as 64 lowercase hex digits. `prevLeafHash` is the leaf hash of the leaf at `prevLeafIndex`, or 64 zeros.
- **Fields that agree.** For the first leaf of a subject, `subjectSeq` is `0`, `prevLeafIndex` is `-1`, and `prevLeafHash` is 64 zeros. No other leaf has one of these values. `subjectSeq` is not more than `prevLeafIndex + 1`.
- **Commitment.** `SHA-256(tag || nonce || envelope)`. The tag is `inflexa.ai/prov/commitment/v1` and one line feed. The nonce is 32 raw bytes. The envelope is the exact bytes of the DSSE envelope.
  - The nonce is a new random value from a secure generator for each envelope. The nonce is not in the leaf. The salts and the nonces of the vectors are for tests only.
- **The two tags.** No tag is the start of the other, and a leaf hash starts with the byte 0. Thus a value of one of these hashes is not a value of another one.
- **Chain.** Each leaf names the last earlier leaf of its subject: `subjectSeq` is one more than in that leaf, `prevLeafIndex` is its index, and `prevLeafHash` is its leaf hash. A reader of a full log makes sure of this for each leaf.
  - A `redact` is the last leaf of its chain, and it is not the first one. A reader refuses a leaf after a `redact`, and also a second `redact`.
- **Leaf hash.** `SHA-256(0x00 || record)`, from RFC 6962 section 2.1.

## The envelope

An entry is a DSSE v1.0.2 JSON envelope around an in-toto Statement v1. The signature algorithm is Ed25519 (RFC 8032). Where DSSE gives a choice, the profile has these rules:

- **Fields.** The envelope has `payload`, `payloadType`, and `signatures`. A signature has `keyid` and `sig`. Each field is necessary, and no other field is permitted. A `null` is refused. The envelope obeys the rules of "The text".
- **base64.** Only the standard alphabet. The padding is necessary, the pad bits are zero, and no other character is permitted. DSSE lets a reader accept the URL-safe alphabet also. This profile does not, thus one content has one text.
- **keyid.** The key id of the key that signed. Refer to "The keys". It is not empty. A signature counts only for the trusted key with that id. If no trusted key has that id, the reader skips the signature. One valid signature of a trusted key is sufficient.
- **payloadType.** Only `application/vnd.in-toto+json`.
- **Limits.** An envelope has a maximum of 1.5 MiB and of 8 signatures. The payload has a maximum of 1 MiB before base64. A reader refuses more.
- **Order of the steps.** A reader reads the full envelope, then it does the checks of the signatures, and then it reads the payload. A malformed envelope is refused also when one of its signatures is valid. Thus a reader decodes each signature before it stops at a valid one.

A signature covers the payload and the payload type only. Each person who moves an envelope can add a signature that no trusted key made. The log commits the exact bytes of the envelope.

## The Statement

The payload is an in-toto Statement v1. It obeys the rules of "The text". It has these four fields, and no other field:

- `_type` is `https://in-toto.io/Statement/v1`.
- `subject` is an array with one object. The object has a `name`, which is a *text*, and a `digest` with the one field `sha256`, which is a *hash*.
  - A writer gives the kind as the `name`. The `sha256` is the field `sha256` of the predicate, or the SHA-256 of the canonical text of the predicate if there is no such field.
  - A reader takes no fact from `subject`, and it does not compare the values.
- `predicateType` is a string. It gives the kind.
- `predicate` is an object.

**Kind.** The predicate type is `https://inflexa.ai/prov/<kind>/v1`, with a known kind. A reader does not guess the kind of another predicate type: it gives the reason `kind`. Thus a reader can tell a record that it does not know from a record that is wrong.

## The predicates

| Kind | Who signs it |
| --- | --- |
| `entry`, `snapshot`, `gap` | a recorder |
| `key`, `redact`, `operator` | the operator of the log |

A valid signature does not show that its key can sign the kind. The caller of a reader compares the keys that signed with this table.

These rules apply to each predicate, and to each object in it that has a table or a list of fields here:

- **No other field.** A reader and a writer refuse a field that the kind does not have. A field of another `action` or of another `type` is such a field. A new field needs a new version of the kind, for example `https://inflexa.ai/prov/entry/v2`. An old reader then says that it does not know the record. The one exception is an `operator` with an unknown type.
- A field with a `?` can be absent. A `null` is not an absent field, and it is refused.
- A *count* is an integer from 0 to 2^53 - 1. A *hash* is a SHA-256 as 64 lowercase hex digits.
- A *text* has 1 to 256 bytes of UTF-8 and no control character (the Unicode category Cc: U+0000 to U+001F, and U+007F to U+009F).
- A *reason* is a word of 1 to 64 lowercase letters and hyphens, as a kind is. Its first and its last character is a letter. The set of the reasons is open.
- An *origin* is the first line of the checkpoints of a log. It has 1 to 255 printable ASCII characters (U+0021 to U+007E) and no `+`. A correct origin does not show that a log is trusted: the trust file decides that.
- A *public key* is a JWK with the members `kty` = `OKP`, `crv` = `Ed25519`, and `x`, and with no other member. Refer to "The keys".

`entry`: one event of an analysis, or one part of it.

| Field | Value |
| --- | --- |
| `origin` | the origin of the log |
| `analysisId` | a UUID: 8, 4, 4, 4, and 12 lowercase hex digits with a hyphen between two groups. Each version and each variant is correct |
| `eventId` | a text from durable state. A retry makes the same value |
| `scope` | a text: the run or the chat session of the event |
| `order` | a count: the place of the event in its scope. The first event of a scope has `0`, and each next one has one more. The parts of one event have one `order`. If a number has no entry, a `gap` names it |
| `part`? | `i/n` in decimal with no leading zero, `1` <= `i` <= `n`, and `2` <= `n` <= `999`. An event with one part has no `part`, thus `1/1` is refused |
| `writer`? | a text: the recorder that wrote the entry, for a diagnosis only |
| `delta` | an object: one PROV-JSON chunk. A reader of the entry does not do a check of the PROV-JSON |

`snapshot`: the digest of a document that is the fold of the log up to one leaf.

| Field | Value |
| --- | --- |
| `origin`, `analysisId`, `eventId` | as in `entry` |
| `sha256` | a hash: the exact bytes of the document |
| `throughSeq` | a count: the `subjectSeq` of the last leaf that the document holds |
| `throughLeafHash` | a hash: the leaf hash of that leaf. Thus the signature of the snapshot covers the chain to that leaf |
| `fold` | a text: the name of the fold version |
| `dialect` | a text: the version of the PROV dialect |
| `transform` | `none` or `deidentify` |

`gap`: events that the recorder did not record.

| Field | Value |
| --- | --- |
| `origin`, `analysisId` | as in `entry` |
| `eventId` | the `eventId` of the event, for a gap about one event. A gap about more events has its own, from durable state |
| `reason` | a reason, for example `replay-differs` or `too-large` |
| `eventIds`? | an array of one or more texts, each one different: the lost events. If it has one text, that text is the `eventId` of the gap. If it has more, none of them is the `eventId` of the gap |
| `count`? | a count of 1 or more: the number of the lost events. A gap has `eventIds` or `count`, and not the two |
| `scope`? | as in `entry` |
| `orders`? | an array of one or more counts, each one different: the `order` numbers of `scope` that have no entry because of this loss, at most one for each lost event. It needs `scope` |

`key`: a key of an author starts or stops.

| Field | Value |
| --- | --- |
| `action` | `bind` or `revoke` |
| `publicKey` | a public key. The key id is not a field: a reader computes it |
| `role` | only for `bind`: `cortex` or `cli` |
| `owner`? | only for `bind`: a hash, the salted reference to the owner. Each `bind` of one key has the same `role` and the same `owner` |
| `reason` | only for `revoke`: a reason. `compromise` means that another person can have the key |
| `untrusted`? | only for `revoke`: `{"origin", "fromLeaf"}`, an origin and a count. In that log, nobody must trust a record of this key at the index `fromLeaf` or after it. For `compromise` with no `untrusted`, no record of this key is trusted |

A `key` predicate with no `untrusted` names no log, thus one envelope serves each log of an environment.

An `untrusted` that names another log has in this log the effect of an absent `untrusted`. This rule is for each `reason`. Thus for `compromise`, no record of the key in this log is trusted.

A `bind` after a `revoke` of the same key has no effect. A new start needs a new key.

`redact`: the payloads of one analysis go away.

| Field | Value |
| --- | --- |
| `origin` | the origin of the log |
| `subjectKey` | a hash: the subject key of the leaves. The predicate does not hold the subject id, because the id goes away also |
| `throughSeq` | a count: the `subjectSeq` of the last leaf before the `redact` |
| `throughLeafHash` | a hash: the leaf hash of that leaf |
| `reason` | a reason |

A `redact` covers each earlier leaf of its chain, and it is the last leaf of the chain. Thus `throughSeq` is the `subjectSeq` of its own leaf minus 1, and `throughLeafHash` is the `prevLeafHash` of its own leaf. Refer to "Open until the verifier". After a `redact`, a new record of that analysis is not possible.

`operator`: an act of the operator of the log. Each one has `origin`, and `type` gives the other fields. `type` is a word, as a kind is.

| `type` | Fields |
| --- | --- |
| `recovery` | `restoredTo` (a UTC time), `sizeBefore` and `sizeAfter` (counts: the size before and after the replay), `incident` (a text) |
| `incident` | `incident` (a text) |
| `rotation` | `publicKey`: the next key of the log |
| `close` | `lost`? : `{"first", "last"}`, two counts, `first` <= `last`: the indexes in the log of the first and of the last leaf that nobody can recover |
| `successor` | `retired`: `{"origin", "size", "root"}`, an origin, a count, and a hash: the log that this log replaces |
| `replay` | `time` (a UTC time), `first` and `last` (counts, `first` <= `last`): indexes in the log. Each `entry` from the leaf `first` to the leaf `last` is a replay of an older document, made at that time. A writer appends the record after the leaf `last` |

A `close` is the last leaf of its log.

A *UTC time* is `YYYY-MM-DDThh:mm:ss`, then a point and one or more digits if there is a part of a second, then `Z`. The date must exist. The hour is `00` to `23`, the minute is `00` to `59`, and the second is `00` to `59`, thus a leap second is refused.

**An unknown type.** A reader accepts an `operator` with a `type` that is not in the table, and it marks the type as unknown. Then it does a check of `origin`, of the form of `type`, and of "The text", and of no other field. Thus an old reader can read a log that has a new act of the operator. A known type with a wrong field is refused, not marked. A writer writes only a known type.

### The subject id of a leaf

| Kind | The subject id |
| --- | --- |
| `entry`, `snapshot`, `gap` | `analysis:<analysisId>` |
| `redact` | the subject id of the leaves that it covers. The predicate holds their subject key only |
| `key` | `key:<key id>`, with the key id of `publicKey` |
| `operator` | `log:<origin>` |

The log service appends the `redact` leaf before it removes the salt of the subject, because it cannot compute the subject key after that.

Thus the leaves about one analysis, one key, or the log itself are one chain. The prefix keeps the ids of two kinds of subject apart.

### One record for each event

This section is for the kinds `entry`, `snapshot`, and `gap`. The log holds one leaf for each analysis, kind, `eventId`, and part. The other kinds have no `eventId`, thus the operator of the log decides if a record is there already.

- Two records are the same when the canonical texts of their predicates are equal after the field `writer` goes away. Thus the same `eventId` with another `order` or `scope` is another content. The values must depend on the event only.
- The `subject` of the Statement has no effect.
- A log does not compare the `order` or the `scope` of two parts of one event. The writer gives each part the same values.
- An event with another content, or with another count of parts, is a conflict. The recorder then writes a `gap`. A `gap` that is a conflict is in the log already.

## The fold

The fold makes one PROV-JSON document from the records of the kind `entry` of one analysis. This section is the version `inflexa.ai/prov/fold/v1`, which is the value of `fold` in a `snapshot`. A change of the bytes gets a new version, and a reader keeps each version.

The document depends on the set of the entries only. The place of an entry in the log has no effect. An entry that is there two times has no effect. The field `part` has no effect, thus the parts of an event give the document of the undivided delta.

- **The document.** The text of the document obeys RFC 8785. It has a section for each section of the deltas with a record. It always has the section `prefix`, which is the prefix table.
- **The prefix table.** `inflexa` is `https://inflexa.ai/prov#`. It has no other prefix.
- **The order.** The key of an entry is (`scope`, `order`, `eventId`). `order` is a number. Text is compared by its UTF-16 code units, as RFC 8785 compares two names.
- **A record.** The records with one id in one section are one record. An id with an array has one record for each object of the array.
- **One value.** These attributes have one value: `inflexa:status`, `inflexa:durationMs`, and the formal attributes of PROV-JSON. The value is that of the entry with the greatest key. For `prov:startTime`, it is that of the entry with the smallest key. If the keys are equal, the value with the greatest canonical text stays, and for `prov:startTime` the smallest. An array is one value here.
  - The formal attributes are `prov:` and one of these names: `activity`, `agent`, `alternate1`, `alternate2`, `bundle`, `collection`, `delegate`, `endTime`, `ender`, `entity`, `generalEntity`, `generatedEntity`, `generation`, `influencee`, `influencer`, `informant`, `informed`, `plan`, `responsible`, `specificEntity`, `startTime`, `starter`, `time`, `trigger`, `usage`, `usedEntity`.
- **Each other attribute.** It has a list of values, and a value that is not an array is a list of one. An empty list is no attribute. If all the lists are equal, the list stays as it is, with its order and its duplicates. Else the list is the union with no duplicate, sorted by the canonical text of the values. A list of one is written as its value.
- **Relations with no name.** A record with an id that starts with `_:` has no name. Two such records of one section with equal attributes are one record. The new ids are `_:id1`, `_:id2`, and so on, with one count for the document. The count goes through the sections in the order of their names, and in each section through the canonical texts of the records in their order.
- **The report.** The fold names each attribute of "One value" for which the entries gave two or more values, with its section and its id.
- **The refusals.** The fold gives no document if a delta has one of these things: a section or a record that is not an object, a section `bundle`, a prefix that is not in the prefix table or that has another IRI, an `activity`, an `agent`, or an `entity` with an id that starts with `_:`, a formal attribute with a value that starts with `_:`, or an attribute with an array in its array. Such an array and a list of one have the same text. A delta that is too deep for a payload is refused also. One delta is sufficient to decide this. Thus a writer finds it before the signature, and it does not sign such a delta.
- **A snapshot and a tail.** A reader can start from the document of a snapshot and add the later entries. If such an entry gives another value to an attribute of "One value" that the snapshot has, the reader needs the entries from the first leaf. The snapshot does not hold the key of its value. This occurs for each run that resumes after the snapshot. The report of a fold that starts from a snapshot names only what the later entries amended.
  - A reader accepts the text of a snapshot if the fold of that text, as one delta without the limits of an entry, is the same text. This does not show that a history of entries exists for the text. Thus the reader first does the check of the signature and of the `sha256`.

**The division.** A delta above 1 MiB less 4 KiB becomes the parts of one event. The records go in the order of their sections and their ids into a part until the next record has no room. A record has room if the canonical text of the part has 1 MiB less 4 KiB or less. Each part has the section `prefix` of the delta, and an empty section is in no part. All records of one id are in one part. If one part is sufficient, the event has no `part`. The parts depend on the delta only, thus a retry gives the same parts.

## The keys

- **Key id.** The `keyid` of an Inflexa key is its JWK thumbprint URI (RFC 9278 with SHA-256, and RFC 8037 for the members): `urn:ietf:params:oauth:jwk-thumbprint:sha-256:<thumbprint>`.
- **Members.** A reader needs `kty`, `crv`, and `x`. In a predicate, no other member is permitted. In each other place, a reader ignores the other members.
- **Text of `x`.** `x` is the base64url of the 32 bytes with no padding, and its pad bits are zero.
- **Point.** The 32 bytes are the canonical encoding of a point on the curve, as RFC 8032 section 5.1.3 demands. Thus the `y` in these bytes is less than 2^255 - 19. One key has one text and one key id.
- **Small order.** A public key of small order is refused, in each encoding of its point. Each person can sign for such a key, and some runtimes accept the signature. A point that is the sum of a usual point and a point of small order is accepted, because only the holder of its private key can sign.

## The trust file

The trust file lists the log keys of one environment. A release of a verifier holds it. A verifier takes no other key for a checkpoint of the log service.

```json
{
  "format": "inflexa.ai/prov/trust/v1",
  "logKeys": [
    { "publicKey": { "kty": "OKP", "crv": "Ed25519", "x": "..." }, "status": "active", "since": "2026-12-22", "custody": "kms" }
  ]
}
```

- `logKeys` has one or more keys, the oldest one first. A key is in the list one time. A key does not leave the list.
- `status` is `active`, `retired`, `lost`, or `compromised`. `since` is the date of that status, as `YYYY-MM-DD`. It is a claim of the author of the file.
- `custody` is `kms` or `software`: where the private key is.
- A reader refuses a file that breaks a rule, or that has another `format`. It ignores a field that it does not know. The file is usual JSON, and the rules of "The text" do not apply. No signature covers it: its source is the release that holds it.
- **Verifier key.** The verifier key of a log is the signed-note key with the origin of the log as its name and the public key of the list. Thus each log has its own verifier key, and the list has no line for a log.
- The status is part of the result. A checkpoint under a `compromised` key is not sufficient alone.

## The head claim

A leaf cannot show that no later leaf of its subject exists. The head claim shows it. It says: in this tree, this leaf is the last leaf of this subject.

A head claim is an envelope with a Statement, and it obeys "The envelope" and "The Statement" with these values:

- The predicate type is `https://inflexa.ai/prov/head/v1`.
- A writer gives `head` as the `name` of the `subject`, and the digest of the canonical text of the predicate as its `sha256`. A reader takes no fact from the `subject`, as for each entry.
- A key of the log signs it. Thus its key is in the trust file.

A head claim is not a leaf, and `head` is not a kind of a leaf. A reader of an entry refuses it with the reason `kind`.

| Field | Value |
| --- | --- |
| `origin` | the origin of the log |
| `treeSize` | a count of 1 or more: the size of the tree |
| `rootHash` | a hash: the root of the tree of that size |
| `subjectKey` | a hash: the subject key of the subject |
| `subjectSeq` | a count: the `subjectSeq` of the last leaf of the subject. It is not more than `leafIndex` |
| `leafIndex` | a count: the index of that leaf. It is less than `treeSize` |
| `leafHash` | a hash: the leaf hash of that leaf |

No other field is permitted. The words *origin*, *count*, and *hash* have the meaning of "The predicates".

The claim is a statement of the operator of the log, and the checkpoint does not cover it. Only a read of the full log shows that it is correct.

## The bundle

A bundle is a set of files. With a trust file, it is sufficient for the verification of the history of one analysis, with no network. Its version is `inflexa.ai/prov/bundle/v1`, and that name fixes the format of each file.

### The files of a bundle

A **chain folder** holds all leaves of one subject below the size of the checkpoint. Each chain folder has the same form. A bundle has these chain folders:

- The root of the bundle: the analysis.
- `keys/<n>/`: a key with a valid signature on an `entry`, a `snapshot`, or a `gap` of the analysis. Each such key has exactly one folder. `<n>` counts from `0` with no hole, and the order of the keys has no meaning. A key with no leaf below the size of the checkpoint has no folder, because no head claim about it is possible. A key that only a removed envelope names has no folder.
- `log/`: the log itself, with its `operator` records. The folder is there when the log has such a leaf below the size of the checkpoint. A person can remove the folder. Thus its absence does not show that the log has no such record.

| File | Present | Content | Maximum |
| --- | --- | --- | --- |
| `manifest.json` | always | `{"format":"inflexa.ai/prov/bundle/v1"}` | 64 KiB |
| `checkpoint.txt` | always | the checkpoint of each proof and of each head claim: a signed note, in its exact bytes | 64 KiB |
| `policy.txt` | always | two lines for other tools: `log <verifier key>`, with a key that signed the checkpoint, and `quorum none`. A verifier takes no fact from this file | 64 KiB |
| `subject.json` | in each chain folder, but not after an erasure | `{"salt":"<salt>","subjectId":"<subject id>"}`. The salt is 64 lowercase hex digits. The subject id is `analysis:<analysisId>` in the root, `key:<key id>` in `keys/<n>/`, and `log:<origin>` in `log/` | 64 KiB |
| `history/<first>.jsonl` | in each chain folder | the leaves. Refer to "A line of the history" | 4 MiB |
| `head.tlog-proof` | in each chain folder | the inclusion proof of the last leaf, in the format `c2sp.org/tlog-proof@v1`. Its checkpoint has the bytes of `checkpoint.txt` | 64 KiB |
| `head.intoto.json` | in each chain folder | the head claim of the subject, for the tree of `checkpoint.txt` | 1.5 MiB |
| `document.prov.json` | when the newest `snapshot` of the history has a stored document that is not above the maximum | the exact bytes that the `sha256` of that `snapshot` names | 256 MiB |
| `consistency/<m>-<n>.txt` | when a person asks for it with a receipt | the consistency proof from the tree of the size `<m>` to the tree of the size `<n>` (RFC 6962 section 2.1.2), with 1 <= `<m>` <= `<n>`. One hash on each line, in standard base64 with padding. The file is empty when the sizes are equal | 64 KiB |

- **Text.** Each JSON text, and each line of a history, obeys "The text". `document.prov.json` is the exception: its bytes are the bytes of the recorder.
- **The end of a file.** A line feed ends each line of `policy.txt`, of a history, and of a consistency proof. A file with one JSON text has no line feed at its end. `document.prov.json` is the exception: a writer adds no byte to it and removes none.
- **Numbers in a name.** `<m>`, `<n>`, and the `<n>` of a key folder are decimals with no leading zero. `<first>` has 12 digits, with leading zeros.
- **The document can be older than the head.** `document.prov.json` holds the leaves through the `throughSeq` of its `snapshot`. The history can continue after that leaf.
- **The two sizes of a consistency proof.** One is the size of the receipt, and the other is the size of the checkpoint. A receipt can be older or newer than the checkpoint. The log service writes the file only for a receipt that is not newer.
- **An extra line.** A writer puts no `extra` line into a `tlog-proof`. A reader takes no fact from one.
- **Another file.** A reader ignores a file that this section does not name.
- **The container.** A bundle can be a ZIP file with the method deflate. Each name is in ASCII, and it comes one time. The ZIP file has no entry for a folder. The sizes of a file can come after its data, and Zip64 is only for a file that is too large without it.

### A line of the history

A history starts at the first leaf of its subject, and it has no hole. `<first>` is the `subjectSeq` of the first line of the file. Each file has one or more lines, and the next file continues with the next leaf. A line is an object with these fields, and with no other field:

| Field | Value |
| --- | --- |
| `leaf` | the exact text of the leaf record, with its last line feed |
| `leafIndex` | a count: the index of the leaf in the log |
| `subjectSeq` | a count: the `subjectSeq` of the leaf record |
| `envelope`? | the exact text of the envelope |
| `nonce`? | the nonce as 64 lowercase hex digits |

- No leaf record holds its own index. The `prevLeafIndex` of the next leaf names it, and the inclusion proof shows it for the last leaf.
- **A payload that an erasure removed.** The line has no `envelope` and no `nonce`. The two are absent together. The salt of the subject goes away also, thus that chain folder has no `subject.json`.

## The files

The program `scripts/vectors/generate.mjs` makes each JSON file of this directory from nothing, except `fold.json`. It does not use the code of the kernel. A test compares its output with the files. The deltas of `fold.json` come from the events of the kernel, thus this program cannot make them. A new vector goes to the end of its list.

- A field with a name that ends in `Hex` holds bytes as lowercase hex.
- `envelope`, `payload`, and `record` are JSON strings. Their UTF-8 bytes are the input. A vector with an input that is not UTF-8 has `envelopeHex`, `payloadHex`, or `recordHex` in its place.
- `rule` names the source of the rule. A name with no RFC and no specification is a section or a rule of this file.
- An `accept` vector holds the inputs and each intermediate value.
- A `refuse` vector holds an input that a reader must refuse, and the `reason`.
- A name such as `snapshot, throughSeq: a fraction` gives the kind, the field, and the form of the value. Each field has a vector for each wrong form of its type.

`dsse.json`:

- `keys`: the test keys of RFC 8032, each with its key id. Ed25519 is deterministic, thus a writer can make each `sig` again from the seed. `trustedKeys`, `signedBy`, and `keyid` hold key ids.
- `pae`: the bytes that a signer signs.
- `accept` and `refuse`: envelopes, with the keys that the reader trusts. `signedBy` is the set of the trusted keys with a valid signature. A test of the vectors collects each one. Other code can stop at the first valid signature. The step does not read the payload, thus some payloads are not a Statement.

`predicates.json`:

- `accept`: payloads, each with its `kind`, with `typeKnown` (false only for an `operator` with an unknown type), and with the subject id of its leaf. The subject id is `null` for a `redact`.
- `refuse`: payloads with one wrong thing. `field` is the path of the wrong field, and it is absent when more than one field is wrong. An implementation does not have to give it.
- `retries`: two payloads for one log, one after the other. The `result` is `same` (no new leaf), `conflict`, or `new` (a second leaf).

`keys.json`: public keys, each with its bytes and its key id. The only reason is `public-key`.

`fold.json`:

- `accept`: the entries of one analysis in one order of arrival, with the fields that the fold reads. `document` is the text, `sha256` is the digest of its UTF-8 bytes, and `amended` is the report. Each other order of the entries gives the same document.
- `refuse`: a delta with one wrong thing, and its path.
- `history`: a snapshot, and later entries that need the entries from the first leaf.

`leaf-record.json`:

- `subjectKeys` and `commitments`: the two salted digests.
- `chains`: full logs from index 0. A `refuse` vector holds only the records. Each record is correct alone.
  - The envelopes hold correct Statements, except that of the kind `witness-note`, which no reader knows. `key-1` of `dsse.json` signs each `key`, `redact`, and `operator`, and `key-2` signs each other envelope.
- `records`: single records. `kindKnown` is false for a kind that the reader accepts and marks as unknown.

An implementation can use its own error codes. Its test must map each code to a reason and compare the two, because some inputs break more than one rule. A reader does the checks in the order of this table, and it gives the first reason that applies.

| Input | Reason | The input breaks |
| --- | --- | --- |
| Envelope | `size` | the limit of the envelope |
| | `envelope` | "The text", or the fields, or the limit of the signatures |
| | `base64` | the base64 of the payload or of a signature |
| | `size` | the limit of the payload |
| | `signature` | the rule of one valid signature |
| | `payload-type` | the payload type |
| Payload | `statement` | "The text", or the fields of the Statement |
| | `kind` | the predicate type of a known kind |
| | `predicate` | a rule of the predicate |
| Public key | `public-key` | a rule of "The keys" |
| Record | `lines` | the count or the end of the lines |
| | `header` | the first line |
| | `kind` | the form of the kind |
| | `number` | the form or the limit of a number |
| | `hash` | the form of a hash |
| | `fields` | the rule of the fields that agree |
| Chain | `chain` | the rule of the chain |
| Subject key | `salt`, `subject-id` | the length of the salt, the empty id |
| Commitment | `nonce` | the length of the nonce |

### The rules with no vector

A test that passes does not show these rules. Each implementation needs its own test of the sizes:

- The maximum size of an envelope and of a payload.
- A text with very many levels, for example 200,000. A reader must refuse it and must not stop.
- The salt and the nonce come from a secure generator. The nonce is new for each envelope, and all leaves of one subject have the same salt.
- A subject id is well-formed Unicode.
- A writer writes only a known kind, and the log service refuses a leaf kind that does not match the predicate.
- If an input breaks two rules, a reader gives the first reason of the table.
- The caller of a reader compares the keys that signed with the kind.
- The rules of a `revoke`, and of a `bind` after it. These need the chain of the key.
- The first `order` of a scope, and each next one. These need the full history.
- The head claim and the bundle. The verifier (#1104) brings their vectors.
- The trust file.

### Open until the verifier

The verifier of a bundle (#1104) brings these relations between the parts of a log and of a bundle. Each one comes with a rule, a reason, and a vector. Until then, a reader of one record does not do a check of them. An open relation is not a permission: a writer must obey each rule of this file, also a rule that no reader examines.

- The checkpoint, its signatures, and the trust file.
- The kind of a leaf, and the kind of its envelope.
- The envelope and the nonce of a line, and the commitment of its leaf record.
- The `leafIndex` and the `subjectSeq` of a line, its leaf record, the next line, and the size of the checkpoint.
- The `<first>` of a file name, and the first line of that file.
- `subject.json`, and the subject key of the leaves.
- The subject key of a leaf, and the subject id of its predicate.
- The `origin` of a predicate, and the log that holds it.
- The `subjectKey`, the `throughSeq`, and the `throughLeafHash` of a `redact`, and its own leaf.
- A `redact` in the chain of a key, or in the chain of the log.
- The `throughSeq` and the `throughLeafHash` of a `snapshot`, and the leaf that they name. This includes a `snapshot` that names no earlier leaf.
- The key that can sign a `key`, a `redact`, or an `operator`, and the `bind` that a recorder needs before its first record.
- More than one signature on one record.
- The newest state of a signer key at the checkpoint.
- A second `bind` of one key with another `role` or `owner`.
- A `revoke` as the first leaf of a key.
- A second `revoke` of one key, for example first with the reason `retired` and then with `compromise`.
- The effect of a `revoke` with no `untrusted` and with another reason than `compromise`.
- Two leaves of one event, and an absent part of an event.
- Two parts of one event with another `scope`, `order`, or count of parts.
- Two events of one scope with one `order`, and an absent number that no `gap` names.
- A number in the `orders` of a `gap` that also has an `entry`.
- A leaf after a `close`, and a `replay` before a leaf that it names.
- A `recovery`, a `rotation`, or a `successor`, and the log.
- The head claim, the inclusion proof, and the last leaf of a chain folder.
- The status of the key that signed a head claim, for example `compromised`.
- A file, a line, or a payload that is absent from a bundle.
- A manifest of another version, a file that breaks its format or its maximum, and a folder that breaks the layout.
- `document.prov.json`, and the history.
- A receipt, and the checkpoint.

The verifier also says what a bundle cannot show, for example a leaf outside its chain, or a lost event after the last `order` of a scope.

### The open inputs

These inputs stay open: two correct readers can give different results.

- **Two fields of one name in a trust file.** Some JSON readers take the last value, some refuse the file, and some do not see the difference between two names in different cases. The author of a trust file must not write one.

- **An Ed25519 signature on which verifiers differ.** RFC 8032 section 5.1.7 permits an equation with the cofactor and one without it, and some verifiers refuse an R of small order. Only the holder of the key can make such a signature.

## The use from Go

Copy the JSON files from one commit of this repository into the `testdata` directory of the Go module, with no change. Write that commit in a file beside them.

- `jsontext.Value.Canonicalize` of `encoding/json/jsontext` makes the canonical form, and it refuses two fields of one name and a surrogate alone. It has a limit of 10,000 levels. Thus the reader counts the levels with a `jsontext.Decoder`.
- `encoding/base64` ignores a line break, also in the strict mode.
- `crypto/ed25519` does not refuse a key of small order. `SetBytes` of `filippo.io/edwards25519` accepts an encoding that is not canonical. Compare the result of `Bytes` with the input.
