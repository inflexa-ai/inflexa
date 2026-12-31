# prov-log-formats Specification

## Purpose

Define how the byte formats of the provenance log stay equal in independent implementations: one set of vectors that decides each rule, and one document that explains the rules.

## Requirements

### Requirement: One document explains each format rule

`prov-kernel/vectors/README.md` MUST state each rule of the canonical text, the leaf record format, the DSSE profile, the Statement, the predicates, the subject ids, the fold, the key id, the trust file, the head claim, the bundle, and the relations of a bundle. A spec of a capability can state what the capability must give, and the README has the format. If a vector and the README do not agree, or if the README has two readings, the vector decides. For an input with no vector, the code of the package decides, and the input MUST become a vector. The README MUST list the inputs that stay open.

#### Scenario: A reader looks for a rule

- **WHEN** an implementer must know if a reader accepts an input
- **THEN** a vector or the README gives the result, or the README lists the input as open

#### Scenario: A reader looks for a relation that is open

- **WHEN** an implementer must know what a verifier says about the document of a bundle, about a receipt, or about an `operator` record
- **THEN** the README names the relation with its code and its state, and it lists no relation as open

### Requirement: One set of vectors serves each implementation

The package MUST hold the vectors of the envelope, the predicates, the public keys, the leaf record, the fold, and the bundle in one directory, in a format that each language reads with its standard JSON parser. A published vector MUST NOT change. A format change MUST get a new version and new vectors.

#### Scenario: A second implementation takes the vectors

- **WHEN** an implementation in another language copies the files from one commit
- **THEN** the files and their README are sufficient to test it, with no code of this package

### Requirement: The vectors pin each rule

Each vector MUST name its rule. For each rule of the README that a test with fixed inputs can show, at least one vector MUST fail in an implementation that does not obey the rule. Each field of a predicate MUST have a vector for each wrong form of its type. Each relation of a bundle MUST have a vector. The README MUST list each rule that no vector shows. The trust file has no vectors.

#### Scenario: A reader does not obey one rule

- **WHEN** a reader that obeys each rule but one runs the vectors, and a test with fixed inputs can show that rule
- **THEN** at least one vector fails

#### Scenario: A reader does not look at one field

- **WHEN** a reader accepts each value of one field of a predicate, or each number in place of a count
- **THEN** at least one vector fails

#### Scenario: A reader takes a null for an absent field

- **WHEN** a reader treats a `null` in an optional field of a `gap` as an absent field
- **THEN** a vector fails in which the `null` is the only wrong thing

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

### Requirement: The vectors have a source in the repository

The package MUST hold the program that makes each vector file except `fold.json`, which has no source in the repository. The program MUST NOT use code of the kernel, so that a defect of the kernel cannot come into the vectors. Its output MUST be equal to each of these committed files, byte for byte. It MUST NOT read a vector file.

#### Scenario: The program and the committed files agree

- **WHEN** the program writes its files into an empty directory
- **THEN** each file is equal to the committed file with that name, and no committed vector file except `fold.json` is absent

#### Scenario: The program uses the kernel

- **WHEN** a module of the program imports the kernel, from the repository or from a package
- **THEN** the test of the program fails

### Requirement: A head claim names the last leaf of a subject

A head claim MUST be an entry of the DSSE profile with the predicate type `https://inflexa.ai/prov/head/v1`, and a key of the log MUST sign it. It MUST name one origin, one tree size with its root, and the last leaf of one subject in that tree. It MUST NOT be a leaf of a log.

#### Scenario: A head claim comes as an entry

- **WHEN** a reader of an entry gets the payload of a head claim
- **THEN** it refuses the payload with the reason `kind`

#### Scenario: The operator of a log signs a head claim

- **WHEN** a host signs a head claim with its key of the log
- **THEN** a verifier that has this key in its trust file accepts the claim, and the bytes are the ones of the vector

### Requirement: A bundle has one layout

A bundle MUST name its version in its manifest, and that name MUST fix the format of each file. A history MUST start at the first leaf of its subject and MUST have no hole. Each file MUST have a maximum size. The bundle MUST show the newest state of each key that signed a record of the analysis.

#### Scenario: Two implementations of one version

- **WHEN** the log service writes a bundle of version 1 from the README, and a reader in another language reads it from the README
- **THEN** the reader finds each file, and each hash, proof, and signature agrees

#### Scenario: The payload of a leaf is removed

- **WHEN** an erasure removed the envelope and the nonce of a leaf
- **THEN** the line of that leaf has the leaf record and has no `envelope` and no `nonce`

#### Scenario: The log has no operator record

- **WHEN** the bundle has no folder of the log
- **THEN** the README says that this shows nothing about the operator records of the log

### Requirement: The order of a scope has no hole

The first event of a scope MUST have the `order` 0, and each next event MUST have one more. A `gap` MUST name each number that has no entry.

#### Scenario: The first event is lost

- **WHEN** the entries of a scope start at the `order` 1, and no `gap` names 0
- **THEN** the writer broke a rule of the README

### Requirement: A replay of older documents is declared

An `operator` record with the type `replay` MUST hold `time` (the UTC time of the replay), and `first` and `last` (the indexes in the log of the first and of the last leaf of the replay, the two included). It MUST NOT hold a count of analyses, because each reader of one analysis can read the record.

#### Scenario: A reader of an earlier version

- **WHEN** a reader that does not know the type `replay` reads the record
- **THEN** it accepts the record and marks the type as unknown
