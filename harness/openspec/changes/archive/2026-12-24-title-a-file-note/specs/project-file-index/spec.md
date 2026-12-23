# Spec Delta

## MODIFIED Requirements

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

## ADDED Requirements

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
