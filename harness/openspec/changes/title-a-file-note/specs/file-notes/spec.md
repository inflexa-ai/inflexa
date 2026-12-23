# Spec Delta

## ADDED Requirements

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
