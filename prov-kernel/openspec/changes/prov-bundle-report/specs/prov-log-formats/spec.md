# Spec Delta

## RENAMED Requirements

- FROM: `### Requirement: One document owns each format rule`
- TO: `### Requirement: One document explains each format rule`

## MODIFIED Requirements

### Requirement: One document explains each format rule

`prov-kernel/vectors/README.md` MUST state each rule of the canonical text, the leaf record format, the DSSE profile, the Statement, the predicates, the subject ids, the fold, the key id, the trust file, the head claim, the bundle, and the relations of a bundle. A spec of a capability can state what the capability must give, and the README has the format. If a vector and the README do not agree, or if the README has two readings, the vector decides. For an input with no vector, the code of the package decides, and the input MUST become a vector. The README MUST list the inputs that stay open.

#### Scenario: A reader looks for a rule

- **WHEN** an implementer must know if a reader accepts an input
- **THEN** a vector or the README gives the result, or the README lists the input as open

#### Scenario: A reader looks for a relation that is open

- **WHEN** an implementer must know what a verifier says about the document of a bundle, about a receipt, or about an `operator` record
- **THEN** the README names the relation with its code and its state, and it lists no relation as open
