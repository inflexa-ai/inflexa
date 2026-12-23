# project-file-index Specification

## Purpose
Defines the file index of a project: one row for each file that an analysis of
the project made or a profile annotated, for each summary and synthesis, and for
each pattern of a profile, with real columns, an embedded text of the facts of
the row, and a search over the view of a session.

## Requirements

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

The embedded text of the note of an item SHALL be the path, the kind and the format, the step title, the title of the file, the words with the warning, and the column names of a table, each present part joined with ` | `. It SHALL hold no byte of the file beyond the header that gives the column names, and no stand-in sentence for a missing description.

#### Scenario: A table embeds its column names

- **GIVEN** a step output `output/de.csv` whose header is `gene,log2FoldChange,padj`, with the title `Treated vs control, all genes` and the description `Differential expression of treated against control`
- **WHEN** the pipeline indexes it
- **THEN** the embedded text names the path, `csv`, the step title, the title of the file, the description, and the three column names

#### Scenario: A file with no note has no embedded text

- **GIVEN** a step output that the step agent did not describe
- **WHEN** the pipeline indexes it
- **THEN** the harness asks for no embedding for that file, and its item exists

#### Scenario: A title is in the embedded text

- **GIVEN** a figure with the title `Volcano, basaloid vs SCC`
- **WHEN** the pipeline indexes it
- **THEN** the embedded text names the title before the description

### Requirement: The search reads the items and the notes that the view holds
The search SHALL read, in one statement, the items and the notes of the own analysis, of every other analysis of the project of the scope, and of each index root of the view. It SHALL rank no note of another embedding width. A session of an index root scope SHALL read the rows of its index root only. A session of a project scope has no own analysis, and SHALL read the rows of each analysis of the project and of each index root of the view. Before the statement, the search SHALL ask the port for each analysis of the project that the list does not name, at most 50 in one ask, and SHALL read only the analyses that the view names. It SHALL refuse a project with more than 2,000 analyses with an error that names the limit.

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

### Requirement: An agent and a person search through one function
The harness SHALL export one function that searches the files that a session can read, and `workspace_search` SHALL call it. The function SHALL take the reach from the read view of the session, and SHALL give each hit with its canonical path, its owner, and the marker of another analysis. A failed view, a failed decision, and a failed query SHALL each be an error value.

#### Scenario: The tool and a host get the same hits
- **GIVEN** a session in analysis `A`, and outputs of `A`, of another analysis of the project, and of a drive
- **WHEN** the tool searches for `padj` with no embedding, and a host calls the function with the same session and text
- **THEN** both give the same files in the same order

#### Scenario: A person searches a project with no analysis open
- **GIVEN** the analyses `A` and `B` of project `P`, each with an output that has the column `padj`
- **WHEN** a host searches for `padj` with the scope of the project `P`
- **THEN** the hits are the outputs of `A` and `B`, each with the id and the name of its analysis

#### Scenario: The view fails
- **WHEN** the port of the view rejects
- **THEN** the search gives an error value and no hit

### Requirement: A search gives no hit that the session cannot read
The search SHALL give a hit of an analysis only when the read view names it, a hit of an index root only when the view holds it, and no file below the hidden directory of the harness. The harness SHALL decide the analyses before the statement, and the statement SHALL read no row of an unreadable one, thus no cursor names it. One answer of the port for each analysis SHALL give the reach and decide the hits.

#### Scenario: An analysis that the view does not name
- **GIVEN** an analysis `E` whose record names the project `P`, and a view that does not name `E`, also when it is asked
- **WHEN** a person searches `P` for a file of `E` with a limit of 1, and a readable analysis has a match too
- **THEN** the hit is the file of the readable analysis, and no hit names `E`

#### Scenario: The copy of an unreadable output in a drive that the view does not hold
- **GIVEN** an output of `E` and its copy in the drive `d1`, and a view that names neither
- **WHEN** a person searches for that output by its path and by its column
- **THEN** there is no hit

#### Scenario: The copy of an unreadable output in a drive that the view holds
- **GIVEN** an output of `E` with a note and its copy in the drive `d1`, and a view that holds `d1` and does not name `E`
- **WHEN** a person searches for that output
- **THEN** the one hit is the file of `d1` at its path in the drive, with no word of the note, no run, no step, and no marker of `E`

#### Scenario: A right that ends during a search
- **GIVEN** an analysis that the port names in the first ask of a search, and in no later one
- **WHEN** a person searches for two files of it with a limit of 1
- **THEN** the search asks for it one time, and the page holds the first file

#### Scenario: The copy of an output of an analysis that only an ask names
- **GIVEN** a readable output of an analysis that the list of the view does not name, and its copy in a drive of the view
- **WHEN** a person reads each page with a limit of 1, or searches for only the files of a drive
- **THEN** no hit is the copy

#### Scenario: A project with more than 2,000 analyses
- **WHEN** a session searches a project with 2,001 analyses
- **THEN** the search gives the error `too_many_analyses` with the limit of 2,000, and asks the port for none of them

#### Scenario: The cursors of a search beside unreadable files
- **GIVEN** matches of analyses that the view does not name before, between, and after two readable matches
- **WHEN** a person reads each page with a limit of 1
- **THEN** each page holds one readable match, and each cursor names a readable match

### Requirement: A search by name calls no model and has pages
A search with no embedding SHALL call no model. It SHALL give the matches on a column name and on a part of the path, limited to the types that the caller names, in pages of 1 to 100 hits. `nextCursor` SHALL name the last match that the page read, and SHALL be `null` when no match is left. A limit that is no whole number SHALL lose its fraction.

#### Scenario: The pages hold each match one time
- **GIVEN** seven files that match, two of them with the same path in two analyses
- **WHEN** a host reads each page with a limit of 3 and the cursor of the page before
- **THEN** the pages hold the seven files in the order of one search with a limit of 100, and no file two times

#### Scenario: A last page that is exactly full
- **GIVEN** four files that match
- **WHEN** a host reads each page with a limit of 2
- **THEN** there are two pages, and `nextCursor` of the second is `null`

#### Scenario: A page after an unreadable match
- **GIVEN** matches of an analysis that the view does not name between two readable matches
- **WHEN** a host reads each page
- **THEN** the pages hold both readable matches, and no match of that analysis

#### Scenario: Only some types
- **WHEN** a person searches with the types `output` and `output-group`
- **THEN** each hit has one of the two types

#### Scenario: A bad cursor
- **WHEN** a host gives a cursor that no page gave and that does not decode
- **THEN** the search gives the error `invalid_cursor`, and sends no statement

### Requirement: A search by meaning is the choice of the caller
The function SHALL rank by meaning only when the caller gives the embedding of the text, and it SHALL make no embedding itself. Such a search SHALL give the exact matches first and `nextCursor` `null`, because its limit is a cut of a rank and not a page of a list.

#### Scenario: A search with an embedding
- **WHEN** the tool of the agent gives the text and its embedding
- **THEN** the exact matches come first, the nearest notes fill the limit, and `nextCursor` is `null`

### Requirement: A host reads the notes of a list of paths
The harness SHALL give, for one analysis and a list of paths below it, the own note of each file that has one, by path: the title, the description, the kind, and the warning. A note from before the titles SHALL give no title. A file with no own note SHALL have no entry, because the words of a group do not say what one file is. The read SHALL send one statement for each page of at most 1,000 paths, and none for an empty list. The host checks the access to the analysis.

#### Scenario: A file with its own note
- **GIVEN** a table with a note, in a group that has a note too
- **WHEN** a host asks for its path
- **THEN** the entry of the path holds the note of the table

#### Scenario: A path with no note of its own
- **WHEN** a host asks for one plot of a described group, the summary of a step, a path with no file, and a file of another analysis
- **THEN** the answer has no entry for them

#### Scenario: A page of results
- **WHEN** a host asks for 200 paths, and then for an empty list
- **THEN** one statement gives each entry of the first list, and the second sends none

#### Scenario: A note from before the titles
- **GIVEN** a file whose note has the title `Volcano, basaloid vs SCC`, and a file whose note is from before the titles
- **WHEN** a host asks for the two paths
- **THEN** the first entry holds the title, and the second entry holds a description and no title

### Requirement: The title of a file is stored with its note

The store SHALL keep the title of the note of a file or a dataset, cleaned the same as its description, and with no space at its start and its end. Each other note SHALL hold none. A folder that a step calls a dataset, and that no metadata proves, has no item: its note is the note of a group, and its title SHALL be the name of the group.

#### Scenario: A title with a control character

- **WHEN** a note with a title that holds a line break or a bidi format character is written
- **THEN** the stored title does not hold that character

#### Scenario: A title of spaces and control characters

- **WHEN** a note whose title holds nothing after the cleaning is written
- **THEN** the note is stored with no title

#### Scenario: A folder that is no known dataset

- **GIVEN** the step outputs `output/model/part_0.bin` and `output/model/part_1.bin`
- **WHEN** the step submits a note on the dataset `output/model` with the title `Fitted model, all donors`
- **THEN** the two files have one group note, and its name is `Fitted model, all donors`

#### Scenario: A database of the earlier release

- **GIVEN** a database with notes on files, groups, dimensions, and texts
- **WHEN** the host starts this release
- **THEN** each note keeps its words and has no title
