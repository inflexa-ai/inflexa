# prov-log-codec Specification

## Purpose

Define how the kernel reads, writes, and signs the formats of the provenance log, which keys it trusts, and which log a test can use in place of the log service.

## Requirements

### Requirement: The kernel agrees with the shared vectors

The kernel MUST give the result of each vector in `prov-kernel/vectors`. For a vector that a reader refuses, the kernel MUST refuse the input and MUST give the reason of the vector.

#### Scenario: An accepted vector

- **WHEN** the kernel reads the input of an `accept` vector
- **THEN** each value that it gives equals the value in the vector

#### Scenario: A refused vector

- **WHEN** the kernel reads the input of a `refuse` vector
- **THEN** it refuses the input with the reason of the vector

### Requirement: The kernel writes only a leaf record that it reads

The writer of a leaf record MUST refuse a kind that is not known, and each value that the reader refuses. The next record of a subject MUST continue the chain of that subject.

#### Scenario: A kind that is not known

- **WHEN** a caller writes a record with a well-formed kind that is not known
- **THEN** the kernel gives the error `kind`, and the reader still accepts such a record and marks the kind as unknown

#### Scenario: The next leaf of a subject

- **WHEN** a caller asks for the record after the newest leaf of a subject, or for the first record of a subject
- **THEN** the chain check accepts the record after that leaf

#### Scenario: A leaf that does not continue the chain

- **WHEN** a record names another sequence number, another index, or another hash than the newest leaf of its subject
- **THEN** the chain check gives the error `chain`

#### Scenario: A leaf after a redact

- **WHEN** the newest leaf of a subject is a `redact`, and a record continues its chain
- **THEN** the chain check gives the error `chain`

#### Scenario: A redact as the first leaf

- **WHEN** the first record of a subject is a `redact`
- **THEN** the chain check gives the error `chain`, because a `redact` covers one or more leaves

#### Scenario: A leaf that is not after the newest leaf

- **WHEN** a record continues the chain, and its index in the log is not above the index of the newest leaf of its subject
- **THEN** the chain check gives the error `chain`

### Requirement: One value has one signed text

The envelope and its payload MUST each be equal to their canonical form (RFC 8785), with well-formed Unicode and at most 64 levels. The kernel MUST refuse each other text, and it MUST write only this text.

#### Scenario: Two values in one text

- **WHEN** an envelope or a payload has two fields of one name, or a number that a double does not hold
- **THEN** the kernel refuses it

#### Scenario: Another text of the same value

- **WHEN** a payload has the correct value and another order of the fields, a space, or another escape
- **THEN** the kernel refuses it with the reason `statement`

#### Scenario: Very deep nesting

- **WHEN** a text has 200,000 levels
- **THEN** the kernel refuses it and gives an error, not an exception

### Requirement: An entry is signed only when a reader accepts it

The kernel MUST sign a payload only when its own reader accepts it, and only when a parse of the text gives the value of the caller again. The envelope MUST name the key id of the signer. The bytes MUST NOT depend on the order in which the caller gives the fields, also in `delta`. The same rules apply to a head claim, which is not an entry.

#### Scenario: A signed entry opens

- **WHEN** a host signs an entry of any kind, and a reader opens the envelope with the public key of the host
- **THEN** the reader gets the kind and each value of the predicate back, and the key that signed

#### Scenario: A predicate with a wrong value

- **WHEN** a caller signs a predicate that has no necessary field, a field of a wrong form, or a field that the kind does not have
- **THEN** the kernel gives an error that names the field, and no signature is made

#### Scenario: A head claim with a wrong field

- **WHEN** a host signs a head claim that no reader accepts, for example one whose `leafIndex` is not less than its `treeSize`
- **THEN** the kernel gives an error that names the field, and no signature is made

#### Scenario: A value that has another JSON text, or none

- **WHEN** a caller gives a `delta` that has no JSON text, for example with a BigInt, or whose text changes in a parse, for example a raw number with too many digits
- **THEN** the kernel gives the error `json`, and no signature is made

#### Scenario: A payload above the maximum

- **WHEN** the payload of an entry is larger than the maximum
- **THEN** the kernel gives the error `size`, and the recorder can divide the event

### Requirement: A reader does not ignore what it does not know

The kernel MUST refuse a field that the envelope, the Statement, or the kind does not have. It MUST tell an unknown kind from a wrong record. The one exception is an `operator` record with an unknown type: the kernel MUST read it and MUST mark the type as unknown.

#### Scenario: An unknown field

- **WHEN** a correct entry has one more field, also with the name `__proto__`
- **THEN** the kernel refuses it

#### Scenario: A kind of a later version

- **WHEN** the predicate type is not the type of a known kind
- **THEN** the kernel gives the error `kind`

#### Scenario: An act of the operator that is not known

- **WHEN** an `operator` record has an origin and a well-formed type that is not known
- **THEN** the kernel gives the record with the mark, and the kernel does not write such a record

### Requirement: An envelope is trusted only under a trusted key

The kernel MUST give the content of an envelope only when a trusted key signed it. A signature MUST count only for the trusted key that its `keyid` names. When no trusted key signed it, the error MUST tell if the envelope names a trusted key.

#### Scenario: No signature of a trusted key

- **WHEN** an envelope has only signatures of keys that the caller does not trust
- **THEN** the kernel gives the error `signature` with the fact that no trusted key is named

#### Scenario: A wrong signature under a trusted key id

- **WHEN** an envelope names a trusted key, and the signature does not verify
- **THEN** the kernel gives the error `signature` with the fact that a trusted key is named

#### Scenario: Too many signatures

- **WHEN** an envelope has more signatures than the maximum
- **THEN** the kernel refuses it before it verifies one

#### Scenario: An envelope above the maximum

- **WHEN** an envelope is larger than the maximum
- **THEN** the kernel gives the error `size` before it reads the text

### Requirement: A weak or ambiguous public key is not a trusted key

The kernel MUST refuse a public key of small order, a public key that is not a point on the curve, and a public key whose text is not the one canonical text of its point, before the key can verify anything. This applies to a key of the trust file, a key in a predicate, and a trusted key of a reader.

#### Scenario: A forged signature for a key of small order

- **WHEN** a person makes a signature with no private key that the runtime accepts for a public key of small order
- **THEN** no reader can trust that key, thus no envelope opens under it

#### Scenario: A key that is not on the curve

- **WHEN** a predicate, a trust file, or a caller gives a public key whose bytes are not a point on the curve
- **THEN** the kernel refuses the key

#### Scenario: Two texts of one key

- **WHEN** a JWK holds the bytes of a key with padding, with pad bits that are not zero, or with a `y` that is not below 2^255 - 19
- **THEN** the kernel refuses the key

### Requirement: One key has one key id

The key id MUST be the JWK thumbprint URI of the key (RFC 9278, SHA-256). It MUST NOT depend on the order or on the extra members of the JWK.

#### Scenario: The published example

- **WHEN** the kernel computes the key id of the key in RFC 8037 appendix A
- **THEN** the thumbprint equals the value in appendix A.3

### Requirement: A predicate gives its leaf subject

For each kind, the kernel MUST give the subject id of the leaf from the signed predicate, or tell that the predicate names the subject key.

#### Scenario: The bind and the revoke of one key

- **WHEN** one key gets a `bind` and later a `revoke`
- **THEN** the two leaves have one subject id, thus the chain of the key holds the two

#### Scenario: A key, a log, and an analysis

- **WHEN** a reader compares the subject ids of an analysis, a key, and a log
- **THEN** no two of them are equal, because each one has the prefix of its type

### Requirement: The trust file gives the verifier keys of each log

The kernel MUST make the verifier key of a log from the origin of the log and a key of the trust file, with the origin as the key name. It MUST give the status of the key with it. It MUST refuse a trust file that it cannot read in full.

#### Scenario: Two origins and one key

- **WHEN** a reader asks for the keys of two origins from a trust file with one key
- **THEN** each origin has one verifier key, the key name is the origin, and the two are different

#### Scenario: A checkpoint of a log

- **WHEN** the key of the trust file signed a checkpoint of an origin
- **THEN** the checkpoint opens with the verifier keys of that origin, and not with the verifier keys of another origin

#### Scenario: A status that is not known

- **WHEN** a key in the trust file has a status that the reader does not know
- **THEN** the reader refuses the trust file

### Requirement: An in-memory log takes the place of the log service in a test

The package MUST have an in-memory log that gives the leaves of the analysis and the tree back. It MUST have the bounds and the identity rule of the append route of the log service, and its refusal codes for an entry and for a request. The answer of an append and of a read MUST give the leaf hash of each leaf. It MUST NOT be in the front door of the package.

#### Scenario: A retry

- **WHEN** a test appends the entry of an event that the log holds, and each field of the predicate except `writer` is equal
- **THEN** the log gives the first result, marks it as a duplicate, and adds no leaf

#### Scenario: Other content for one event

- **WHEN** a test appends an entry with the event id of a stored event and another value in a field of the predicate except `writer`, for example another `order` or `scope`, or another count of parts
- **THEN** the log refuses the request with `event_conflict`, and a `gap` with that event id gets a leaf

#### Scenario: The leaf hash for a snapshot

- **WHEN** a test appends an entry
- **THEN** the answer has the leaf hash of its leaf, thus the test can write a `snapshot` through that leaf

#### Scenario: An entry that a reader refuses

- **WHEN** another writer signs a payload that the reader of the kernel refuses
- **THEN** the in-memory log refuses it with `bad_entry`

#### Scenario: One refused entry

- **WHEN** one entry of a request is refused
- **THEN** no entry of the request gets a leaf, and the error names the index of the entry

#### Scenario: Two appends at one time

- **WHEN** a test starts two appends and waits for the two
- **THEN** each leaf has its own index, and the chain of each analysis is correct

#### Scenario: The tree

- **WHEN** a test computes the root from the leaf records that the log gives
- **THEN** it equals the root from the stored hashes of the log

### Requirement: The log code runs in a browser

No module of the kernel MUST import a `node:` module, also the in-memory log.

#### Scenario: The built package

- **WHEN** the package is built
- **THEN** no built module names a `node:` module

### Requirement: A leaf record is read from its bytes

The kernel MUST give a reader that takes the bytes of a leaf record. The reader MUST accept only the bytes that the log commits. For each other input it MUST give the reason that a reader of bytes gives, with no rule for the decoder.

#### Scenario: A byte order mark

- **WHEN** the bytes of a correct record start with a byte order mark
- **THEN** the reader refuses them with the reason `header`

#### Scenario: Bytes that are not UTF-8

- **WHEN** one line of a correct record has a byte that is not UTF-8
- **THEN** the reader refuses the record with the reason of that line

### Requirement: The kernel knows a replay

The kernel MUST read and write an `operator` record of the type `replay`. It MUST refuse a record of that type with a wrong field, or with a first leaf after the last leaf.

#### Scenario: A correct replay

- **WHEN** a host signs a `replay` with a UTC time and with a first leaf that is not after the last leaf
- **THEN** the reader gives the record back and marks the type as known

#### Scenario: The first leaf is after the last leaf

- **WHEN** a `replay` has a first leaf after its last leaf
- **THEN** the reader and the writer refuse it

### Requirement: A trusted key works without Ed25519 in WebCrypto

A trusted key MUST verify a signature also in a runtime whose WebCrypto has no Ed25519. For each envelope whose result the format gives, the result MUST be the same as with WebCrypto.

#### Scenario: A browser with no Ed25519

- **WHEN** WebCrypto refuses the algorithm Ed25519
- **THEN** each envelope of the vectors gives the same result as in a runtime that has it

### Requirement: The result of each signature is visible

A reader of an envelope MUST be able to tell a wrong signature of a known key from a signature of an unknown key, for each signature of the envelope.

#### Scenario: One signature is wrong and one is unknown

- **WHEN** an envelope has a wrong signature of a known key and a signature that names an unknown key, and a caller asks for the result of each signature
- **THEN** the first result is a wrong signature of a known key, and the second one is a signature of an unknown key
