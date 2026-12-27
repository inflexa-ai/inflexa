# project-items

## REMOVED Requirements

### Requirement: Each file and each dataset has one item
**Reason**: A listed file and an output are two facts of two owners, and one table made each look copy one onto the other.
**Migration**: "The listing and the outputs are apart".

### Requirement: A listed item has a version, and a written item has a hash
**Reason**: The two are two tables, and an output holds the version of its stored copy.
**Migration**: "The listing and the outputs are apart".

### Requirement: An embedder records the version of a stored output
**Reason**: The host names the key of the stored copy, and the listing says where it is.
**Migration**: "An embedder records the key and the version of a stored output".

### Requirement: An item that changes keeps its note and its group
**Reason**: The words hang on the key.
**Migration**: "A listed file that changes keeps its group".

### Requirement: The removal of a drive deletes its items
**Reason**: The words of a file can belong to a file that is in another drive now.
**Migration**: "The removal of a drive deletes its listing and its words".

## ADDED Requirements

### Requirement: The listing and the outputs are apart

An item is a listed file or an output. A LISTED FILE is a file or a dataset of an index root as the last look saw it: the path, the key or null, the version and the time of the host, the size, the format, the columns of a header that the host read, the shape, and the group. It SHALL hold no fact of a run. An OUTPUT is a file or a dataset that a step, a run, or a chat wrote: the path at that time below the analysis, the origin, the size, the format, the columns, the shape, and the SHA-256 of its bytes, except for a synthesis. It SHALL also hold the key and the version of its stored copy, when it has one. No other record SHALL refer to a listed file by its path. A move of a file SHALL NOT change an output. When a person deletes a thread, its outputs SHALL stay with the analysis as their origin. No tool of an agent SHALL write an item.

#### Scenario: An item needs no embedding
- **GIVEN** an embedding provider that fails
- **WHEN** step `de` of run `r1` writes `output/de.csv` with the header `gene,padj`
- **THEN** the output `runs/r1/de/output/de.csv` lands with its size, its format, and its columns, and the step completes

#### Scenario: Columns that nobody read are absent
- **WHEN** the harness lists a drive with 3,000 tables and no profile ran
- **THEN** each table is a listed file with no columns

#### Scenario: A row of the wrong kind is refused
- **WHEN** a writer gives an output of a step no run
- **THEN** the database refuses the row

#### Scenario: An output that moved
- **GIVEN** the output `runs/r1/de/output/de.csv` with the key `k1`
- **WHEN** the file gets another name in its drive, and a look runs
- **THEN** the output has the same path, hash, step, and key

### Requirement: An embedder records the key and the version of a stored output

`recordStoredFiles` SHALL take the place of the outputs of an analysis (the index root and the folder of the analysis in it), and the paths of files that the harness wrote for the analysis, each with the version, the size, and the key of its stored copy, or null for no key. It SHALL write the key and the version to the output of the path when the size of the output is equal. A null key SHALL remove no key. A write of new bytes SHALL remove the version, because the stored copy holds the bytes from before. A dataset of a step SHALL get the key of its entry file: the file that holds its regions, else its first file by name.

The words of an output SHALL go to its key when it gets one.

It SHALL also list each such file at its place in the index root, with the columns of the output, thus a search finds the output with its words before the next look. The next look SHALL replace that row. An index root with no profile row SHALL get no listed file.

#### Scenario: A stored output of a step
- **GIVEN** the output `runs/r1/de/output/de.csv` with 120 bytes and words
- **WHEN** the embedder stores the file in the index root `src1` and records the version `v3` and the key `k1` with 120 bytes
- **THEN** the output holds `k1` and `v3`, its words hang on `k1`, and a search gives it with its words before a look

#### Scenario: A file that changed after its copy
- **WHEN** the embedder records a version with another size than that of the output
- **THEN** the output holds no stored version

#### Scenario: The listing and the record come in each order
- **GIVEN** an output of the analysis `A` with columns, stored as `out/A/runs/r1/de/output/de.csv` of the index root `src1`
- **WHEN** a look lists the file and the embedder records its key, in one order or in the other
- **THEN** a search for a column gives the output one time

#### Scenario: A Zarr store of a step
- **GIVEN** the output `runs/r1/s1/output/cells.zarr` with words
- **WHEN** the embedder records each file of the store with its key
- **THEN** the output has the key of `zarr.json`, and a look at the drive changes nothing of the output

### Requirement: A listed file that changes keeps its group

A new version of a listed file SHALL replace its facts, and SHALL keep the name of its group. A new file that joins a known group SHALL be a listed file of its own, with its own words when an agent writes some.

#### Scenario: A new sample joins a group
- **GIVEN** a described group over `raw/{sample}.fastq`
- **WHEN** `raw/s9.fastq` comes, and the profile absorbs it with no model
- **THEN** the listed file `raw/s9.fastq` names the group

### Requirement: The removal of a drive deletes its listing and its words

`removeIndexRootProfiles` SHALL delete, in one transaction with the profile of each index root, its listed files, the words about its groups and its variations, and the words that a profile wrote and the download rows of the files that it lists or that it was written for. The words and the download row of a file that another index root lists SHALL stay. The words of a step SHALL stay, because a new mount gives the drive another index root id. A writer of a removed index root SHALL write nothing.

#### Scenario: A late sync of a removed drive
- **GIVEN** a listing of `src2` that started before its removal
- **WHEN** the listing ends after the removal
- **THEN** `src2` has no listed file

#### Scenario: A file that is in another drive now
- **GIVEN** a file with words from the profile of `src1`, which moved to `src2`, and a look at each drive
- **WHEN** the embedder removes `src1`
- **THEN** the words are on the file of `src2`, and each other word of the profile of `src1` is gone

#### Scenario: A new mount of the same drive
- **GIVEN** a stored output of a step with words
- **WHEN** the embedder removes `src1`, and the drive comes back as `src9` with the same keys and a look
- **THEN** the output has its words again
