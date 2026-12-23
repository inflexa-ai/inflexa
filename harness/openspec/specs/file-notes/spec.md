# file-notes Specification

## Purpose
Defines what an agent says about files: one note for a file, a dataset, or a group of files, the same for the data profile and for the outputs of a step, and how the harness finds the files of a note.

## Requirements

### Requirement: A note holds a description, a kind, and a warning only when one is needed

A note SHALL hold a target, a description, and one kind of a closed list. It MAY hold one warning, for something that can lead a reader to an error. It SHALL hold no fact that the host knows: no count, no size, no format, no path pattern, and no list of columns as a field. A submission with another field SHALL be refused.

#### Scenario: A submission states a count

- **WHEN** an agent submits a note with a count
- **THEN** the tool refuses the submission as invalid

#### Scenario: A kind outside the list

- **WHEN** an agent submits a note whose kind is not in the list
- **THEN** the tool refuses the submission as invalid

### Requirement: The list of kinds has one source

The kinds SHALL ship as data with the package. The validation of a submission, the text that an agent reads, and the exported type SHALL come from that data. The list SHALL hold a kind for a file that fits no other kind.

#### Scenario: The agent and the validation read one list

- **WHEN** the prompt of the profiler and the request of a step name the kinds
- **THEN** each kind that they name is a kind that the validation accepts, and no kind is absent

### Requirement: A target is a file, a dataset, or a group

A target SHALL be a file by its path, a dataset by the path of its folder, or a group with a name. The members of a group SHALL be whole sets of the scan, the files of a set with stated values of one slot, or stated paths. The harness SHALL compute the files of a target, and an agent SHALL state no pattern.

#### Scenario: A group of some values of a slot

- **GIVEN** a set whose slot takes `somatic` and `germline`
- **WHEN** an agent submits two groups, each with one of the values
- **THEN** each group holds the files with its value

#### Scenario: A dataset is a folder

- **GIVEN** the files `out/x.zarr/zarr.json` and `out/x.zarr/c/0/0`
- **WHEN** an agent submits a note on the dataset `out/x.zarr`
- **THEN** the note speaks for both files as one thing

#### Scenario: A target that holds no file

- **WHEN** a target names a path, a set, a slot, or a value that the scan does not hold
- **THEN** the tool gives back an error that names it, and it accepts nothing of the submission

### Requirement: A file has at most one group, and it can have its own note

Two groups or datasets that hold one file SHALL be an error of the submission. A note on a file that a group holds SHALL stay beside the group, and the file SHALL stay a member of the group.

#### Scenario: Two groups claim one file

- **WHEN** two groups of one submission hold the same file
- **THEN** the tool gives back an error that names the file and both groups

#### Scenario: A member with its own note

- **GIVEN** a group of 40 files
- **WHEN** an agent submits a note on the group and a note on one of its files
- **THEN** the group holds 40 files, and that file has its own note too

### Requirement: The note of a file has a title

The target of a file and the target of a dataset SHALL hold a title of 1 to 60 characters, counted after the control characters and the space at its start and its end are removed: what the file is, and what it compares. A group SHALL hold no title, because it has a name. The agent SHALL give the title in the submission of the note. The schema of the submission SHALL say that a title holds no file name and no name of a step.

#### Scenario: A step describes a figure

- **WHEN** a step submits a note on `figures/volcano.png` with the title `Volcano, basaloid vs SCC`
- **THEN** the note of that file has this title and its description

#### Scenario: A title is absent

- **WHEN** an agent submits a note on a file with no title, or with a title of spaces and control characters only
- **THEN** the tool refuses the submission as invalid

#### Scenario: A title that is too long

- **WHEN** an agent submits a title of 61 characters
- **THEN** the tool refuses the submission as invalid

#### Scenario: A title on a group

- **WHEN** an agent submits a group with a title
- **THEN** the tool refuses the submission as invalid

### Requirement: The notes of an earlier profile go back to the agent in the form

When an agent gets the notes of an earlier profile beside new files, the harness SHALL give each note as an entry of a submission, with its title in its target. The harness SHALL ask for a title for each note on a file or a dataset that has none.

#### Scenario: An earlier note with a title

- **GIVEN** a stored profile with a title on each note on a file
- **WHEN** a new file starts the agent of the profile again
- **THEN** the tool accepts the earlier notes as the first message gives them, with a note on the new file

#### Scenario: An earlier note with no title

- **GIVEN** a stored profile with a note on `meta/sheet.csv` from before the titles
- **WHEN** a new file starts the agent of the profile again
- **THEN** the first message gives the earlier note with no title, and it asks for one
