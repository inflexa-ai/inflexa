# Spec Delta

## ADDED Requirements

### Requirement: The profile covers the files of its index root and asks no model about an output

The input set of an index root profile SHALL be the files that the host lists for that index root. The harness SHALL NOT ask a model about a file in the folder of an analysis that it knows: a folder whose name is the id of the analysis. Such a file SHALL have an item, and it SHALL NOT be in the menu, the facts, or the counts of the profile. The paths in the profile SHALL be canonical `/project/{indexRootId}/...` paths.

#### Scenario: A run output asks no model
- **GIVEN** a described drive `d1`, and an analysis `A` that writes into the folder `out/A` of `d1`
- **WHEN** a step of `A` stores 40 files there, and the embedder triggers the profile of `d1`
- **THEN** the 40 files have items of `d1`, the profile completes with no model call, and no item of the profile names one of them

#### Scenario: A drive with outputs only
- **WHEN** the embedder triggers the profile of a drive that holds only the outputs of known analyses
- **THEN** the profile is completed and empty

#### Scenario: The profile names the path that an agent reads

- **WHEN** the profiler records a member file of `src1`
- **THEN** its path starts with `/project/src1/`, and a read tool of each analysis whose view holds `src1` opens it

## MODIFIED Requirements

### Requirement: An index root with no staged files has an empty profile

A profile of an index root for which the host lists no file SHALL complete the profile as empty, the same as the analysis profile of an empty input set, and SHALL call no model.

#### Scenario: An index root emptied of files

- **GIVEN** a completed profile of `src1`
- **WHEN** a person deletes each file of `src1`, and the embedder triggers the profile
- **THEN** the profile of `src1` is completed and empty, and `inspect_data_profile` gives no group of `src1`, and `src1` has no item

### Requirement: The facts of an index root need no model and no sandbox

The harness SHALL give `refreshIndexRootFacts` for an index root. It SHALL list the files of the index root through the port of the host, write their items, detect their groups, and read the headers that the host can read, each within a fixed bound. It SHALL NOT call a model, compute an embedding, or start a sandbox. It SHALL write the result as the profile of the index root: each item of the prior profile that has a note and that still matches SHALL keep its note, and each other item SHALL have its facts and no note. A profile that no model wrote yet SHALL have no overview. It SHALL read the header of a described file again, because a file can change in place. It SHALL write only when the row is still the one that it read before the scan: it SHALL NOT change a row that is `running`, or a row that another write changed during the refresh, also when that write gave no result or a failure. A reader SHALL show an item with no note with its facts and SHALL say that it has no description yet.

#### Scenario: The first facts of a folder

- **GIVEN** an index root with `counts.csv` and no profile
- **WHEN** the embedder calls `refreshIndexRootFacts`
- **THEN** `inspect_data_profile` gives an item with the path, the size, the format, and the columns of `counts.csv`, with no note, and no model call and no sandbox ran

#### Scenario: A new file updates the facts at once

- **GIVEN** a described profile with the group `raw/{sample}.fastq`, and a new file `meta.csv`
- **WHEN** the embedder stages `meta.csv` and calls `refreshIndexRootFacts`
- **THEN** the group `raw/{sample}.fastq` keeps its description, and `meta.csv` is an item with no note

#### Scenario: A profile that runs keeps its row

- **GIVEN** a `running` profile
- **WHEN** the embedder calls `refreshIndexRootFacts`
- **THEN** the call changes nothing

#### Scenario: A profile that ends during the refresh keeps its row

- **GIVEN** a refresh that read the row of an index root and scans its files
- **WHEN** a profile of that index root ends before the refresh writes, with a result, with no file, or with a failure
- **THEN** the refresh changes nothing

## REMOVED Requirements

### Requirement: The profile covers the staged files of its source only
**Reason**: The item record changes what it states.
**Migration**: See the requirement "The profile covers the files of its index root and asks no model about an output".
