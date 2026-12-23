# Spec Delta

## MODIFIED Requirements

### Requirement: One document owns each format rule

`prov-kernel/vectors/README.md` MUST state each rule of the canonical text, the leaf record format, the DSSE profile, the Statement, the predicates, the subject ids, the fold, the key id, the trust file, the head claim, the bundle, and the relations of a bundle. A spec of a capability can state what the capability must give, and the README has the format. If a vector and the README do not agree, or if the README has two readings, the vector decides. For an input with no vector, the code of the package decides, and the input MUST become a vector. The README MUST list the inputs that stay open, and each relation between two parts of a log or of a bundle that no reader examines yet.

#### Scenario: A reader looks for a rule

- **WHEN** an implementer must know if a reader accepts an input
- **THEN** a vector or the README gives the result, or the README lists the input as open

#### Scenario: A reader looks for a relation that is open

- **WHEN** an implementer must know what a verifier says about the document of a bundle or about a receipt
- **THEN** the README lists the relation as open, and it says that an open relation is not a permission for a writer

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

### Requirement: The vectors have a source in the repository

The package MUST hold the program that makes each vector file except `fold.json`, which has no source in the repository. The program MUST NOT use code of the kernel, so that a defect of the kernel cannot come into the vectors. Its output MUST be equal to each of these committed files, byte for byte. It MUST NOT read a vector file.

#### Scenario: The program and the committed files agree

- **WHEN** the program writes its files into an empty directory
- **THEN** each file is equal to the committed file with that name, and no committed vector file except `fold.json` is absent

#### Scenario: The program uses the kernel

- **WHEN** a module of the program imports the kernel, from the repository or from a package
- **THEN** the test of the program fails
