# workbench-state Specification

## Purpose
Define the kept state of the workbench: one state for each person and each analysis. The state holds what the page needs to show the same workbench again. The harness keeps it. It reads the content only to change the path of a file that moved.

A host gives the routes. It takes the person from the session, checks the access to the analysis, and checks the types of a request. The page owns the shape of the state and the format number.

## Requirements

### Requirement: A person has one workbench state for each analysis

The harness MUST keep a maximum of one state for each pair of analysis and person. A read MUST take the analysis and the person, and it MUST give the revision, the format, and the state of that pair only. A read of a pair with no state MUST succeed and give nothing.

The state is a JSON object. The harness MUST give it back with equal content, and it MUST NOT interpret the content or the format.

#### Scenario: A pair with no state reads as nothing
- **WHEN** a host reads the state of a person who did not write one for the analysis
- **THEN** the read succeeds and gives no state

#### Scenario: A state round-trips
- **WHEN** a host writes a format and a state with revision 0, and then reads it
- **THEN** the read gives revision 1, the same format, and an equal state

#### Scenario: A state with a character that a database can refuse round-trips
- **WHEN** a host writes a state that holds U+0000 or half of a surrogate pair, in a value and in a key
- **THEN** the write lands, and the read gives an equal state

#### Scenario: Two persons have separate states
- **GIVEN** two persons who each wrote a state for one analysis
- **WHEN** one of them writes again
- **THEN** the state and the revision of the other person stay

#### Scenario: Two analyses have separate states
- **GIVEN** a person with a state in one analysis
- **WHEN** a host reads the state of the same person in a different analysis
- **THEN** the read gives no state

### Requirement: A write lands only on the revision that its caller read

A write MUST name the revision that its caller read, or 0 when the caller read no state. The write MUST land only when that revision is the current one, where the revision of an absent state is 0. A write that lands MUST increase the revision by 1, set the time of the last write, and give the new revision.

When two writes name the same revision at the same time, exactly one MUST land.

#### Scenario: A write on the current revision lands
- **GIVEN** a state at revision 1
- **WHEN** a host writes a new state with revision 1
- **THEN** the write gives revision 2, and a read gives the new state

#### Scenario: Two first writes at the same time
- **WHEN** two windows write with revision 0 at the same time
- **THEN** one write gives revision 1, the other gives a stale-revision error with revision 1, and the state is the one of the write that landed

#### Scenario: Two later writes at the same time
- **GIVEN** a state at revision 1
- **WHEN** two windows write with revision 1 at the same time
- **THEN** one write gives revision 2, the other gives a stale-revision error with revision 2, and the state is the one of the write that landed

### Requirement: A stale write changes nothing and names the current revision

A write on a revision that is not the current one MUST change nothing. It MUST give a stale-revision error with the current revision, which is 0 when no state exists.

#### Scenario: A stale write changes nothing
- **GIVEN** a state at revision 2
- **WHEN** a host writes with revision 1
- **THEN** the write gives a stale-revision error with revision 2, and the state stays

#### Scenario: A first write on an existing state is stale
- **GIVEN** a state at revision 1
- **WHEN** a host writes with revision 0
- **THEN** the write gives a stale-revision error with revision 1, and the state stays

#### Scenario: A revision above 32 bits is stale
- **GIVEN** a state at revision 1
- **WHEN** a host writes with a revision above the largest number of 32 bits
- **THEN** the write gives a stale-revision error with revision 1

#### Scenario: A write on an absent state is stale
- **GIVEN** a pair with no state
- **WHEN** a host writes with revision 3
- **THEN** the write gives a stale-revision error with revision 0, and no state exists

### Requirement: A state has a maximum of 256 KiB

The harness MUST measure a state as the UTF-8 bytes of its compact JSON. A write of a state above 256 KiB (262144 bytes) MUST change nothing, and it MUST give an error that is different from the stale-revision error. The error MUST give the size and the limit.

#### Scenario: A state at the limit lands
- **WHEN** a host writes a state of exactly 262144 bytes
- **THEN** the write lands

#### Scenario: A state above the limit is refused
- **GIVEN** a state at revision 1
- **WHEN** a host writes a state of 262145 bytes with revision 1
- **THEN** the write gives the size error, and the state and the revision stay

#### Scenario: The measure counts bytes, not characters
- **WHEN** a host writes a state whose compact JSON has fewer than 262144 characters and more than 262144 UTF-8 bytes
- **THEN** the write gives the size error

### Requirement: A state has a maximum of 100 levels

The harness MUST count the nested objects and arrays of a state, with the state itself as the first level. A write of a state with more than 100 levels MUST change nothing, and it MUST give an error of its own with the limit. A state of each depth MUST give a typed result. A value that JSON cannot hold MUST give a database error with its cause, and the write MUST NOT throw.

#### Scenario: A state of 100 levels lands
- **WHEN** a host writes a state of exactly 100 levels
- **THEN** the write lands

#### Scenario: A deeper state is refused
- **GIVEN** a state at revision 1
- **WHEN** a host writes a state of 101 levels, or of 30000 levels, with revision 1
- **THEN** the write gives the depth error, and the state and the revision stay

#### Scenario: A bracket in a text is no level
- **WHEN** a host writes a state with more than 100 brackets in a text and in a key
- **THEN** the write lands

#### Scenario: A value that JSON cannot hold
- **GIVEN** a state at revision 1
- **WHEN** a host writes a state with a cycle or with a big integer
- **THEN** the write gives a database error, and the state and the revision stay

### Requirement: The paths of a state move with their files

When a look finds moved files, the harness MUST change each text of a stored state that is the old path of such a file, as an agent names it. It MUST change nothing else of the state, and it MUST increase the revision by 1. A state with no such path MUST stay as it is, and so MUST a state that the new paths make too large for a write. This is the one case in which the harness reads the content of a state.

#### Scenario: An open tab of a moved file
- **GIVEN** a state at revision 3 with the text `/project/src1/raw/a.tif`
- **WHEN** the file moves to `2026/a.tif`, and a look runs
- **THEN** the state has the text `/project/src1/2026/a.tif` and the revision 4

#### Scenario: A window with the old state
- **WHEN** a window writes with revision 3 after the look
- **THEN** it gets a stale-revision error with revision 4
