# Spec Delta

## ADDED Requirements

### Requirement: A snapshot and a tail give the bytes of the whole history

A document that is serialized under `unified()` with `PROV_UNIFY_OPTIONS`,
loaded, and then continued SHALL serialize to the same bytes as a document that
received all the statements with no load between them. This SHALL hold at each
point of the history, also for a document with anonymous relations.

#### Scenario: The golden history is cut at each point

- **GIVEN** the history of the golden document
- **WHEN** a snapshot is taken after any number of its events, and the other
  events are appended to the loaded snapshot
- **THEN** the serialized document equals the golden fixture byte-for-byte

### Requirement: A stored document of an earlier serializer stays readable

A document that the kernel stored with tsprov 0.6.0 SHALL load, SHALL verify
against its stored chain hash and signature, and SHALL give the lineage model
that the kernel derived from it with tsprov 0.6.0, with each size, duration, and
exit code. The kernel SHALL NOT rewrite a stored text to verify it.

#### Scenario: A signed document of tsprov 0.6.0

- **GIVEN** the text, the chain hash, the signature, and the lineage model that
  the kernel produced with tsprov 0.6.0
- **WHEN** the kernel verifies, loads, and derives the text
- **THEN** the verification is `valid`, and the lineage model equals the stored
  one

#### Scenario: A document of tsprov 0.6.0 is loaded and written

- **GIVEN** the text that the kernel stored with tsprov 0.6.0 for the golden
  history
- **WHEN** the kernel loads it and serializes it
- **THEN** the result equals the golden fixture byte-for-byte

### Requirement: The PHI audit does not depend on the serializer version

`auditProvPhi` SHALL give equal findings for one history in the form of tsprov
0.6.0 and in the form of tsprov 0.7.0. It SHALL accept an array of records below
one id, and SHALL inspect each different record. It SHALL skip a literal only
when its type is `xsd:int`, `xsd:long`, `xsd:integer`, or `xsd:double` and its
full text is the lexical form of a number, with `INF`, `-INF`, and `NaN` for
`xsd:double` only. It SHALL inspect each other text, for each type.
`deidentifyProvDocument` SHALL rewrite the two forms.

#### Scenario: A digit pattern on the two forms

- **GIVEN** the stored document of tsprov 0.6.0 and the golden document
- **WHEN** the audit runs on each with the forbidden pattern `^[0-9]+$`
- **THEN** the findings are equal, and no size, duration, or exit code matches

#### Scenario: Digits in a plain string

- **GIVEN** a record with an attribute that is the plain string `123456`
- **WHEN** the audit runs with the forbidden pattern `^[0-9]+$`
- **THEN** it gives a `forbidden_pattern` finding

#### Scenario: A numeric type on a text that is not a number

- **GIVEN** a literal with the type `xsd:int` and the text `alice@example.org`
- **WHEN** the audit runs
- **THEN** it gives an `email_address` finding

## MODIFIED Requirements

### Requirement: The wire format is specified for independent implementation

`prov-kernel/SPEC.md` SHALL state the namespace, the digest definition, the QName
format per node kind, the relation-id schemes, the chain rule and its seed,
the signature scheme and encodings, the attestation shape, and the
last-write-wins unify semantics — derived from the code. It SHALL also state
the encoding of a number and the ids of the anonymous relations. A committed golden fixture SHALL pin
the serialized bytes of a fully deterministic document, so any conforming
producer can test against it.

#### Scenario: Drift fails the golden test

- **GIVEN** a change that alters a QName derivation, a relation id, an
  attribute name, or the unify policy
- **WHEN** the test suite runs
- **THEN** the golden fixture comparison fails until the fixture is
  regenerated on purpose and `SPEC.md` is updated in the same change

#### Scenario: Equal anonymous relations

- **GIVEN** a document whose input was added, removed, and added again by one
  actor
- **WHEN** it serializes under `unified()` with `PROV_UNIFY_OPTIONS`
- **THEN** it holds one attribution of the input to that actor, and each
  anonymous relation has its own blank-node id
