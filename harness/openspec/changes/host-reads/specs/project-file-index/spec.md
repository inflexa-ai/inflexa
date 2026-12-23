# Spec Delta

## ADDED Requirements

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

The harness SHALL give, for one analysis and a list of paths below it, the own note of each file that has one, by path: the description, the kind, and the warning. A file with no own note SHALL have no entry, because the words of a group do not say what one file is. The read SHALL send one statement for each page of at most 1,000 paths, and none for an empty list. The host checks the access to the analysis.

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

## MODIFIED Requirements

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
