# Spec Delta

## ADDED Requirements

### Requirement: The search by meaning reads the notes

A search by meaning SHALL rank the notes and no file with no note. A group SHALL be one hit, and a file with its own note SHALL be a hit of its own, also when a group holds it. The count of a group of outputs SHALL hold only the files that the step registered, and a group with none SHALL have no note.

#### Scenario: Equal outputs give one hit
- **GIVEN** a step with 40 plots and one note on their group
- **WHEN** an agent searches for the text of the note
- **THEN** the hits hold the group one time, with its pattern and its count, and no plot

#### Scenario: A file with no note is not a hit by meaning
- **GIVEN** a step that writes `logs/run.log` with no note
- **WHEN** an agent searches for the errors of the alignment
- **THEN** no hit names `logs/run.log`, and a search for `run.log` gives it

### Requirement: One file gives one hit

When the view gives the output place of an analysis, a file of that place and the output of the analysis at the same path below it SHALL be one hit: the item of the analysis, with its path and its note. The search SHALL drop the other one before its limit. In a project that does not hold the analysis, the file of the drive SHALL be found by its path and its columns, with no word of the note.

#### Scenario: One drive, two projects, one output
- **GIVEN** the drive `d1` that the projects `P` and `Q` mount, and analysis `A` of `P` whose output place is the folder `out/A` of `d1`
- **AND** the output `runs/r1/de/output/de.csv` of `A` with the column `padj` and a note, and its copy in `d1`
- **WHEN** an agent of `A`, an agent of another analysis of `P`, and an agent of `Q` search for `padj` with a limit of 1
- **THEN** the first gets `/A/runs/r1/de/output/de.csv` with the note
- **AND** the second gets the same path with the note and the marker of `A`
- **AND** the third gets `/project/d1/out/A/runs/r1/de/output/de.csv` with no word of the note
- **AND** the item of the drive got its columns from a sync, with no read of a byte

#### Scenario: A sibling past the list of the view
- **GIVEN** an analysis `B` of `P` that the list of the view does not name, and an output of `B` and its copy in `d1`
- **WHEN** an agent of `A` searches for a column of that output
- **THEN** the hits hold the path of `B` one time, and no path of `d1` for it

#### Scenario: An output place at the root of a drive
- **GIVEN** an output place with the folder `""`
- **THEN** the file `runs/r1/de/output/de.csv` of the drive and the output of the same path are one hit

### Requirement: A note has one target and one owner

The harness SHALL keep the notes of agents apart from the items. A note SHALL have one target: an item, a group with its pattern and its count, or a dimension. It SHALL have one owner: an analysis or an index root. The note of an index root belongs to the drive, and the note of an analysis belongs to the project of that analysis. The harness SHALL hold the project of an analysis in one record, not in its notes. A note SHALL hold its words, and an embedding when one exists.

#### Scenario: A step output has an item and a note
- **WHEN** step `de` of run `r1` of analysis `A` of project `P` writes `output/de.csv` and describes it
- **THEN** the item `runs/r1/de/output/de.csv` of `A` has a note of `A`, and the record of `A` names `P`

#### Scenario: A note of a drive has no project
- **WHEN** the profile of the index root `src1` describes its group `raw-fastq`
- **THEN** the note belongs to `src1`, and each project that mounts `src1` can find it

#### Scenario: A failed embedding keeps the note
- **GIVEN** an embedding provider that fails
- **WHEN** a step describes `output/de.csv`
- **THEN** the note lands with its words and no embedding, and a search for the path gives the words

### Requirement: The embedded text is the words of a note and the facts of its item

The embedded text of the note of an item SHALL be the path, the kind and the format, the step title, the words with the warning, and the column names of a table, each present part joined with ` | `. It SHALL hold no byte of the file beyond the header that gives the column names, and no stand-in sentence for a missing description.

#### Scenario: A table embeds its column names

- **GIVEN** a step output `output/de.csv` whose header is `gene,log2FoldChange,padj`, with the description `Differential expression of treated against control`
- **WHEN** the pipeline indexes it
- **THEN** the embedded text names the path, `csv`, the step title, the description, and the three column names

#### Scenario: A file with no note has no embedded text

- **GIVEN** a step output that the step agent did not describe
- **WHEN** the pipeline indexes it
- **THEN** the harness asks for no embedding for that file, and its item exists

### Requirement: The search reads the items and the notes that the view holds

`workspace_search` SHALL read, in one statement, the items and the notes of the own analysis, of every other analysis of the project of the scope, and of each index root of the view. It SHALL rank no note of another embedding width. A session of an index root scope SHALL read the rows of its index root only. Before it returns, the search SHALL ask the port for the analyses of its hits that the list does not name, and SHALL drop each hit whose analysis the view does not name.

#### Scenario: A search finds the output of another analysis of the project

- **GIVEN** analyses `A` and `B` of project `P`, a person who can read both, and a note of `B` on `runs/r1/de/output/de.csv`
- **WHEN** the conversation agent of `A` searches for `differential expression`
- **THEN** a hit gives the path `/B/runs/r1/de/output/de.csv` with `fromAnalysis` of `B`

#### Scenario: A search does not reach another project

- **GIVEN** a note of analysis `D` of project `Q`
- **WHEN** the conversation agent of `A` of project `P` searches
- **THEN** no hit names `D`

#### Scenario: A search finds the notes of the index roots of the view

- **GIVEN** a view that names the index root `src1`, and a note on a group of `src1`
- **WHEN** the conversation agent searches for that group
- **THEN** a hit gives the group of `src1` with its facts

### Requirement: A removal deletes the items and the notes

The purge of an analysis SHALL delete its items, its notes, and its record. The removal of an index root SHALL delete its items and its notes, and a replace of the notes of an index root with no profile row SHALL write nothing.

#### Scenario: A removed index root leaves no hit
- **WHEN** the embedder calls `removeIndexRootProfiles` for `src2`
- **THEN** no item and no note of `src2` remains

### Requirement: The writers of the notes are harness code paths

The notes SHALL be written only by the post-step pipeline, the run agent, and the profiles. A profile SHALL replace only the notes of its owner, and after two replaces of one owner end, in any order, the owner SHALL hold the notes of the one that started later. No agent SHALL have a tool that writes a note into the index. A failure of a note or of an embedding SHALL NOT fail a step or a profile.

#### Scenario: Sandbox agents have no index tool
- **WHEN** the tools of a sandbox agent are inspected
- **THEN** no tool writes an item or a note

#### Scenario: A profile replaces only its own notes
- **GIVEN** the notes of the profiles of the index roots `src1` and `src2`
- **WHEN** the profile of `src1` ends again
- **THEN** the notes of `src2` stay, and each item of `src1` stays

## MODIFIED Requirements

### Requirement: A file that the conversation writes is indexed when it is written

The write of a file by the conversation agent or by a script SHALL write its item, with the owner of the write and the column names of a table. It SHALL ask for no embedding. A failure SHALL be logged and SHALL NOT fail the write.

#### Scenario: A derived table is searchable
- **WHEN** a script of the conversation of analysis `A` writes the derived table `conversation-sessions/t1/top.csv`
- **THEN** a search of `A` for a column name of that table gives that path

### Requirement: The search ranks each row of its reach, within a stated bound

The search SHALL rank each note of its reach that has an embedding by the cosine distance, with no approximate index, and SHALL match the query on each item of its reach. Thus its cost grows with the items and the notes of the reach. The harness SHALL state a bound of 50,000 items for the reach of one search. When a search reads more items than the bound, the harness SHALL log a warning with the count and the project.

#### Scenario: A project past the bound is visible
- **GIVEN** a project whose reach holds more than 50,000 items
- **WHEN** an agent of the project searches
- **THEN** the search gives its hits, and a warning names the project and the count of the items

### Requirement: An exact match on the path and the column names comes first

The search SHALL first match the query, with no regard to case, as one of the column names of an item, as one of the column names of a group, or as a part of the path of an item, on the same reach, and SHALL give those hits first, also for an item with no note. The semantic hits SHALL fill the rest up to the limit, with no hit twice. A hit of an item with no note of its own SHALL give the words of its group.

#### Scenario: A column name finds its table
- **GIVEN** an item of a table with the column `padj`
- **WHEN** an agent searches for `padj`
- **THEN** the first hit is that table, with the match kind `column`

#### Scenario: A file of a group whose header nobody read
- **GIVEN** a profile with a group of 3,000 tables, and a header read of `raw/s1.csv` only, with the column `padj`
- **WHEN** an agent searches for `padj`
- **THEN** a hit with the match kind `column` gives the group with its pattern and its count
- **AND** it says that the columns are those of the group, read from `raw/s1.csv`, and no other table of the group is a hit

#### Scenario: One plot of a described group
- **GIVEN** a step with 40 plots and one note on their group
- **WHEN** an agent searches for the name of one plot
- **THEN** the first hit is that plot, with the words of the note of the group

### Requirement: A hit shows the facts of its row, never the embedded text

A file hit SHALL give the canonical path (`/{analysisId}/...` or `/project/{indexRootId}/...`), the type, the score and the kind of the match, the description cut to 400 characters, the run and the step, the size, the data type and the format, and the marker `fromAnalysis` for an item of another analysis. A pattern hit SHALL give its owner and its facts in place of a path. A hit SHALL NOT give the embedded text.

#### Scenario: An own hit has no marker

- **WHEN** the conversation agent of `A` gets a hit of an item of `A`
- **THEN** the hit has no `fromAnalysis`, and it has no embedded text

### Requirement: The rows of an analysis follow its project

Where the harness takes a scope from a host, it SHALL set the record of the analysis to the project of the scope when the record names another project. A move SHALL be one update of the record of the analysis, SHALL change no item and no note, and SHALL write nothing when the record names the project. An embedder that moves an analysis to another project outside a turn SHALL call `moveAnalysisToProject({ analysisId, projectId })`, which moves the analysis at once.

#### Scenario: A moved analysis is searched in its new project

- **GIVEN** analysis `A` with items, whose record names project `P`, which the embedder moved to project `Q`
- **WHEN** a host opens a turn of `A` with a scope of `Q`
- **THEN** the record of `A` names `Q`, a search of an analysis of `Q` can give the rows of `A`, and no item and no note of `A` changed

#### Scenario: An embedder moves the analysis when it moves it to another project

- **GIVEN** analysis `A` with items, whose record names project `P`
- **WHEN** the embedder moves `A` to project `Q` and calls `moveAnalysisToProject`
- **THEN** a search of `Q` can give the rows of `A`, and a search of `P` gives none

### Requirement: A write of the rows of an analysis does not move it

A write of the items or the notes of an analysis SHALL make the record of the analysis only when the analysis has none. A writer whose scope started before a move SHALL NOT move the analysis back.

#### Scenario: A writer of the old project does not move the analysis back

- **GIVEN** analysis `A` that moved from project `P` to project `Q`, and a run of `A` that started under `P`
- **WHEN** the run writes items of `A`
- **THEN** the record of `A` names `Q`, and a search of `P` gives no item of `A`

## REMOVED Requirements

### Requirement: A raw file is indexed with a deterministic text and stays out of the default search
**Reason**: A file with no note has no embedded text, thus no tier is necessary to keep it out of the search by meaning.
**Migration**: A search for a part of its path or for a column name gives the file. The option `includeRaw` goes.

### Requirement: The rows of an old release move into the index of the project
**Reason**: The tables `search_*` go with the migration.
**Migration**: An analysis that no host opened since that release loses the descriptions of its outputs in the search. Its files, its runs, and its reports stay.

### Requirement: The index of a project holds the rows of its analyses and of its sources
**Reason**: The item record changes what it states.
**Migration**: See the requirement "A note has one target and one owner".

### Requirement: The embedded text is the facts of the row
**Reason**: The item record changes what it states.
**Migration**: See the requirement "The embedded text is the words of a note and the facts of its item".

### Requirement: The search reads the rows that the view holds
**Reason**: The item record changes what it states.
**Migration**: See the requirement "The search reads the items and the notes that the view holds".

### Requirement: A removal deletes the rows
**Reason**: The item record changes what it states.
**Migration**: See the requirement "A removal deletes the items and the notes".

### Requirement: The writers of the index are harness code paths
**Reason**: The item record changes what it states.
**Migration**: See the requirement "The writers of the notes are harness code paths".
