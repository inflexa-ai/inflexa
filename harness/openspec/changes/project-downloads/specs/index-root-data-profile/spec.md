## ADDED Requirements

### Requirement: The facts of an index root need no model and no sandbox

The harness SHALL give `refreshIndexRootFacts` for an index root. It SHALL scan the staged files in the host, detect their groups, and read the headers that the host can read, each within a fixed bound. It SHALL NOT call a model, compute an embedding, or start a sandbox. It SHALL write the result as the profile of the index root: each group that the prior profile described and that still matches SHALL keep its description, and each other group SHALL have its path pattern, count, bytes, format, and header, with `described: false`. It SHALL NOT change a row that is `running`. A reader SHALL show an undescribed group with its facts and SHALL say that it has no description yet.

#### Scenario: The first facts of a folder

- **GIVEN** an index root with `counts.csv` and no profile
- **WHEN** the embedder calls `refreshIndexRootFacts`
- **THEN** `inspect_data_profile` gives a group with the path, the size, the format, and the columns of `counts.csv`, marked as not described, and no model call and no sandbox ran

#### Scenario: A new file updates the facts at once

- **GIVEN** a described profile with the group `raw/{sample}.fastq`, and a new file `meta.csv`
- **WHEN** the embedder stages `meta.csv` and calls `refreshIndexRootFacts`
- **THEN** the group `raw/{sample}.fastq` keeps its description, and `meta.csv` is in a group with `described: false`

#### Scenario: A profile that runs keeps its row

- **GIVEN** a `running` profile
- **WHEN** the embedder calls `refreshIndexRootFacts`
- **THEN** the call changes nothing

### Requirement: The embedder triggers the profile after a message of a person

The embedder SHALL call `refreshIndexRootFacts` after each stage that changed the files of an index root. It SHALL trigger the profile of the index root only after a person sent a message in the project or asked for a refresh of the index root, and only when files changed after the last profile or the last profile failed. The trigger SHALL NOT hold the reply to the message. A stage with no message after it SHALL trigger nothing, and its change SHALL wait for the next message, also over a stop of the embedder.

#### Scenario: An upload with no message starts no model

- **WHEN** a person uploads a file to `src1`, the embedder stages it, and no person sends a message
- **THEN** the facts of `src1` hold the file, and no profile workflow starts

#### Scenario: The first message starts the profile

- **GIVEN** facts of `src1` with undescribed groups
- **WHEN** a person sends a message in an analysis of the project
- **THEN** the profile of `src1` starts, and the reply does not wait for it

#### Scenario: A message with no change starts nothing

- **GIVEN** a completed profile of `src1`, and no change after it
- **WHEN** a person sends a message
- **THEN** no profile starts

#### Scenario: A change waits over a stop

- **GIVEN** a change of `src1` that the embedder staged before it stopped
- **WHEN** the embedder starts again, and a person sends a message
- **THEN** the profile of `src1` starts

## MODIFIED Requirements

### Requirement: An incremental profile reuses the absorb of the analysis profile

The profile of an index root SHALL run the absorb of the analysis profile over the staged files of that index root: it SHALL scan the files again, absorb each file that a template of the prior result matches without a model, and start the profiler agent only for the files that no template absorbs. It SHALL count the files of a group with no description as files that no template absorbs. The profile SHALL acquire a sandbox only for a header that the host cannot read, or when the profiler agent runs a command.

#### Scenario: A new sample of a known set needs no agent

- **GIVEN** a completed profile of `src1` with the group `raw/{sample}.fastq`
- **WHEN** a person uploads `raw/s9.fastq` to `src1`
- **THEN** the profile adds it to the group and completes without a profiler sandbox

#### Scenario: The model describes the new group only

- **GIVEN** a profile of `src1` with one described group and one group with `described: false`
- **WHEN** the profile runs
- **THEN** the seed of the profiler agent carries the described group forward, and names the files of the other group as new

## REMOVED Requirements

### Requirement: The embedder triggers the profile after each change that a person makes

**Reason**: A change of a file no longer starts a model. The facts update at once, and the model waits for a message.
**Migration**: Call `refreshIndexRootFacts` after a stage, and `triggerIndexRootProfile` after a message of a person.
