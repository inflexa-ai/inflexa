## MODIFIED Requirements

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
