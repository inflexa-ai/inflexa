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

The cost MUST grow in proportion to the items and the notes, also when the statistics of the database do not know the project. No part of the search compares each file with each other file, output, or note.

#### Scenario: A project past the bound is visible
- **GIVEN** a project whose reach holds more than 50,000 items
- **WHEN** an agent of the project searches
- **THEN** the search gives its hits, and a warning names the project and the count of the items

#### Scenario: A search directly after the first listing
- **GIVEN** a project whose outputs and listed files are newer than the statistics of the database
- **WHEN** a person searches by words, and then by meaning
- **THEN** the count of the rows that the search compares grows with the count of the files, not with its square

### Requirement: A file matches when it holds each word

The search MUST split the typed text into words at each ASCII character that is no letter and no digit, such as a space, `_`, `-`, `.`, and `/`, and at each change from a lower to an upper ASCII letter. It MUST split each searched text in the same way. A file or a dataset MUST match when each word is in its path, in a column name, or in its own note, with no regard to case. The words can be in different places.

#### Scenario: The separators of the name differ
- **GIVEN** the files `raw_counts.csv`, `rawCounts.csv`, and `counts/raw.tsv`
- **WHEN** a person searches for `raw counts`
- **THEN** the hits are the three files

#### Scenario: The words are in different places
- **GIVEN** a table `de.csv` with the column `padj` and a note that says `liver`
- **WHEN** a person searches for `liver padj`
- **THEN** the hit is `de.csv`

#### Scenario: One word is missing
- **WHEN** a person searches for two words, and a file holds only one of them
- **THEN** the file is not a hit by words

### Requirement: A word matches from the start of a word

A word MUST match from the start of a word, and a word of one letter, also as the last word of a quoted text, MUST match only a whole word. A text in double quotes MUST match only its words in their order with nothing between them, by the same split. A double quote with no partner MUST count as a separator.

#### Scenario: A word matches from its start
- **GIVEN** the files `counts.csv` and `discount.csv`
- **WHEN** a person searches for `count`
- **THEN** the hit is `counts.csv`

#### Scenario: A word of one letter
- **GIVEN** the files `vitamin_c.csv` and `cells.csv`
- **WHEN** a person searches for `c`
- **THEN** the hit is `vitamin_c.csv`

#### Scenario: Quoted text stays whole
- **GIVEN** the files `raw_counts.csv`, `rawCounts.csv`, `counts_raw.csv`, and `raw_x_counts.csv`
- **WHEN** a person searches for `"raw_counts"`
- **THEN** the hits are `raw_counts.csv` and `rawCounts.csv`

#### Scenario: A quote with no partner
- **GIVEN** the file `raw_counts.csv`
- **WHEN** a person searches for `"raw counts`
- **THEN** the hit is `raw_counts.csv`

### Requirement: A text with no word gives no hit by words

A typed text that holds only separators MUST give no hit by words. With no embedding, the page MUST be empty, with an empty `unread`, and the search MUST send no statement.

#### Scenario: Only separators
- **WHEN** a person searches for `---`
- **THEN** the page has no hit and no cursor, and the database receives no statement

### Requirement: A group is the hit of its note

A group MUST match on its name, its pattern, its read header, and its note, and a dimension on its name, on the column names of its places, and on its note. A file MUST NOT match through the note of its group. A hit of a file with no note of its own MUST give the words of its group.

#### Scenario: The word of a group note
- **GIVEN** a group of 3,000 files with a note that says `microarray`, and no file that says it
- **WHEN** a person searches for `microarray`
- **THEN** the one hit is the group

#### Scenario: A file of a group whose header nobody read
- **GIVEN** a profile with a group of 3,000 tables, and a header read of `raw/s1.csv` only, with the column `padj`
- **WHEN** an agent searches for `padj`
- **THEN** a hit gives the group with its pattern, its count, and `raw/s1.csv` as the file of the columns, and no other table of the group is a hit

#### Scenario: One plot of a described group
- **GIVEN** a step with 40 plots and one note on their group
- **WHEN** an agent searches for the name of one plot
- **THEN** the first hit is that plot, with the words of the note of the group

### Requirement: The best place of the words gives the order

The order of the hits by words MUST be: the whole typed text in the name with each separator as a space, each word in the name, then the hits that need the path, a column, and the note. Each word MUST count at its best place, and the weakest of these places MUST give the group of the hit. The name is the last part of a path. The hits by meaning MUST come after the hits by words, with no hit twice.

#### Scenario: The five groups
- **GIVEN** the files `raw_counts.csv`, `counts_raw.csv`, `raw/counts.csv`, a table with the column `raw_counts`, and a file with the note `raw counts`
- **WHEN** a person searches for `raw_counts`
- **THEN** the hits come in this order

#### Scenario: The weakest place counts
- **GIVEN** `liver.csv` with the note `counts`, and `x.csv` with the columns `liver` and `counts`
- **WHEN** a person searches for `liver counts`
- **THEN** `x.csv` comes before `liver.csv`

### Requirement: A search by meaning keeps places for the hits by meaning

A search with an embedding MUST keep half of its limit, without the fraction, for the hits by meaning. When fewer hits by meaning exist, the hits by words MUST take the free places, and the other way round. A file, a group, or a dimension that holds each word MUST NOT take a place of the hits by meaning. A search with no embedding MUST give only hits by words.

#### Scenario: Many weak hits by words
- **GIVEN** 30 files whose path holds `cell type`, and a table with a note that is near in meaning and holds no word of it
- **WHEN** an agent searches for `cell type` with a limit of 8
- **THEN** the first 7 hits are hits by words, and the last one is the table

#### Scenario: Many hits of the two kinds
- **GIVEN** 10 files that hold each word, and 10 files that only the meaning finds
- **WHEN** an agent searches with a limit of 8
- **THEN** 4 hits by words come first, then the 4 nearest hits by meaning, and none of these holds each word

### Requirement: A hit says which word is where

Each hit MUST give `why`, one entry for each word in the typed order, with `word`, `place`, `text`, `start`, and `length`. `place` MUST be `name`, `path`, `column`, or `note`, the best place of the word. `text` MUST be the name, the path, the real name of the first column of the header that holds the word, or the sentence of the note. `text.slice(start, start + length)` MUST be the part that the word matched.

#### Scenario: The part to mark
- **GIVEN** the file `rawCounts.csv`
- **WHEN** a person searches for `count`
- **THEN** `why` has the place `name`, the text `rawCounts.csv`, the start 3, and the length 5

#### Scenario: The column has a different case
- **GIVEN** a table with the column `TP53`
- **WHEN** a person searches for `tp53`
- **THEN** `why` has the place `column` and the text `TP53`

### Requirement: The reason of a hit is short, and a hit by meaning has none

A sentence of a note with more than 400 characters MUST be cut around the word. A hit by meaning MUST have an empty `why`.

#### Scenario: A long note
- **GIVEN** a note with one sentence of 2,000 characters and the word near its end
- **WHEN** a person searches for the word
- **THEN** the text has at most 400 characters, and the part to mark is in it

#### Scenario: A hit by meaning
- **WHEN** a search with an embedding gives a file that does not hold each word
- **THEN** the hit has an empty `why` and a score

### Requirement: A search takes at most 16 words

A search with more than 16 different words MUST give the error `too_many_words` with the limit, and MUST send no statement. A quoted text MUST count as one word. The same word two times MUST count one time.

#### Scenario: Seventeen words
- **WHEN** a person searches for 17 different words
- **THEN** the result is the error `too_many_words` with the limit 16

### Requirement: A hit gives the time of its file

A hit of a file or of a dataset MUST give `fileTime` in ISO 8601. For a file that the host listed, it MUST be the time of the last change that the host gave. For a file that the harness wrote, it MUST be the time of the first write. A hit of a group or of a dimension MUST give `null`.

#### Scenario: A file of a drive and an output
- **GIVEN** a file of a drive that changed on 2026-11-01, and an output that a step wrote on 2026-12-01
- **WHEN** a search finds both
- **THEN** the first hit has the time of 2026-11-01, and the second hit has the time of 2026-12-01

### Requirement: A hit gives the title of its own note

A hit of a file or of a dataset MUST give `title`, the title of its own note. It MUST be `null` when the file has no own note, when its note has no title, and when it only has the note of its group. A hit of a group or of a dimension MUST give `null`. The search MUST NOT match a word on a title.

#### Scenario: A file with a title
- **GIVEN** a file whose note has the title `Volcano, basaloid vs SCC`
- **WHEN** a search finds the file by its name
- **THEN** the hit has this title

#### Scenario: A file with only the note of its group
- **GIVEN** a file of a group with a note, and no note on the file
- **WHEN** a search finds the file by its name
- **THEN** the hit has the words of the note of the group, and its title is `null`

### Requirement: A page names the index roots that the search did not read

Each page MUST give `unread`: each index root of the view that the search did not read, with `indexRootId`, `name`, and `reason`. The reason MUST be one of:

- `not_indexed`: no listing ran, and the search holds no file of the index root
- `indexing`: the first index runs, and it saved no listing yet
- `failed`: the last index failed before it saved its listing

#### Scenario: An index that fails after its listing
- **GIVEN** an index root whose index saved its listing, and then failed
- **WHEN** a person searches
- **THEN** the index root is not in `unread`

#### Scenario: A failed index root with files of an earlier index
- **GIVEN** an index root with files, whose last index failed before its listing
- **WHEN** a person searches for one of the files
- **THEN** the page has the hit, and `unread` has the index root with `failed`

#### Scenario: A new index of an index root with files
- **GIVEN** an index root with files, whose next index runs
- **WHEN** a person searches
- **THEN** the index root is not in `unread`

### Requirement: The list of the index roots that were not read tells no secret

`unread` MUST NOT name an index root that the view does not hold, and MUST NOT give the error of a failed index.

#### Scenario: An index root that the person cannot read
- **GIVEN** an index root of the project that the view does not hold, and that no index read
- **WHEN** a person searches with zero hits
- **THEN** `unread` does not name it

### Requirement: The agent knows that a file can be in an index root that was not read

The tool of the agent MUST give the list of the index roots that the search did not read. It MUST say that a file that no hit shows can be in one of them.

#### Scenario: An agent searches while the first index runs
- **GIVEN** an index root of the view whose first index runs
- **WHEN** the agent searches for a file and gets no hit
- **THEN** the result names the index root and says that the file can be in it

### Requirement: A hit shows the facts of its row, never the embedded text

A file hit SHALL give the canonical path (`/{analysisId}/...` or `/project/{indexRootId}/...`), the type, the score, the reason of the match, the time of the file, the description cut to 400 characters, the run and the step, the size, the data type and the format, and the marker `fromAnalysis` for an item of another analysis. A pattern hit SHALL give its owner and its facts in place of a path. A hit SHALL NOT give the embedded text.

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

The harness SHALL keep the notes of agents apart from the items. A note SHALL have one target: an item, a group with its pattern and its count, or a dimension. It SHALL have one owner: an analysis or an index root. The note of an index root belongs to the drive, and the note of an analysis belongs to the project of that analysis. The harness SHALL hold the project of an analysis in one record, not in its notes. A folder of a drive that an agent calls a dataset, and that no metadata proves, has no item. Its note SHALL be a group note over the files of the folder. A note SHALL hold its words, and an embedding when one exists.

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

#### Scenario: A folder of a drive that no metadata proves
- **GIVEN** a folder `slides` of the index root `src1` with two images and no metadata of a dataset
- **WHEN** the profile describes `slides` as a dataset
- **THEN** a group note over the two images holds the words, and a search by those words finds it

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
A search with no embedding SHALL call no model. It SHALL give the matches by words, limited to the types that the caller names, in pages of 1 to 100 hits. `nextCursor` SHALL name the last match that the page read, and SHALL be `null` when no match is left. A limit that is no whole number SHALL lose its fraction.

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
The function SHALL rank by meaning only when the caller gives the embedding of the text and the lowest similarity of its model, and it SHALL make no embedding itself. Such a search SHALL give the hits by words first and `nextCursor` `null`, because its limit is a cut of a rank and not a page of a list.

#### Scenario: A search with an embedding
- **WHEN** the tool of the agent gives the text and its embedding
- **THEN** the hits by words come first, then the hits by meaning, and `nextCursor` is `null`

### Requirement: A host reads the notes of a list of paths
The harness SHALL give, for one analysis and a list of paths below it, the own note of each file that has one, by path: the title, the description, the kind, and the warning. A note from before the titles SHALL give no title. A file with no own note SHALL have no entry, because the words of a group do not say what one file is. The read SHALL send one statement for each page of at most 1,000 paths, and none for an empty list. A page SHALL read the outputs of the analysis at most one time, also when the statistics of the database do not know the analysis. The host checks the access to the analysis.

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

#### Scenario: A list of paths directly after a mass write
- **GIVEN** an analysis whose outputs are newer than the statistics of the database, and whose drive has a new mount id
- **WHEN** a host asks for the notes of 100 paths
- **THEN** the count of the rows that the read compares does not grow with the outputs of the analysis times the paths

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

### Requirement: A weak note is no hit by meaning

A search by meaning SHALL give no hit by meaning whose cosine similarity is below the lowest similarity of the embedding model. For a model with no such value, it SHALL give at most the 5 nearest hits by meaning. The hits by words SHALL take the places that this leaves free, and a hit by words SHALL stay at each similarity. The rule SHALL be the same for an agent and for a host.

#### Scenario: A text that fits nothing
- **GIVEN** a model with the lowest similarity 0.6, and notes that are all below it for the text
- **WHEN** a person searches by meaning, and no file holds the words
- **THEN** the search gives no hit

#### Scenario: Only the near notes
- **GIVEN** a model with the lowest similarity 0.6, and notes at 0.9, 0.6, and 0.5
- **WHEN** a person searches by meaning
- **THEN** the hits by meaning are the notes at 0.9 and 0.6

#### Scenario: The hits by words take the free places
- **GIVEN** 10 files that hold each word, and 10 notes that are all below the lowest similarity
- **WHEN** an agent searches with a limit of 8
- **THEN** the search gives 8 hits by words

#### Scenario: A weak hit by words stays
- **GIVEN** a file that holds each word, with a note below the lowest similarity
- **WHEN** an agent searches for the words
- **THEN** the file is a hit

#### Scenario: A model with no value
- **GIVEN** a model with no lowest similarity, and 10 notes that hold no word of the text
- **WHEN** a person searches by meaning with a limit of 50
- **THEN** the search gives the 5 nearest notes

### Requirement: Each hit names its owner

Each hit SHALL give the name of the analysis or of the index root that owns it, from the read view that decided the hit. The name SHALL be `null` only for a hit of the own analysis of the session, because the view does not name it.

#### Scenario: A search of a project
- **GIVEN** the analysis `A` with the name `Relapse` and the index root `d1` with the name `Cohort` in project `P`, each with a file that matches
- **WHEN** a person searches `P`
- **THEN** the hit of `A` has the owner name `Relapse`, and the hit of `d1` has the owner name `Cohort`

#### Scenario: A file of the own analysis
- **WHEN** a session of analysis `A` gets a hit of `A`
- **THEN** the owner name of the hit is `null`

### Requirement: A search finds a file of a protected index root by its name and its path only
For an index root that the view gives as `protected`, a word of the query MUST match only the name and the path of a file. No note, title, name of a column, or embedding of the index root reaches the hits, their order, their count, or the cursor.

The hit has a `null` title, empty words, `descriptionOf` with the value `none`, and a `null` kind. A group and a dimension of the index root give no hit, because a note gives their names.

#### Scenario: A word is only in the note or in a column

- **GIVEN** a file `raw/a.csv` in a protected index root, with the column `padj` and a note that says "treated"
- **WHEN** a person or an agent searches for `padj` or for `treated`
- **THEN** the file is no hit

#### Scenario: A word is in the path

- **GIVEN** the same file
- **WHEN** a person searches for `raw`
- **THEN** the file is a hit with no title, no words, and no kind, and its `why` names the path

#### Scenario: The meaning is near

- **GIVEN** a note in a protected index root with the embedding of the query, and a note in an open index root that is less near
- **WHEN** a search by meaning has the limit 1
- **THEN** the hit is the file of the open index root

#### Scenario: A group and a dimension

- **GIVEN** a protected index root with a note on a group and a note on a dimension, and each name holds the word
- **WHEN** a person searches for that word
- **THEN** neither one is a hit

### Requirement: An output on a protected index root obeys the rule of the index root
The rule MUST apply to each file and each note of an analysis with `outputsProtected` in the view, or whose output place is not an open index root of the view. It MUST also apply to an output whose stored copy is in an index root that is not an open index root of the view.

A group of outputs obeys the rule when one of its files does. A dimension of an analysis obeys the rule when one file of the analysis does.

#### Scenario: The outputs of an analysis are on a protected drive

- **GIVEN** an analysis whose outputs are stored in a protected index root, and an output with a note and a column
- **WHEN** a person searches for a word of the note, of the column, and of the path
- **THEN** only the search for the word of the path gives the output, with no title and no words

#### Scenario: The mount of the protected drive is gone

- **GIVEN** an output whose stored copy is in an index root that the view does not name, and a view with no output place
- **WHEN** a person searches for a word of its note
- **THEN** the output is no hit

#### Scenario: The mount is gone, and no copy was recorded

- **GIVEN** an output with no recorded copy, and a view with no output place and with `outputsProtected` for its analysis
- **WHEN** a person searches for a word of its note, and then for a word of its path
- **THEN** only the search for the word of the path gives the output

#### Scenario: The output place moved to an open drive

- **GIVEN** an old output with its copy on the protected drive, and a new output with its copy on the open drive
- **WHEN** a person searches for a word that both notes hold
- **THEN** only the new output is a hit

#### Scenario: An output with no stored copy

- **GIVEN** an output with no stored copy, in an analysis with no output place
- **WHEN** a person searches for a word of its note
- **THEN** the output is a hit with its title and its words

### Requirement: An output that its open output place lists again is open
A new mount gives a drive a new index root id. An output whose stored copy names an index root that the view does not have MUST be open again when the output place of its analysis in the view is an open index root, and that index root lists the file at the place of the output with the recorded version, size, and shape. An output whose stored copy names a protected index root of the view stays protected.

#### Scenario: A new mount of an open drive

- **GIVEN** an output whose stored copy names an index root that is gone, and a view with the output place in a new open index root over the same drive
- **WHEN** the listing of the new index root ends
- **THEN** the output is a hit for a word of its note again

#### Scenario: Another version of the file

- **GIVEN** a listed file at the place of the output with another version or another size
- **WHEN** a person searches for a word of the note
- **THEN** the output is no hit

#### Scenario: A drive that the view still names as protected

- **GIVEN** an output whose stored copy is in a protected index root of the view, and an open output place that lists a file at the same path, version, and size
- **WHEN** a person searches for a word of the note
- **THEN** the output is no hit, because a version is unique in one index root only

#### Scenario: A file in another index root

- **GIVEN** an open index root that is not the output place of the analysis, with a file at the same path, version, and size
- **WHEN** a person searches for a word of the note
- **THEN** the output is no hit

### Requirement: The notes of a list of paths obey the rule of the search
The read of the notes of a list of output paths MUST take the index roots, the output place, and `outputsProtected` of the view. It MUST give a note only when a search of the same view can give it.

#### Scenario: One path on a protected drive

- **GIVEN** three outputs with notes: one with its copy in an open index root, one with its copy in a protected one, and one with no copy
- **WHEN** a host reads the notes of the three paths
- **THEN** the answer holds the first and the third note only

#### Scenario: The outputs of the analysis are protected

- **WHEN** a host reads the notes with `outputsProtected`, or with an output place that is no open index root
- **THEN** the answer is empty

### Requirement: The rule of a protected index root changes reads only
The profile of a protected index root MUST write the same items and the same notes as the profile of an open one.

#### Scenario: The profile of a protected drive

- **WHEN** the profile of a protected index root ends
- **THEN** its notes are stored with their titles and their embeddings

### Requirement: The answer names the index roots that it searched by name only
A page of the search MUST name each protected index root of the view in `namesOnly`, with its id and its name, also when it has no hit. A text with no word makes no search by words, thus its page names none. The search tool of the agent MUST give the same index roots with a sentence that says what is left out.

#### Scenario: A project with one protected drive

- **GIVEN** a view with the protected index root "Clinic" and the open index root "Shared"
- **WHEN** a person searches by words, and then by meaning
- **THEN** each page names "Clinic" in `namesOnly`, and not "Shared"

#### Scenario: A project with no protected drive

- **WHEN** a person searches a project whose index roots are all open
- **THEN** `namesOnly` is empty, and the agent reads no sentence about it

### Requirement: A hit by words of another analysis comes after an equal one of this analysis

This rule MUST order the hits by words only. In a session of an analysis, the hits by words of another analysis MUST come after the other hits by words with the same weakest place. A better place MUST still come first, and the pages MUST have the same order. A session of a project or of an index root has no own analysis, thus the owner MUST NOT change its order. The hits by meaning MUST keep the order of their similarity, thus a file of another analysis can come before a file of this one there, with its mark.

#### Scenario: An old approach has the first path

- **GIVEN** `a_padj.csv` in the analysis `B`, `z_padj.csv` in the analysis `A`, and `m_padj.csv` in a drive
- **WHEN** an agent of `A` searches for `padj`
- **THEN** the hits come in the order `m_padj.csv`, `z_padj.csv`, `a_padj.csv`

#### Scenario: A better place in another analysis

- **GIVEN** `padj.csv` in the analysis `B`, and a table of the analysis `A` with only a column `padj`
- **WHEN** an agent of `A` searches for `padj`
- **THEN** the file of `B` comes first

#### Scenario: A person searches the project

- **GIVEN** the files of the first scenario
- **WHEN** a person searches the project with no analysis open
- **THEN** the hits come in the order of their paths

#### Scenario: Pages of one file

- **WHEN** a host reads the search of the first scenario in pages with a limit of 1
- **THEN** the pages hold each file one time, in the order of one search

#### Scenario: A small limit and an embedding

- **GIVEN** the files of the first scenario, where the note of `a_padj.csv` is nearer to the search than the note of `z_padj.csv`, and `m_padj.csv` has no note
- **AND** two files that only the meaning finds: a near one of `B` and a less near one of `A`
- **WHEN** an agent of `A` searches for `padj` with an embedding and a limit of 4
- **THEN** the hits by words are `z_padj.csv` and `m_padj.csv`, and then comes the file of `B` before the file of `A`

### Requirement: A group with no words is open with the file of its header

A group of an index root that no agent described speaks only through the header of one file. A search SHALL give such a group, and a read of a stored profile SHALL show its header, only when its open index root lists that file and no protected index root of the view lists its key. This SHALL hold beside the rule of the files of the group. The facts SHALL give such a group only the header of a file whose row names the group.

#### Scenario: A file of a lost group is in a protected drive too

- **GIVEN** an open index root whose described group matches no file now, and whose file `a.csv` keeps that group and is in a protected index root of the view too
- **WHEN** the facts put `a.csv` into a new group, and an agent searches for a column of `a.csv` or reads the profile
- **THEN** the search gives no group, and the profile gives the item with no header

#### Scenario: A new file takes the path of a header

- **GIVEN** the facts of an open index root with a new group whose header is the one of `a.csv`
- **WHEN** `a.csv` moves into a protected index root of the view, another file takes its path, and an agent searches for a column of the old `a.csv`
- **THEN** the search gives no group

#### Scenario: A new group in an open index root

- **GIVEN** an open index root with new tables of one pattern, and no profile
- **WHEN** the facts are saved, and an agent searches for a column of the tables
- **THEN** the search gives the group
