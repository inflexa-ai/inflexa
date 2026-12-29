# file-key Specification

## Purpose

Say which file a path holds. The host gives each file a key that stays when the file gets another path. What the harness knows about a file hangs on its key, and the listing of an index root writes only where each file is now. A look erases what the harness knows about a file only when the host calls the file gone.

## Requirements

### Requirement: The host gives the key of a file

The key of a file MUST be an opaque text of 1 to 200 characters that the host gives. It MUST say which file it is, and the path MUST say where the file is. The harness MUST compare a key and never read it. No agent MUST get a key.

#### Scenario: A renamed file
- **WHEN** a file gets another name inside the host
- **THEN** the host gives the same key at the new path

### Requirement: A listing names the key of each file

Each listed file MUST have a key or null. Null MUST say nothing: the harness MUST NOT remove a stored key at the same path and version because of it. A text that can be no key MUST count as null in a listing. The host MUST give a file the same key after a move that the host does, to another path or to another index root. A file that moved outside of the host can get another key, and a host that does no move between index roots, for example over the disk of a person, MUST NOT need to find such a file. Then it is a new file, with no words.

#### Scenario: A file with no key
- **GIVEN** a listed file with the key `k1`
- **WHEN** a later listing names its path with the same version and with no key
- **THEN** the listed file keeps `k1`

### Requirement: The host answers for a list of paths

`fileKeysOf` MUST take at most 100 paths of one root, and it MUST give one answer for each path, in their order: `key` with the key, `none`, or `busy`. With `make: false` it MUST NOT make a key. With `make: true` the host MUST make a key for a file that has none, `none` MUST say that the host has no such file, and `busy` MUST say that another operation holds the path. The harness MUST ask in parts of 100 for more paths, and it MUST ask again for a busy path at most three times. It MUST ask only for paths that the session can read. A text that can be no key MUST fail the answer. The realization for a disk MUST take both questions from its host, with no default.

A key that the host makes for a file of a profile MUST go onto the listed file at once, thus a search finds the words of the file before the next look.

#### Scenario: A profile makes the key of a file
- **GIVEN** a listed file with no key
- **WHEN** the profile describes it, and the host makes its key
- **THEN** a search for a word of the description gives the file, with no look after the profile

#### Scenario: A read makes no key
- **WHEN** an agent reads the regions of a file that never had a key
- **THEN** the host is asked with `make: false`, and the list is empty

#### Scenario: One busy path among others
- **GIVEN** three paths, and a host that gives `busy` for the second one each time
- **WHEN** the harness asks for their keys
- **THEN** it has the keys of the first and the third path, and it asked for the second one alone after the first answer

#### Scenario: More paths than one call takes
- **WHEN** the harness asks for the keys of 250 paths
- **THEN** the host gets three calls, and the answers have the order of the paths

### Requirement: What the harness knows about a file hangs on its key

The words of an agent about one file, the source of its download, and its regions MUST hang on the key of the file. A listing MUST hold the path of each key, and no other record MUST need a change when a file moves. The words of a file that no index root lists MUST show nowhere, and they MUST stay.

#### Scenario: A move to another drive, and the new drive is looked at last
- **GIVEN** a file of `src1` with words, a download row, and a region
- **WHEN** it moves to `src2`, and a look at `src1` runs before the look at `src2`
- **THEN** the words show nowhere after the first look, and on the file of `src2` after the second one, with the source and the region

#### Scenario: A stored output that moves to another drive
- **GIVEN** an output of a step with words, stored in `src1`
- **WHEN** a person moves the file to `src2`, and the two drives are looked at in each order
- **THEN** a search gives one hit at the path of `src2` with the words of the step, and the output keeps its path, its hash, and its step

#### Scenario: Two files that change places
- **GIVEN** `a.csv` with the words `A`, and `b.csv` with the words `B`
- **WHEN** the two files change places, and a look runs
- **THEN** `a.csv` has the words `B`, and `b.csv` has the words `A`

#### Scenario: A new file at an old path
- **GIVEN** `a.csv` with words
- **WHEN** the file moves to `b.csv`, another file comes to `a.csv`, and a look runs
- **THEN** `b.csv` has the words, and `a.csv` has none

#### Scenario: A dataset that moves
- **GIVEN** a Zarr store with words
- **WHEN** its folder gets another name, and a look runs
- **THEN** the store has the words at the new path, by the key of the file that holds its regions, else of its first file by name

### Requirement: The write of a listing deletes no facts of a file

The write of a listing MUST change only the listed files of its index root, the left files, and the kept keys. It MUST NOT delete the words of a file, a download row, or an output. A look deletes words and a download row only after the host called the file gone.

#### Scenario: A listing that names a known key at another path and stops at its ceiling
- **GIVEN** the listed file `raw/a.csv` with the key `k1`
- **WHEN** a listing that stops at its ceiling names `k1` at `2026/a.csv` and does not reach `raw`
- **THEN** the file is listed at `2026/a.csv` only, and each other listed file stays

### Requirement: A look erases the facts of a gone file

When a key leaves the listed files of an index root, the statement that deletes or changes the row MUST keep the key for that index root, also below the folder of an analysis. A file that a cut listing does not name did not leave. A download row MUST keep its key in the same way until a look lists it. A kept key MUST hide no words. After its listing, each look MUST ask the host about the kept keys of its index root that no index root lists and that have words, a download row, or a left file. Each other kept key MUST go with no question. One question MUST hold at most 1,000 keys, and the look MUST ask about all of them.

For a key that the host calls gone, the words, also those of a step, the download row, the left files, and the kept key MUST go in one statement, unless an index root lists the key at that time. A region MUST stay. A key that the host does not call gone MUST stay kept, thus the next look asks again. A question that fails MUST end the questions of the look, MUST change nothing for the keys that got no answer, and MUST NOT fail the look. What an earlier question of the look erased stays erased. The kept keys MUST go with the row of their index root.

#### Scenario: A deleted file
- **GIVEN** a file with words and a download row
- **WHEN** it leaves the index root, and the host calls its key gone
- **THEN** the same look erases the words and the download row, and its regions stay

#### Scenario: A deleted file of a step
- **GIVEN** a stored output in the folder of an analysis, with words of its step
- **WHEN** it leaves the index root, and the host calls its key gone
- **THEN** the same look erases the words

#### Scenario: A file that moved to another index root
- **GIVEN** a file with words that left `src1` for `src2`
- **WHEN** the look at `src1` comes before the look at `src2`, and the host calls the key not gone
- **THEN** the words stay, and after the look at `src2` the next look at `src1` asks nothing

#### Scenario: A missing file that a person removes later
- **GIVEN** a file that left the index root, and a host that calls its key not gone
- **WHEN** the host calls the key gone at a later look with no change of a file
- **THEN** that look erases the words

#### Scenario: A host that does not answer
- **WHEN** the question fails
- **THEN** the look ends as it does with no question, no word changes, and the next look asks again

#### Scenario: A host that fails after the first question
- **GIVEN** more kept keys than one question holds, and a host that calls the keys of the first question gone and then fails
- **WHEN** a look runs
- **THEN** the words of the first keys go, the words of the others stay, and the next look asks about the others

#### Scenario: More keys than one question holds
- **GIVEN** 1,000 kept keys that the host does not call gone, and a gone key after them
- **WHEN** a look runs
- **THEN** it erases the words of the gone key

#### Scenario: A stored output that gets another key
- **GIVEN** a listed output with words on its key
- **WHEN** the host stores the output with another key, and the next look asks about the first one
- **THEN** the words of a gone key go

#### Scenario: What the earlier release left
- **GIVEN** words and a download row on a key that no index root lists
- **WHEN** the migration runs, and then the look at the index root that wrote them
- **THEN** the look asks about the key
