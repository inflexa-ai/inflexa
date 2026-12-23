# Spec Delta

## ADDED Requirements

### Requirement: The note of a file has a title

The target of a file and the target of a dataset SHALL hold a title of 1 to 60 characters, counted after the space at its start and its end is removed: what the file is, and what it compares. A group SHALL hold no title, because it has a name. The agent SHALL give the title in the submission of the note. The request to the agent SHALL say that a title holds no file name and no name of a step.

#### Scenario: A step describes a figure

- **WHEN** a step submits a note on `figures/volcano.png` with the title `Volcano, basaloid vs SCC`
- **THEN** the note of that file has this title and its description

#### Scenario: A title is absent

- **WHEN** an agent submits a note on a file with no title, or with a title of spaces only
- **THEN** the tool refuses the submission as invalid

#### Scenario: A title that is too long

- **WHEN** an agent submits a title of 61 characters
- **THEN** the tool refuses the submission as invalid

#### Scenario: A title on a group

- **WHEN** an agent submits a group with a title
- **THEN** the tool refuses the submission as invalid
