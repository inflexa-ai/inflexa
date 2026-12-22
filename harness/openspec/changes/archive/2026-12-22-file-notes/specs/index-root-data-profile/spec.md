# Spec Delta

## MODIFIED Requirements

### Requirement: An incremental profile reuses the absorb of the analysis profile

The profile of an index root SHALL run the absorb of the analysis profile over the staged files of that index root: it SHALL scan the files again, absorb each file that a template of the prior result matches without a model, and start the profiler agent only for the files that no template absorbs. It SHALL count the files of an item with no note as files that no template absorbs. The profile SHALL acquire a sandbox only when the profiler agent asks for one.

#### Scenario: A new sample of a known set needs no agent

- **GIVEN** a completed profile of `src1` with the group `raw/{sample}.fastq`
- **WHEN** a person uploads `raw/s9.fastq` to `src1`
- **THEN** the profile adds it to the group and completes without a profiler sandbox

#### Scenario: The model describes the new group only

- **GIVEN** a profile of `src1` with one item that has a note and one item with no note
- **WHEN** the profile runs
- **THEN** the seed of the profiler agent carries the note forward, and names the files of the other item as new

### Requirement: Each reader reads the index root profiles of its view

The planner, the step seed, the run agent, and `inspect_data_profile` SHALL read the profiles of the index roots of the view of the session with one statement, only when the view holds its project part. They SHALL give nothing of an index root outside the view, also when an agent names that index root. Until the removal of the analysis profile, a reader SHALL read the analysis profile while no source of the view has a completed profile.

#### Scenario: The planner plans with the index root profile

- **GIVEN** a new analysis with no analysis profile, in a project with a completed profile of `src1` in its view
- **WHEN** the planner starts
- **THEN** it reads the profile of `src1`

#### Scenario: An index root of another project does not reach the agent through the profile

- **GIVEN** completed profiles of `src1` of project `P` and `src2` of project `Q`, and a view of analysis `A` of `P` that names only `src1`
- **WHEN** an agent of `A` calls `inspect_data_profile`, also with `scope: "items"` and `indexRootId: "src2"`
- **THEN** the result holds nothing of `src2`

#### Scenario: A person without project read gets no index root profile

- **GIVEN** a view that holds no project part
- **WHEN** the agent calls `inspect_data_profile`
- **THEN** the tool gives no content of an index root profile

#### Scenario: A profile in flight does not hide the analysis profile

- **GIVEN** an analysis with a completed analysis profile, and a first profile of `src1` that is running
- **WHEN** the agent calls `inspect_data_profile`
- **THEN** the tool gives the analysis profile

### Requirement: The facts of an index root need no model and no sandbox

The harness SHALL give `refreshIndexRootFacts` for an index root. It SHALL scan the staged files in the host, detect their groups, and read the headers that the host can read, each within a fixed bound. It SHALL NOT call a model, compute an embedding, or start a sandbox. It SHALL write the result as the profile of the index root: each item of the prior profile that has a note and that still matches SHALL keep its note, and each other item SHALL have its facts and no note. A profile that no model wrote yet SHALL have no overview. It SHALL read the header of a described file again, because a file can change in place. It SHALL write only when the row is still the one that it read before the scan: it SHALL NOT change a row that is `running`, or a row that another write changed during the refresh, also when that write gave no result or a failure. A reader SHALL show an item with no note with its facts and SHALL say that it has no description yet.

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
