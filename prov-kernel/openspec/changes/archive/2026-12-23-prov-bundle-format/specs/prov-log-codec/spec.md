# Spec Delta

## ADDED Requirements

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
