## ADDED Requirements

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
