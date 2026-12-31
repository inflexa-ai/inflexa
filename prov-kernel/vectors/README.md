# The vectors of the provenance log formats

These files are the contract between the implementations of the provenance log formats. The TypeScript code and the Go code must pass the same vectors. A vector decides each rule, then the code of this package decides, and this text only explains. If only the code decides an input, that input becomes a vector. Each other document points to this file.

| File | Content |
| --- | --- |
| `dsse.json` | The DSSE envelope of a log entry |
| `predicates.json` | The payload of an entry: the Statement and the predicate of each kind. It also has the head claims for a writer |
| `keys.json` | The public keys |
| `leaf-record.json` | The leaf record that the log commits |
| `fold.json` | The document of an analysis, from its entries |
| `bundle.json` | A proof bundle, and what a verifier says about it |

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

A record of a `delta` can say what the host left out. `inflexa:phiFilter` is the version of its filter, and `inflexa:leftOut` names each text that is not in the entry. The host applies the filter before the signature, thus a reader has no rule for the two: they are attributes as each other one. Refer to "The filter of the texts" in [`SPEC.md`](../SPEC.md).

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

A `redact` covers each earlier leaf of its chain, and it is the last leaf of the chain. Thus `throughSeq` is the `subjectSeq` of its own leaf minus 1, and `throughLeafHash` is the `prevLeafHash` of its own leaf. A verifier compares them: refer to "The records". After a `redact`, a new record of that analysis is not possible.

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

- **Text.** Each JSON text, and each line of a history, obeys "The text". `document.prov.json` is the exception: its bytes are the bytes of the recorder. The `fold` of its `snapshot` gives the form of that text.
- **The end of a file.** A line feed ends each line of `policy.txt`, of a history, and of a consistency proof. A file with one JSON text has no line feed at its end. `document.prov.json` is the exception: a writer adds no byte to it and removes none.
- **Numbers in a name.** `<m>`, `<n>`, and the `<n>` of a key folder are decimals with no leading zero. `<first>` has a minimum of 12 digits, with leading zeros.
- **The document can be older than the head.** `document.prov.json` holds the leaves through the `throughSeq` of its `snapshot`. The history can continue after that leaf.
- **The two sizes of a consistency proof.** One is the size of the receipt, and the other is the size of the checkpoint. A receipt can be older or newer than the checkpoint. The log service writes the file only for a receipt that is not newer.
- **An extra line.** A writer puts no `extra` line into a `tlog-proof`. A reader takes no fact from one.
- **Another file.** A reader ignores a file that this section does not name.
- **The container.** A bundle can be a ZIP file with the method deflate. Each name is in ASCII, and it comes one time. The ZIP file has no entry for a folder. The sizes of a file can come after its data, and Zip64 is only for an archive with a value that the usual fields cannot hold.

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

## The relations of a bundle

A reader of one record does no check of the relations between two parts. A verifier of a bundle does. It gives an independent result for each of these questions:

| Question | A `pass` says |
| --- | --- |
| Inclusion | The history shows the record of each leaf, and the log of the checkpoint holds it |
| Authorship | A key that the log binds at that place signed each record |
| Completeness | Each payload, each part of an event, and each `order` is there, or a `gap` declares it |
| Freshness | The last leaf of the history is the last one of the analysis at the size of the checkpoint |
| Bytes | The document is the fold of the history, and no `entry` comes after its last leaf |
| Receipts | Each checkpoint that the caller kept is of the history of this log. It can be older or newer than the checkpoint of the bundle |

A result has reasons, and each reason has a code. The code decides the state of the reason:

- `not checked`: a part is absent, or the verifier cannot read it or trust it. More evidence can make it a `pass`.
- `declared reset`: a record of the operator of the log explains why the log does not continue a receipt.
- `conflict`: two parts that are there do not agree. A damaged file or a wrong writer can also cause this. Thus a verifier names the place, and it accuses nobody.
- `fork`: keys of the log signed two trees of one size with two roots.

A question with no reason is a `pass`. Else its state is the worst state of its reasons: first `fork`, then `conflict`, then `declared reset`, then `not checked`. An absent part is never a `conflict`, because each person who moves a bundle can remove a file or a line.

A verifier confirms a bundle when each question is a `pass`. If the caller gives no receipt, `NO_RECEIPT` is the only reason that a confirmed bundle can have. The verifier then says that it compared no receipt.

### The steps

A verifier does the steps in this order. A step uses only the results of the steps before it. Thus no relation compares a part with a part that an earlier step refused.

1. **The version.** `manifest.json` has the exact text of "The files of a bundle". For each other text, and with no such file, inclusion has the reason `FORMAT_UNSUPPORTED`, and the verifier stops.
2. **The checkpoint.** It must have a good signature of a key of the trust file. Else inclusion has the reason of "The signatures", and the verifier stops. With no checkpoint file, that reason is `NO_CHECKPOINT`, which is `not checked`. No other part of the bundle then counts, because nothing shows that it is from a log.
   - If the verifier stops at one of these two steps, it compares no receipt, also not with another receipt. Thus no reason of the checkpoint goes to the receipts: they have `NEEDS_INCLUSION`, or `NO_RECEIPT` when the caller gives none.
3. **The key folders**, from `keys/0/` to the first number with no history. A key folder needs the trust file only.
4. **The folder `log/`.**
5. **The root**, with the keys that step 3 gave.
6. **The document**, but only when the root gives no reason to inclusion and has no `RECORD_UNKNOWN`. Else a record that names the document can be absent, and the fold ends at the wrong leaf. A reason of `log/` does not stop this step.
7. **The receipts.**
8. **The results.** First, each `conflict` of a folder with leaves that are not proven goes away. Then, if inclusion is not a `pass`, each other question with no reason gets `NEEDS_INCLUSION`, which is `not checked`. Without this rule, a new history that is in no log can pass. The receipts are the exception after step 2, because they need only the checkpoint.

The verifier reads each chain folder in one way: `subject.json`, then each line in its order, then the proof, then the head claim.

**Proven leaves.** The leaves of a folder are *proven* when its history files, "The chain", and "The proof" give no reason. Only then the log holds them. Each person can write other leaves, with a false index or a false record, and without this rule such a leaf accuses a signer or the operator. Thus in a folder with leaves that are not proven, the only conflicts that count are `CHAIN_BROKEN` and `PROOF_WRONG`. Each `not checked` stays.

The tables below give the question of a reason in the root. In the other folders, the question depends on the folder:

- `keys/<n>/`: each reason goes to authorship, if "The signer" gives `KEY_STATE_NOT_SHOWN` for this key to the signature that counts of a record. Else it has no effect.
- `log/`: each reason goes to inclusion.

### The format of a file

| Case | Reason | State | Question |
| --- | --- | --- | --- |
| A file, or a line of a history, is not in its format | `FILE_UNREADABLE` | `not checked` | that of the file |
| A file is above its maximum, or it needs more than a limit of the verifier permits | `LIMIT` | `not checked` | that of the file or of the limit |
| A leaf record has another first line than version 1 | `FORMAT_UNSUPPORTED` | `not checked` | inclusion |
| Two folders have a `key` record of one key with a good signature | `FILE_UNREADABLE` | `not checked` | authorship |

- The question of a head claim is freshness, that of `document.prov.json` is bytes, and that of a receipt and of a consistency proof is receipts. The question of each other file is inclusion.
- The verifier asks for a history file by its name, with the `subjectSeq` that comes next. If the first line of the file has another number, "The chain" gives the reason.
- A history file with a byte that is not UTF-8, with no line, or with no line feed at its end is not in its format. None of its lines counts.
- In each other history file, the lines before the first line that is not in its format count. The history of the folder ends there, because the place of the next leaf is then not known.
- If no line of a folder counts, the folder has no last leaf. The verifier then reads no proof and no head claim, and it gives no reason for them.
- Each verifier sets its own limits for the bytes of all files together, for the key folders, and for the memory. The question of too many key folders is authorship. If the leaves, the subjects of the folders, the keys, the events, and the records of the operator need too much memory, the questions are inclusion and completeness. A folder of a key that is above the limit also gives authorship. If the document needs too much, the question is bytes. The document needs a second read of the history, and the limit of the bytes applies to that read again.

### The signatures

The trust file is the only source of the keys of the log. Such a key signs the checkpoint, each head claim, and each `key`, `redact`, and `operator`. The key of an `entry`, a `snapshot`, or a `gap` comes only from a `key` record that a key of the trust file signed. No other text of a bundle gives a key. A key of the wrong source is a key that is not known.

| Signature | Reason | State |
| --- | --- | --- |
| It is of a known key, and it is valid. For a recorder, "The signer" then decides | | |
| It names a key that is not known, and the trust file must have it | `LOG_KEY_UNKNOWN` | `not checked` |
| It names a key that is not known, and a `bind` must give it | `SIGNER_NOT_BOUND` | `not checked` |
| It is of a checkpoint or of a head claim, and it names a key with the status `compromised`. It can be valid or not, because each person can hold that key | `LOG_KEY_COMPROMISED` | `not checked` |
| It names another known key, and it is not valid | `SIGNATURE_WRONG` | `conflict` |

- **The question.** The checkpoint goes to inclusion, a record goes to authorship, and a head claim goes to freshness.
- **More than one signature.** The mildest one counts, thus one good signature is sufficient. The state of a signature of a recorder includes the state of each reason in the folder of its key. If two have the same state, the first one in the envelope counts. A part with no signature has the reason of a key that is not known.
- **The note.** The note format refuses a checkpoint with a wrong signature of a known key, also when another signature is valid. Here a `compromised` key is not a known key. Its signature counts only when no other one names a known key, and it then gives `LOG_KEY_COMPROMISED`.
- **A `compromised` key** can sign a `key`, a `redact`, or an `operator`, because a good checkpoint covers these leaves. No checkpoint covers a head claim. The keys with the status `retired` and `lost` count.
- **A declaration needs a good signature.** A `bind`, a `revoke`, a `redact`, a `gap`, or a `close` with no good signature declares nothing. An `entry` with no good signature is still a leaf of the log, thus it counts in "The events".

### The chain

These relations use the leaf records and the numbers of the lines only. Thus an absent payload or an absent `subject.json` changes none of them. The question is inclusion.

| Relation | Rule | Reason | State |
| --- | --- | --- | --- |
| The folder, and its first history file | The file is there. Else the verifier reads no other file of the folder | `NO_HISTORY` | `not checked` |
| A leaf, and the leaf before it | The `subjectSeq` is not more than the next number. The first leaf has `0` | `LEAVES_ABSENT` | `not checked` |
| A leaf, and the leaf before it | "Chain" of the leaf record is true: the number, the index, the hash, and the place of a `redact` | `CHAIN_BROKEN` | `conflict` |
| A leaf, and its own index | `leafIndex` is more than `prevLeafIndex` | `CHAIN_BROKEN` | `conflict` |
| A line, and its leaf record | The two have one `subjectSeq` | `CHAIN_BROKEN` | `conflict` |
| Two leaves of one folder | They have one subject key | `CHAIN_BROKEN` | `conflict` |

- After an absent leaf, the next leaf has no leaf to agree with. The verifier takes the previous leaf that it names, and it continues.
- No leaf can be absent after a `redact`. Thus a leaf after a `redact` is always `CHAIN_BROKEN`.
- A reader of a full log gives the reason `chain` for an absent leaf, because it has each leaf.

### The subject

| Relation | Rule | Reason | State | Question |
| --- | --- | --- | --- | --- |
| A chain folder, and its `subject.json` | The file is there. An erasure removes it | `SUBJECT_ABSENT` | `not checked` | inclusion |
| The folder, and the form of the subject id | The root has `analysis:`, `keys/<n>/` has `key:`, and `log/` has `log:` with the origin of the checkpoint | `FILE_UNREADABLE` | `not checked` | inclusion |
| `subject.json`, and the subject key of the leaves | The salt and the subject id give the subject key | `LEAF_SUBJECT` | `conflict` | inclusion |
| `subject.json`, and the predicate of a record | The predicate gives the same subject id. A `redact` gives none | `LEAF_SUBJECT` | `conflict` | inclusion |

If one of the first two rows gives a reason, no later row applies.

### The proof

| Relation | Rule | Reason | State | Question |
| --- | --- | --- | --- | --- |
| The last leaf, and `head.tlog-proof` | The file is there. It has the index of that leaf, the bytes of `checkpoint.txt`, and the count of hashes for that index and that size | `NO_PROOF` | `not checked` | inclusion |
| The proof, and the root of the checkpoint | The leaf hash and the proof give the root | `PROOF_WRONG` | `conflict` | inclusion |

- One proof is sufficient for a chain. The last leaf holds the hash of the leaf before it, and so on to the first one.
- A proof with another count of hashes has an absent or an extra line. That is an absent proof, and not a wrong one.
- An index at or above the size of the checkpoint has no proof in that tree.

### The records

| Relation | Rule | Reason | State | Question |
| --- | --- | --- | --- | --- |
| The envelope and the nonce of a line, and its leaf record | They give the commitment | `COMMITMENT_WRONG` | `conflict` | inclusion |
| A leaf, and a correct head claim as its envelope | A head claim is never a leaf | `LEAF_KIND` | `conflict` | inclusion |
| A leaf, and its envelope with its payload | A reader accepts the two. Else it can be a record of a later version, or a record that breaks its format. The verifier does not know what the record says | `RECORD_UNKNOWN` | `not checked` | authorship, completeness, bytes |
| The kind of a leaf, and the predicate type of a known kind | The two are equal, also when the kind of the leaf is not known | `LEAF_KIND` | `conflict` | inclusion |
| A record, and its folder | The root has `entry`, `snapshot`, `gap`, and `redact`. `keys/<n>/` has `key`. `log/` has `operator` | `LEAF_KIND` | `conflict` | inclusion |
| The `origin` of a predicate, and the checkpoint | The two origins are equal. A `key` has none | `LEAF_ORIGIN` | `conflict` | inclusion |
| A `redact`, and its own leaf | `subjectKey` is that of the leaf, `throughSeq` is its `subjectSeq` minus 1, and `throughLeafHash` is its `prevLeafHash` | `REDACT_RANGE` | `conflict` | inclusion |
| A `snapshot`, and the leaf that it names | The leaf is before the `snapshot`, and its leaf hash is `throughLeafHash`. Thus a `snapshot` is never the first leaf | `SNAPSHOT_LEAF` | `conflict` | inclusion |
| A line with no payload | The line has its envelope | `PAYLOAD_ABSENT` | `not checked` | inclusion, authorship, completeness |
| A line with no payload, in a chain with a good `redact` | The operator of the log declared the erasure | `PAYLOAD_REMOVED_DECLARED` | `not checked` | inclusion, authorship, completeness |

- The rows through `LEAF_KIND` are steps: if one gives a reason, no later row and no signature of that line counts.
- The log commits a record and its leaf together. Thus the later rows apply also to a record with no good signature.
- A line with no payload gives a reason to inclusion also. Else a person can remove the payload of a record that does not agree with its leaf, and inclusion becomes a `pass`.
- If the leaf that a `snapshot` names is absent, "The chain" gives the reason `LEAVES_ABSENT`, and this table gives none.

### The log

| Relation | Rule | Reason | State | Question |
| --- | --- | --- | --- | --- |
| A `close`, and the checkpoint | The `close` is the last leaf: its index is the size of the checkpoint minus 1 | `LEAF_AFTER_CLOSE` | `conflict` | inclusion |
| A `replay`, and its own leaf | `last` is less than the index of the `replay` | `REPLAY_RANGE` | `conflict` | inclusion |
| A `recovery`, and its own leaf | `sizeAfter` is not more than the index of the `recovery`: the log had that size before the record | `RECOVERY_RANGE` | `conflict` | inclusion |

- A `rotation` gives no key. The trust file is the only source of the keys of the log, thus a signature of the new key counts only after a new release of the trust file.
- A `successor`, and a `close` with a `lost` range, have a relation with a receipt. Refer to "The receipts".
- A verifier names each `operator` record with a good signature, also one with an unknown type. For a `replay`, it gives the count of the `entry` leaves of the analysis in the range, also of a leaf with no payload. It gives no count when the log does not prove these leaves. They are an import of an older document, and this changes no result.
- An `operator` with an unknown type has no relation in this table. An `operator` of a later version is `RECORD_UNKNOWN`: it can say that the log is closed.
- An absent `log/` gives no reason. A person can remove the folder, and with it each reason that it gives, for example a leaf after a `close`. Thus a verifier must not say that the log has no `operator` record. It says that the bundle shows none.

### The signer

A recorder signed the record. These rows apply to each valid signature, and the question is authorship. The order of two leaves is the order of their indexes in the log.

| Relation | Rule | Reason | State |
| --- | --- | --- | --- |
| The key folder, and the record | No table of this section gives a reason in that folder. This includes the head claim of the folder | `KEY_STATE_NOT_SHOWN` | `not checked` |
| The first `bind`, and the record | The `bind` is before the record | `SIGNER_NOT_BOUND` | `not checked` |
| Two `bind` before the first `revoke` | They have the same `role` and the same `owner`. An absent `owner` is another value | `KEY_TWO_OWNERS` | `conflict` |
| A `revoke`, and the record | No `revoke` is before the record | `KEY_REVOKED` | `conflict` |
| A `revoke` with an `untrusted` for this log | The record is before the index `fromLeaf` | `KEY_COMPROMISE_WINDOW` | `not checked` |
| A `revoke` with the reason `compromise` and no `untrusted` for this log | No record of the key is trusted | `KEY_COMPROMISE_WINDOW` | `not checked` |

- The first `revoke` ends the key, and the smallest untrusted index counts.
- If the first row gives a reason, no later row applies. An absent leaf of the folder can be a `revoke`, and the later rows then compare the record with an old state.
- A `bind` after a `revoke` has no effect, also when the `revoke` is the first leaf of the key.
- Each `revoke` counts, also one after the record. Thus a `compromise` after a `retired` takes the trust from each record.
- A `revoke` with another reason and no `untrusted` for this log ends the key, and the earlier records stay good.
- `KEY_COMPROMISE_WINDOW` is not a conflict: the holder of the key can be the signer, and the record cannot show it.

### The events

The question is completeness. The rows apply to each `entry`, `snapshot`, and `gap` for which "The records" gives no `COMMITMENT_WRONG`, `RECORD_UNKNOWN`, or `LEAF_KIND`.

| Relation | Rule | Reason | State |
| --- | --- | --- | --- |
| Two leaves of one event | The log holds one leaf for each kind, `eventId`, and part. The part is the number `i` of `i/n`, and it is 1 when there is no `part` | `EVENT_TWICE` | `conflict` |
| A part of an event, and the first leaf of that event | They have one `scope`, one `order`, and one count of parts. An `entry` with no `part` has the count 1. This row does not apply to a leaf with `EVENT_TWICE` | `EVENT_PARTS_DIFFER` | `conflict` |
| Two `entry` events of one scope | They have two `order` values | `ORDER_TWICE` | `conflict` |
| An event, and its parts | Each part is there, by the count of the first leaf, or a `gap` names the event: in `eventIds`, or as the `eventId` of a `gap` with the `count` 1 | `PART_ABSENT` | `not checked` |
| The `order` values of a scope | The highest number is that of an `entry` or in the `orders` of a `gap`. Each number from `0` to it has an `entry`, or it is in the `orders` of a good `gap` of that scope | `ORDER_HOLE` | `not checked` |

- Each `entry` gives its own `scope` and `order` to `ORDER_TWICE` and `ORDER_HOLE`, also when another row gives a reason for it.
- A recorder can send a part or an `entry` after the export of the bundle. Thus an absent one is `not checked`.
- A `gap` with no good signature declares no number, but its numbers count for the highest one. Else a person can remove the head claim of its signer to hide a hole.
- A number can be in a `gap` and also have an `entry`, because the recorder can send the `entry` after the `gap`.

### The head claim of a folder

The question is freshness. The rows are steps: the first one that gives a reason is the last one. The order of the steps of "The envelope" applies: the envelope, then the signatures, then the payload. A claim that is not in its format has the reason `FILE_UNREADABLE` at that step.

| Relation | Rule | Reason | State |
| --- | --- | --- | --- |
| The folder, and its claim | `head.intoto.json` is there | `NO_HEAD_CLAIM` | `not checked` |
| The claim, and its signature | "The signatures" gives no reason | that reason | |
| The claim, and the checkpoint and the folder | The claim has the origin and the size of the checkpoint, and the subject key of the leaves. A claim about another tree or subject says nothing here | `NO_HEAD_CLAIM` | `not checked` |
| The claim, and the root of the checkpoint | The two roots are equal | `HEAD_CLAIM_WRONG` | `conflict` |
| The claim, and an earlier leaf | The claim does not name a leaf before the last one | `HEAD_CLAIM_WRONG` | `conflict` |
| The claim, and a later leaf, when the leaves are not proven | The claim names the last leaf. The later leaves are absent from the bundle | `LEAVES_ABSENT` | `not checked` |
| The claim, and a later leaf, when the leaves are proven | The claim names the last leaf. The proof shows that a writer made this bundle from an older history | `HEAD_NOT_NEWEST` | `conflict` |
| The claim, and the last leaf | They have one index and one leaf hash | `HEAD_CLAIM_WRONG` | `conflict` |

### The document

The question is bytes. The rows are steps: the first one that gives a reason is the last one.

A `snapshot` *names* the document when its `sha256` is the digest of the bytes of `document.prov.json`. If more than one names it, one with the transform `none` and a fold that the verifier has wins, and then the one with the highest `throughSeq`. A `snapshot` with no good signature also selects the last leaf. Else the removal of a key folder changes that leaf, and an absent part then gives a `conflict`. But nobody vouches for such a `snapshot`, thus it gives no `conflict` itself.

| Relation | Rule | Reason | State |
| --- | --- | --- | --- |
| The bundle, and its document | `document.prov.json` is there | `NO_DOCUMENT` | `not checked` |
| The document, and the transform of the `snapshot` that names it | The transform is `none`. The history cannot give a copy with no personal data | `TRANSFORMED_COPY` | `not checked` |
| The document, and the fold of the `snapshot` that names it | The verifier has that fold | `FOLD_VERSION_UNKNOWN` | `not checked` |
| Each `entry` through the last leaf of the document, and the fold | The fold accepts the delta | `FOLD_REFUSED` | `not checked` |
| The document, and a `snapshot` with no good signature that names it | The fold of each `entry` through `throughSeq` gives each byte of the document | `SNAPSHOT_NOT_SIGNED` | `not checked` |
| The document, and a `snapshot` with a good signature that names it | The fold of each `entry` through `throughSeq` gives each byte of the document | `SNAPSHOT_DIFFERS` | `conflict` |
| A document that no `snapshot` names, and the history, when completeness has a reason that is `not checked` | The fold of each `entry` of the history gives each byte of the document. Else the document can hold the event that is absent in the history | `HISTORY_NOT_COMPLETE` | `not checked` |
| A document that no `snapshot` names, and the history, when a `snapshot` of the history has a fold that the verifier does not have | The fold of each `entry` of the history gives each byte of the document. Else that other fold can be the one of the document | `FOLD_VERSION_UNKNOWN` | `not checked` |
| Each other document that no `snapshot` names, and the history | The fold of each `entry` of the history gives each byte of the document | `DOCUMENT_DIFFERS` | `conflict` |
| The document, and the later leaves | No `entry` is after the last leaf of the document. A `gap` or a `snapshot` changes nothing in it | `DOCUMENT_BEHIND_HEAD` | `not checked` |

- **The last leaf of the document** is the `throughSeq` of the `snapshot` that names it, or the last leaf of the history. An `entry` can be between a `snapshot` and the leaf that it names.
- Each `entry` through the last leaf of the document is in the fold, also one with no good signature. Authorship gives the reason of that signature.
- An absent event does not explain a `SNAPSHOT_DIFFERS`. The signer of the `snapshot` made the document from the leaves of the log, and an absent event is not one of them.
- A person can put another document into the bundle. The same rows apply to it.
- `DOCUMENT_DIFFERS` does not say that a person changed the document. It can be the document of another state, for example one with an event that a `gap` declares as lost.

### The receipts

A receipt is a checkpoint that the caller kept, in its exact bytes. The question is receipts, and each receipt gives its own reasons.

| Relation | Rule | Reason | State |
| --- | --- | --- | --- |
| A receipt, and its form | It is a signed note, and each signature of a known key is valid. A person or a mail program can cause damage to a receipt, thus a wrong signature says nothing about the log | `RECEIPT_UNREADABLE` | `not checked` |
| A receipt, and its signature | "The signatures" gives no reason, as for `checkpoint.txt` | that reason | `not checked` |
| Two signed notes with one origin and one size: the checkpoint and a receipt, or two receipts | They have one root | `TWO_ROOTS` | `fork` |
| A receipt, and the origin of the checkpoint | The two origins are equal, or a `successor` names the origin of the receipt | `RECEIPT_OTHER_LOG` | `not checked` |
| A receipt of another log, and the `successor` that names it | The `retired` tree of the `successor` has another size, or it has the root of the receipt | `SUCCESSOR_ROOT` | `conflict` |
| A receipt of another log, and the log of the checkpoint | A `successor` never shows that this log continues the other one | `DECLARED_SUCCESSOR` | `declared reset` |
| The receipt, the checkpoint, and the consistency proof of the two sizes | The file is there, and it has the count of hashes for the two sizes | `NO_CONSISTENCY_PROOF` | `not checked` |
| The consistency proof, and the two roots | The proof connects the two roots | `CONSISTENCY_WRONG` | `conflict` |

- `TWO_ROOTS` does not stop the later rows. Each other row is a step: the first one that gives a reason is the last one.
- **A receipt of this log** has the origin of the checkpoint. It has the size and the root of the checkpoint, or the consistency proof connects the two trees. It gives no reason. If another receipt has its size and another root, only the other receipt gives a reason.
- A verifier reads each receipt before it compares the roots. Thus the order of the receipts changes no answer, when no limit stops a read. Near the limit of the bytes, the order decides which consistency proof the verifier can read, and the others give `LIMIT`.
- The last two rows apply when the origins are equal and the sizes are not. Two trees of one size need no proof. The empty tree has no consistency proof. Thus a receipt of the size 0 is `NO_CONSISTENCY_PROOF`, when the checkpoint has another size.
- The smaller tree can be the one of the receipt or the one of the checkpoint.
- **A declared loss.** A receipt is *lost* when a `close` has a `lost` range with the last leaf of the receipt: the leaf with the index of the size of the receipt minus 1. For a lost receipt that is not of this log, these reasons become `DECLARED_LOSS`, which is a `declared reset`:
  - Each reason of the consistency proof but `LIMIT`, also `CONSISTENCY_WRONG`. The correct proof of this log does not connect a lost tree. A verifier cannot know if the file or the tree is the cause. A limit of the verifier says nothing about the tree, thus `LIMIT` stays.
  - `TWO_ROOTS`, when the signed notes have two roots of this size in all, and the size is not more than that of the checkpoint. One of the two trees is then a lost one, and the other one can be of this log. This log has no tree above the size of its checkpoint, and a loss does not explain a third root. Thus these stay a `fork`. Only the root of a signed note counts: a verifier does not compute a root from a consistency proof.
- A receipt gives each code one time.
- **A declaration counts only in a proven `log/`.** Without it, or without a part of it that the declaration needs, two roots of one size are a `fork`, and a proof that does not connect a lost tree is a `conflict`. The records of the operator of another log are never in the bundle. In these cases, a verifier says beside the reason that the bundle does not show each record of the operator of that log, and that one can declare a loss. It does not say this beside another reason, or beside a `TWO_ROOTS` that no loss explains: a third root, a tree of the size 0, or a tree of this log above the size of its checkpoint. If one line is about more than one receipt, it says so when a loss can explain one of them. The operator can also close the log after the checkpoint. A bundle never shows that record, and a verifier does not name it. The operator makes the bundle, thus an absent record must not hide a fork.
- A receipt has the same maximum size as `checkpoint.txt`.

### What a bundle does not show

- **A leaf outside its chain.** The operator of the log can keep a record of the analysis outside the chain. Only a read of the full log finds it.
- **An event with no record.** If the last events of a scope are lost and no `gap` names them, no number is absent.
- **An `operator` record, when `log/` is absent.** The log can have one, and it can be one that changes a result.
- **A time.** The log proves an order. A time in a record is a statement of its writer.
- **The analysis that a person asked for.** A bundle names its log and its analysis. The caller compares the two with the ones that it expects.
- **Another history.** The operator of the log can sign two trees. Only a receipt that a person kept shows it.

## The files

The program `scripts/vectors/generate.mjs` makes each JSON file of this directory from nothing, except `fold.json`. It does not use the code of the kernel. A test compares its output with the files. `fold.json` has no source in the repository. A new vector goes to the end of its list.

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
- `headClaims`: correct head claims for a writer, each with its `payload`, and with the `envelope` that the key `keyid` of `dsse.json` makes. A writer that signs the predicate with the seed of that key gives each byte of the `envelope`. `bundle.json` has the wrong head claims.

`keys.json`: public keys, each with its bytes and its key id. The only reason is `public-key`.

`fold.json`:

- `accept`: the entries of one analysis in one order of arrival, with the fields that the fold reads. `document` is the text, `sha256` is the digest of its UTF-8 bytes, and `amended` is the report. Each other order of the entries gives the same document.
  - The fold does no check of the history. Thus some rows have a hole in `order`, a scope that does not start at `0`, or two events with one `order`.
- `refuse`: a delta with one wrong thing. A row has the `path` of that thing in place of a `reason`.
- `history`: a snapshot, and later entries that need the entries from the first leaf.

`bundle.json`:

- `trust`: the trust file of each case, if the case has no `trust` of its own.
- `base`: a good bundle with no document. It maps the path of each file to its text. The first case shows that each question about the history is a `pass`.
- `cases`: `change` maps a path to the text of that file, or to `null` for an absent file. Each other file is that of `base`. `receipts` has the text of each receipt of the caller, and it is absent when there is none. `results` has the state of each question and the set of its codes, sorted. The first cases have no result for bytes and receipts. A verifier can give more facts about a reason, for example its place.
  - Each case comes from a full log with a correct tree, or it changes one thing in the bundle of such a log. Thus only the thing that the name gives is wrong.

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
- The trust file.
- The division of a delta, and the depth of a delta.
- A fold that starts from a snapshot and that gives a document, or that refuses the text of the snapshot.
- The maximum size of each file of a bundle, and the limits of a verifier.
- A page of a history that comes again for each name. A verifier must stop.
- A file of a bundle with a byte that is not UTF-8.
- The files that a writer puts into a bundle, their names, and the ZIP file. A verifier asks for a file by its name, thus it does not see another file.
- The `leafIndex` of a line before an absent leaf. No part of the bundle shows it, and inclusion is `not checked` there.

### The open inputs

These inputs stay open: two correct readers can give different results.

- **Two fields of one name in a trust file.** Some JSON readers take the last value, some refuse the file, and some do not see the difference between two names in different cases. The author of a trust file must not write one.

- **An Ed25519 signature on which verifiers differ.** RFC 8032 section 5.1.7 permits an equation with the cofactor and one without it, and some verifiers refuse an R of small order. Only the holder of the key can make such a signature.

## The use from Go

Copy the JSON files from one commit of this repository into the `testdata` directory of the Go module, with no change. Write that commit in a file beside them.

- `jsontext.Value.Canonicalize` of `encoding/json/jsontext` makes the canonical form, and it refuses two fields of one name and a surrogate alone. It has a limit of 10,000 levels. Thus the reader counts the levels with a `jsontext.Decoder`.
- `encoding/base64` ignores a line break, also in the strict mode.
- `crypto/ed25519` does not refuse a key of small order. `SetBytes` of `filippo.io/edwards25519` accepts an encoding that is not canonical. Compare the result of `Bytes` with the input.
