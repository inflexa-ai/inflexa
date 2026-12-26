# file-key Specification

## Purpose

Say which file a path holds. The host gives each file a key that stays when the file gets another path. A look at an index root compares the keys with the records, and the records of a file that moved go to its new path.

## Requirements

### Requirement: The host gives the key of a file

The key of a file MUST be an opaque text of 1 to 200 characters that the host gives. It MUST say which file it is, and the path MUST say where the file is. The harness MUST compare a key and never read it. No agent MUST get a key.

#### Scenario: A renamed file
- **WHEN** a file gets another name inside the host
- **THEN** the host gives the same key at the new path

### Requirement: A listing names the keys that the host knows

Each listed file MUST have a key or null, and a list of previous keys. The previous keys are the keys of the file before each move for which the host made a new key, the newest first. The list MUST be empty for none, and it MUST hold at most 16 keys: a host with more gives the newest ones. The harness MUST take only the first 16 of a listing, and more than 16 MUST fail the answer for one path. Null and an empty list MUST say nothing: the harness MUST NOT remove a stored key because of them. The record of a stored output, and of the synthesis of a run, MUST take the key of its stored copy: the listed file at its stored place with its stored version. A look and `recordStoredFiles` MUST each do it, because the two can come in each order. When they name two keys, the later one MUST win. A text that can be no key MUST say nothing in a listing, and it MUST fail the answer for one path.

#### Scenario: A host that stores an output and names no key
- **GIVEN** an output whose stored copy was recorded with no key
- **WHEN** a look lists the file at the place of the copy, with the same version and the key `k1`
- **THEN** the record of the output has the key `k1`

#### Scenario: A file with no key
- **GIVEN** an item with the key `k1`
- **WHEN** a listing names its path with the same version and with no key
- **THEN** the item keeps `k1`

### Requirement: The host answers for one path

The port of the files MUST give the key and the previous keys for one path of a session. With `make: false` it MUST NOT make a key. With `make: true` the host MUST make a key for a file that has none, and null MUST say that the file is not stored yet. The harness MUST ask only for a path that the session can read. The realization for a disk MUST take both questions from its host, with no default.

#### Scenario: A read makes no key
- **WHEN** an agent reads the regions of a file that never had a key
- **THEN** the host is asked with `make: false`, and the list is empty

### Requirement: A look follows a known key to its new path

When a listing of an index root names a known key at another path of it, the harness MUST move the item, its note, its group, and its download row to that path. It MUST move all files of one look in one transaction. A note of a new version MUST stay, as for a file that did not move. A key that a listing names at two paths MUST move nothing. A profile MUST NOT describe a moved file at its old path. A dataset MUST move as one item, by the key of the file that holds its regions, else of its first file by name. The download rows of its files, and of a file whose key changed, MUST go as for a deleted file.

#### Scenario: A folder that moves
- **GIVEN** the notes of `raw/a.csv` and `raw/b.csv`
- **WHEN** the folder gets the name `2026`, and a look runs
- **THEN** the notes are on `2026/a.csv` and `2026/b.csv`, and no item of `raw` is left

#### Scenario: Two files that change places
- **GIVEN** `a.csv` with the note `A`, and `b.csv` with the note `B`
- **WHEN** the two files change places, and a look runs
- **THEN** `a.csv` has the note `B`, and `b.csv` has the note `A`

#### Scenario: A new file at an old path
- **GIVEN** `a.csv` with a note
- **WHEN** the file moves to `b.csv`, another file comes to `a.csv`, and a look runs
- **THEN** `b.csv` has the note, and `a.csv` has none

#### Scenario: An editor that saves over a file
- **GIVEN** `a.csv` with the key `k1` and a note
- **WHEN** a listing names `a.csv` with the key `k2`, and names `k1` at no path
- **THEN** `a.csv` keeps its note, and its item has the key `k2`

#### Scenario: A look that stops in the middle
- **WHEN** the process ends during the write of a look that found moved files
- **THEN** each record is as before the look, and the next look moves them

#### Scenario: A listing that stops at its ceiling
- **WHEN** a listing with no end names a known key at another path
- **THEN** the item of that key moves, and no other item goes

### Requirement: The findings and the outputs follow a key

With each moved file, the harness MUST change the path in the files of the findings. An output MUST follow by its key too. Its record MUST move only inside the folder of its analysis. Outside of that folder, the record MUST stay as for a deleted file, and a finding MUST name the new path. The provenance, the messages, the versions of a report, and the evidence of a run MUST NOT change.

#### Scenario: A finding whose output got another name
- **GIVEN** a finding with the file `runs/r1/s1/output/a.csv` of the analysis `A`
- **WHEN** the file gets the name `runs/r1/s1/output/b.csv`, and a look at its drive runs
- **THEN** the finding names `runs/r1/s1/output/b.csv`, and so does the record of the output

#### Scenario: An output that leaves its analysis
- **WHEN** the output moves to `shared/a.csv` of the index root `src1`, and a look runs
- **THEN** the finding names `/project/src1/shared/a.csv`, and the record of the step stays

#### Scenario: A run that reads the old path
- **GIVEN** a step whose evidence names `raw/a.csv`
- **WHEN** `raw/a.csv` moves, and a look runs
- **THEN** the evidence of the step still names `raw/a.csv` with its version

### Requirement: A previous key joins two keys of one file

When a listing names previous keys, the regions of all projects with one of them MUST get the key of the file. One item of the file MUST stay, at its new path. When the item at that path has the key of the file or no key, and a note, that note MUST stay. Else the note of the newest previous key that has one MUST stay, also from another index root. The outputs with one of the previous keys MUST get the key of the file, and an output of the file at the new path MUST stay there with its note. The findings and the open tabs MUST name the new path. A previous key that two files name, or that a listed file still has, MUST join nothing. A listing that does not prove a file gone MUST join nothing, because the file with the previous key can still be there.

An item goes with its file, thus a look at the old index root before the look at the new one loses the note and the path of the finding. The regions MUST NOT get lost.

#### Scenario: A move to another drive
- **GIVEN** a file of `src1` with a note, a region, and a finding
- **WHEN** it moves to `src2`, and a look at `src2` gives the new key and the previous key
- **THEN** the note, the region, and the finding are on the file of `src2`

#### Scenario: A file that goes to another drive and back
- **GIVEN** a file of `src1` with the key `k1`, a note, and a region
- **WHEN** it goes to `src2` and back, and a look at `src1` gives the key `k3` and the previous keys `k2` and `k1`
- **THEN** the note and the region are on the file with the key `k3`, also when a look at `src2` ran between

#### Scenario: An output at the new path
- **GIVEN** the output `a.csv` with the key `k3` and a note, and the output `b.csv` with the key `k2` in the same analysis
- **WHEN** a look gives `a.csv` the key `k3` and the previous key `k2`
- **THEN** `a.csv` keeps its record and its note, and `b.csv` has the key `k3`

#### Scenario: A listing that does not show whether the previous key is still there
- **GIVEN** a note on a file with the key `k1`
- **WHEN** a listing with no end does not reach that file, and names another file with the previous key `k1`
- **THEN** the note and the regions of `k1` stay

#### Scenario: A look at the old drive first
- **GIVEN** a file of `src1` with a note and a region
- **WHEN** it moves to `src2`, and a look at `src1` runs before the look at `src2`
- **THEN** the region is on the file of `src2`, and the next profile writes the note again
