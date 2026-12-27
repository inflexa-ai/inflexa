# project-file-index

## REMOVED Requirements

### Requirement: One file gives one hit
**Reason**: The key says which file it is, and the words hang on the key.
**Migration**: "One file gives one hit, at its place now".

### Requirement: A note has one target and one owner
**Reason**: The words about one file have no owner but the file.
**Migration**: "A note hangs on what it is about".

### Requirement: A removal deletes the items and the notes
**Reason**: The words of a file can belong to a file that is in another drive now.
**Migration**: "A purge deletes the words of an analysis", and "The removal of a drive deletes its listing and its words" of the project-items spec.

### Requirement: The writers of the notes are harness code paths
**Reason**: A profile no longer owns each note of its drive.
**Migration**: "Only harness code writes a note".

### Requirement: An output on a protected index root obeys the rule of the index root
**Reason**: The rights come from the drives that list the file now.
**Migration**: "The rights on the words of a file come from the drives that list it now".

### Requirement: An output that its open output place lists again is open
**Reason**: A new mount gives the same key, thus no comparison of a path, a version, and a size is left.
**Migration**: "The rights on the words of a file come from the drives that list it now".

### Requirement: The notes of a list of paths obey the rule of the search
**Reason**: The rule reads the listing and not the output place.
**Migration**: "The read of a list of paths has the rights of the search".

## ADDED Requirements

### Requirement: The read of a list of paths has the rights of the search

The read of the notes of a list of output paths MUST take the index roots of the view, the output place, and `outputsProtected`. It MUST give a note only when a search of the same view can give it: for an output with a key by the index roots that list the key, and for an output with no key by its analysis.

#### Scenario: One path on a protected drive

- **GIVEN** three outputs with notes: one whose key an open index root lists, one whose key a protected one lists, and one with no key
- **WHEN** a host reads the notes of the three paths
- **THEN** the answer holds the first and the third note only

#### Scenario: The outputs of the analysis are protected

- **WHEN** a host reads the notes of outputs with no key, with `outputsProtected` or with an output place that is no open index root
- **THEN** the answer is empty

### Requirement: One file gives one hit, at its place now

A stored output and the listed file with its key SHALL be one hit. When the view lists the key at the own place of the output, which is its path below the output place of its analysis, the hit SHALL be the output, with its path below the analysis. When the view lists the key only at other places, the hit SHALL be the listed file, with the words that its reader has a right to, and with the run and the step of the output when the view names the analysis. An output with no key and the listed file at its own place SHALL be one hit, the output. The search SHALL drop the other one before its limit. In a project that does not hold the analysis, the file of the drive SHALL be found by its path and its columns, with no word of a step.

#### Scenario: One drive, two projects, one output
- **GIVEN** the drive `d1` that the projects `P` and `Q` mount, and analysis `A` of `P` whose output place is the folder `out/A` of `d1`
- **AND** the stored output `runs/r1/de/output/de.csv` of `A` with the column `padj` and a note
- **WHEN** an agent of `A`, an agent of another analysis of `P`, and an agent of `Q` search for `padj` with a limit of 1
- **THEN** the first gets `/A/runs/r1/de/output/de.csv` with the note
- **AND** the second gets the same path with the note and the marker of `A`
- **AND** the third gets `/project/d1/out/A/runs/r1/de/output/de.csv` with no word of the note, no run, and no step

#### Scenario: An output that moved
- **GIVEN** a stored output of `A` with a note
- **WHEN** a person moves the file to `shared/de.csv` of the drive `d2` of the project, and a look at `d2` runs
- **THEN** the one hit is `/project/d2/shared/de.csv` with the note, the run, and the step

#### Scenario: A sibling past the list of the view
- **GIVEN** an analysis `B` of `P` that the list of the view does not name, and an output of `B` and its copy in `d1`
- **WHEN** an agent of `A` searches for a column of that output
- **THEN** the hits hold the path of `B` one time, and no path of `d1` for it

#### Scenario: An output place at the root of a drive
- **GIVEN** an output place with the folder `""`
- **THEN** the file `runs/r1/de/output/de.csv` of the drive and the output of the same path are one hit

### Requirement: A note hangs on what it is about

The harness SHALL keep the notes of agents apart from the items. A note about one file or one dataset SHALL hang on the key of the file. The note of an output with no key SHALL hang on the output, and it SHALL go to the key when the output gets one. A file SHALL have at most one such note, and the last writer wins. A note about a group, with its pattern and its count, and a note about a dimension SHALL have one owner: an analysis or an index root. A group note of an index root belongs to the drive, and one of an analysis belongs to the project of that analysis. The harness SHALL hold the project of an analysis in one record, not in its notes. A folder of a drive that an agent calls a dataset, and that no metadata proves, has no item. Its note SHALL be a group note over the files of the folder. A note SHALL hold its words, and an embedding when one exists.

#### Scenario: A step output has an item and a note
- **WHEN** step `de` of run `r1` of analysis `A` of project `P` writes `output/de.csv` and describes it
- **THEN** the output `runs/r1/de/output/de.csv` of `A` has the note, and the record of `A` names `P`

#### Scenario: A step that runs again after its output is stored
- **GIVEN** a stored output with a key and a note
- **WHEN** the step writes the same path again and describes it
- **THEN** the key has the new note, and no second note exists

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

### Requirement: A purge deletes the words of an analysis

The purge of an analysis SHALL delete its outputs, its group notes, its record, and the notes that its steps, its runs, and its chats wrote, also on a key. It SHALL NOT delete a note that a profile wrote. A replace of the notes of an index root with no profile row SHALL write nothing.

#### Scenario: A purged analysis leaves no word
- **GIVEN** an analysis with a stored and a not stored output, each with a note
- **WHEN** the embedder purges the analysis
- **THEN** no output and no note of its steps remains, and the file of the drive is still a hit by its path

### Requirement: Only harness code writes a note

The notes SHALL be written only by the post-step pipeline, the run agent, and the profiles. After two replaces of one index root end, in any order, its groups, its dimensions, and the files that they name SHALL hold the notes of the one that started later. No agent SHALL have a tool that writes a note into the index. A failure of a note or of an embedding SHALL NOT fail a step or a profile.

#### Scenario: Sandbox agents have no index tool
- **WHEN** the tools of a sandbox agent are inspected
- **THEN** no tool writes an item or a note

#### Scenario: A profile replaces only the notes of its drive
- **GIVEN** the notes of the profiles of the index roots `src1` and `src2`
- **WHEN** the profile of `src1` ends again
- **THEN** the notes of `src2` stay, and each listed file of `src1` stays

### Requirement: The rights on the words of a file come from the drives that list it now

The words, the title, the kind, and the names of the columns of a file with a key MUST reach a reader only when an open index root of the view lists the key and no protected index root of the view lists it. The drive where the words were written MUST NOT matter. Words that a step, a run, or a chat of an analysis wrote MUST also need a view that names that analysis. Words that a profile wrote, and the names of the columns, MUST NOT need one. For an output with no key, the rule MUST be that of its analysis: a view with `outputsProtected` for the analysis, or whose output place is not an open index root of the view, protects it.

A protected file MUST match by its name and its path only. Its hit MUST give no title, no words, no kind, no run, no step, and no thread. The type of the hit stays, because the path gives it too. A group of outputs obeys the rule when one of its files does. A dimension of an analysis obeys the rule when one file of the analysis does.

#### Scenario: Another project with the same drive

- **GIVEN** a stored output of the analysis `A` with a note, a file of the same open drive with a note of its profile, and a project that mounts the drive and does not hold `A`
- **WHEN** a person of that project searches for a word of each note
- **THEN** only the note of the profile gives a hit

#### Scenario: A deleted analysis

- **GIVEN** a stored output of the analysis `A` with a note
- **WHEN** the embedder purges `A`, and a person searches for a word of the note, and for the path
- **THEN** only the search for the path gives the file, with no words

#### Scenario: From an open drive to a protected drive

- **GIVEN** a file with a note that says "treated" in an open index root
- **WHEN** it moves to a protected index root of the view, and a look at each one runs
- **THEN** a search for `treated` gives no hit, and a search for its name gives the file with no title and no words

#### Scenario: From a protected drive to an open drive

- **GIVEN** a file with a note that says "treated" in a protected index root
- **WHEN** it moves to an open index root of the view, and a look at each one runs
- **THEN** a search for `treated` gives the file with its words

#### Scenario: In an open and in a protected drive

- **GIVEN** an open and a protected index root of the view that both list the key of a file with a note
- **WHEN** a person searches for a word of the note, and for the name
- **THEN** only the search for the name gives hits, and they have no title and no words

#### Scenario: In no drive of the view

- **GIVEN** a stored output with a note, whose key no index root of the view lists
- **WHEN** a person searches for a word of the note, and for the path
- **THEN** only the search for the path gives the output, with no title and no words

#### Scenario: The outputs of an analysis are on a protected drive

- **GIVEN** an analysis whose outputs are stored in a protected index root, and an output with a note and a column
- **WHEN** a person searches for a word of the note, of the column, and of the path
- **THEN** only the search for the word of the path gives the output, with no title and no words

#### Scenario: The mount is gone, and no copy was recorded

- **GIVEN** an output with no key, and a view with no output place and with `outputsProtected` for its analysis
- **WHEN** a person searches for a word of its note, and then for a word of its path
- **THEN** only the search for the word of the path gives the output

#### Scenario: The output place moved to an open drive

- **GIVEN** an old output with its copy on the protected drive, and a new output with its copy on the open drive
- **WHEN** a person searches for a word that both notes hold
- **THEN** only the new output is a hit

#### Scenario: An output with no stored copy

- **GIVEN** an output with no key, in an analysis with no output place
- **WHEN** a person searches for a word of its note
- **THEN** the output is a hit with its title and its words

#### Scenario: A new mount of an open drive

- **GIVEN** a stored output with a note, and a view whose output place is a new index root over the same drive
- **WHEN** the look at the new index root ends
- **THEN** the output is a hit for a word of its note again

#### Scenario: A group with one file in a protected drive

- **GIVEN** a group of outputs with a note, one of which moved to a protected index root of the view
- **WHEN** a person searches for a word of the note of the group
- **THEN** the group is no hit

#### Scenario: A hit of a protected file tells no origin

- **GIVEN** a stored output of a step with a title, whose key a protected index root of the view lists
- **WHEN** a person searches for its name
- **THEN** the hit gives the name and the path, and no run, no step, no title of the step, and no thread

### Requirement: A group and a dimension of a drive obey the rule by the files of the drive

A group note of an open index root MUST be no hit, and its words MUST reach no other hit, when a protected index root of the view lists the key of one of its files. A look MUST keep the group of a file that gets a new path in its index root. A listed file with a protected key, with no group, and with no words of a profile of its own index root on its key can be a member of any group, thus it MUST shut each group of its index root. A dimension note of an open index root MUST be no hit when a protected index root of the view lists the key of any file of the index root.

#### Scenario: One file of a group is in a protected drive too

- **GIVEN** the groups `g1` and `g2` of an open index root, and a protected index root of the view that lists the key of a file of `g1`
- **WHEN** a person searches for a word of each note
- **THEN** `g2` is a hit, and `g1` and each dimension of the index root are none

#### Scenario: A file of a group with a new path

- **GIVEN** a file of the group `g1` that gets a new path in its open index root, and that a protected index root of the view lists too
- **WHEN** a look runs, and a person searches before the next profile
- **THEN** `g1` is no hit

#### Scenario: A protected file whose group is not known

- **GIVEN** a listed file of an open index root with no group and no words, whose key a protected index root of the view lists
- **WHEN** a person searches for a word of a group of the open index root
- **THEN** no group of that index root is a hit

#### Scenario: A protected file that the profile described alone

- **GIVEN** a listed file of an open index root with no group and with words of a profile, whose key a protected index root of the view lists
- **WHEN** a person searches for a word of a group of the open index root
- **THEN** the group is a hit

### Requirement: One rule decides each read of words

One function MUST decide which words a reader gets, for the search, the notes of a list of paths, and the stored profiles. The read MUST decide, and not the write: the words of a drive that becomes protected MUST stay in the database, and they MUST show again when the drive is open again. A test MUST name each place that reads words, and it MUST fail for a place that does not ask the rule.

Known limit: the rule knows a file by its key. A host that gives one object two keys, for example through two drives over one bucket, gives two files. Then the words of the open drive show, and the harness cannot see that a protected drive holds the same object.

#### Scenario: A drive becomes protected, and then open again

- **GIVEN** an open drive with a profile and with notes
- **WHEN** the host marks the drive as protected, and later as open
- **THEN** each reader gives names only while it is protected, and the same words as before after that
