# file-key

## REMOVED Requirements

### Requirement: A listing names the keys that the host knows
**Reason**: A file keeps its key through each move of the host, thus no previous key exists.
**Migration**: "A listing names the key of each file".

### Requirement: The host answers for one path
**Reason**: The host answers for a list of paths.
**Migration**: "The host answers for a list of paths".

### Requirement: A look follows a known key to its new path
**Reason**: Knowledge hangs on the key, thus nothing follows.
**Migration**: "What the harness knows about a file hangs on its key".

### Requirement: The findings and the outputs follow a key
**Reason**: The path of an output is the path at the time of its write, and it never changes.
**Migration**: None.

### Requirement: A previous key joins two keys of one file
**Reason**: No previous key exists.
**Migration**: None.

## ADDED Requirements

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

### Requirement: A look writes the listing and nothing else

A look MUST change only the listed files of its index root and the marks of the cleanup. A look MUST NOT delete the words of a file, a download row, or an output.

#### Scenario: A listing that names a known key at another path and stops at its ceiling
- **GIVEN** the listed file `raw/a.csv` with the key `k1`
- **WHEN** a listing that stops at its ceiling names `k1` at `2026/a.csv` and does not reach `raw`
- **THEN** the file is listed at `2026/a.csv` only, and each other listed file stays

### Requirement: The facts of a gone file go after 30 days

The cleanup MUST ask the host only about keys that have words or a download row and that no index root lists. It MUST ask for one organization, and a mark MUST belong to the organization that asked. The first answer that a key is gone MUST only mark the key with the time. A look that lists the key MUST delete each mark of it, and an answer that the key is not gone MUST delete the mark of the organization that asked. When the mark is at least 30 days old and the host says again that the key is gone, the words, the download row, and the mark MUST go. One question holds at most 1,000 keys, and a failure of the host MUST change nothing for the keys of that question and MUST end the cleanup. A region MUST stay.

#### Scenario: A host that knows no key
- **GIVEN** words on ten files that no index root lists, and a host that calls each key gone
- **WHEN** the cleanup runs, and it runs again after 29 days
- **THEN** each word is still there

#### Scenario: A file that is gone for 30 days
- **GIVEN** a key with a mark of 30 days
- **WHEN** the cleanup runs, and the host says that the key is gone
- **THEN** the words and the download row of the key are gone, and its regions stay

#### Scenario: A key that comes back
- **GIVEN** a key with a mark of 29 days
- **WHEN** a look lists the key, the file goes again, and the cleanup runs two days later
- **THEN** the words stay, and the mark has the time of that cleanup

#### Scenario: Two organizations in one database
- **GIVEN** a gone key of the organization `o1` with a mark of 30 days
- **WHEN** the cleanup of `o2` runs, and the host calls the key not gone for `o2`, and then the cleanup of `o1` runs
- **THEN** the words of the key are gone

#### Scenario: A host that does not answer
- **WHEN** the question about gone keys fails
- **THEN** the cleanup fails, and no mark and no word changes
