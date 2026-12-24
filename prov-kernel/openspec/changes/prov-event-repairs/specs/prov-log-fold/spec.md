# Spec Delta

## MODIFIED Requirements

### Requirement: No dependency changes the bytes in silence

The document SHALL be RFC 8785 text. The fold SHALL NOT import `tsprov`, and it SHALL NOT read `PROV_UNIFY_OPTIONS`. A golden corpus SHALL hold histories, with the text, the SHA-256, and the report of each document, and events with their deltas. It SHALL run in CI. The events SHALL cover each event type and each attribute that the kernel writes, and the histories SHALL give two values to each of these attributes and to each formal attribute of PROV-JSON. A published case SHALL NOT change. The delta of an event that a later kernel does not make any more SHALL stay as an entry that the fold accepts.

#### Scenario: The corpus runs in CI

- **WHEN** the tests of the kernel run
- **THEN** each history of the corpus gives its document byte for byte, and each event of the kernel gives its delta

#### Scenario: Another version of tsprov writes another delta

- **WHEN** a version of `tsprov` changes one byte of a delta
- **THEN** a test of the corpus fails

#### Scenario: A delta of an event that the kernel lost

- **GIVEN** the published golden history, with inputs that a user added and removed
- **WHEN** the fold reads its entries
- **THEN** the document is the published one, byte for byte
