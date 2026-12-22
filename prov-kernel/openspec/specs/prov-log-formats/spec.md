# prov-log-formats Specification

## Purpose

Define how the byte formats of the provenance log stay equal in independent implementations: one document that owns each format rule, and one set of vectors that pins the rules.

## Requirements

### Requirement: One document owns each format rule

`prov-kernel/vectors/README.md` MUST state each rule of the canonical text, the leaf record format, the DSSE profile, the Statement, the predicates, the subject ids, the key id, and the trust file. Each other document MUST point to it, and MUST NOT state a rule again. It MUST list the inputs that stay open.

#### Scenario: A reader looks for a rule

- **WHEN** an implementer must know if a reader accepts an input
- **THEN** the README gives the result, or lists the input as open

### Requirement: One set of vectors serves each implementation

The package MUST hold the vectors of the envelope, the predicates, the public keys, and the leaf record in one directory, in a format that each language reads with its standard JSON parser. A published vector MUST NOT change. A format change MUST get a new version and new vectors.

#### Scenario: A second implementation takes the vectors

- **WHEN** an implementation in another language copies the files from one commit
- **THEN** the files and their README are sufficient to test it, with no code of this package

### Requirement: The vectors pin each rule

Each vector MUST name its rule. For each rule of the README that a test with fixed inputs can show, at least one vector MUST fail in an implementation that does not obey the rule. Each field of a predicate MUST have a vector for each wrong form of its type. The README MUST list each other rule, and each relation that the verifier of a bundle defines later. The trust file has no vectors.

#### Scenario: A reader does not obey one rule

- **WHEN** a reader that obeys each rule but one runs the vectors, and a test with fixed inputs can show that rule
- **THEN** at least one vector fails

#### Scenario: A reader does not look at one field

- **WHEN** a reader accepts each value of one field of a predicate, or each number in place of a count
- **THEN** at least one vector fails

### Requirement: A positive vector holds each intermediate value

A positive vector MUST hold its inputs and each value on the path to the result, so that an implementation that fails can find the first step that differs.

#### Scenario: Each value is computed again

- **WHEN** a program computes the PAE, the subject key, the commitment, the record, and the leaf hash from the inputs of a vector
- **THEN** each value equals the value in the vector

### Requirement: A negative vector is wrong in one way

A negative vector MUST hold an input that a reader refuses, and the reason. It MUST obey each other rule, so that a reader without the named rule accepts it. If no such input exists, the reason is the only control. A vector with more than one wrong field of one predicate names no field.

#### Scenario: A reader refuses for the named reason

- **WHEN** a reader reads a negative vector
- **THEN** it refuses the input for the reason that the vector gives

#### Scenario: A refused chain

- **WHEN** a negative vector holds the records of a log
- **THEN** each record is correct alone, the records are different, and each previous leaf hash is 64 zeros or the hash of a record of that log
