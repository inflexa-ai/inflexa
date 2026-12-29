## ADDED Requirements

### Requirement: The reader answers the questions of an agent

The local server SHALL give the harness the port to the data reader. A question SHALL name a root, a path below it, and a version. The server SHALL open the path with the confinement of the harness, and SHALL ask the reader only when the open file has this version. After the answer, the open file SHALL still have it, else the agent SHALL get `changed`. The first question SHALL start the reader, as the first grant does.

#### Scenario: A question about a file

- **WHEN** an agent asks about a file of its analysis at the version of now
- **THEN** the reader reads this file and the agent gets its answer

#### Scenario: A file that changed

- **WHEN** the file has another version than the question
- **THEN** the agent gets `changed`, and the reader gets no question

#### Scenario: A file that cannot be read

- **WHEN** the disk fails at the open of the file
- **THEN** the agent gets `unavailable` with no path of the machine, and the log has the cause

#### Scenario: A link out of the folder

- **WHEN** the path is a link that leads out of the root
- **THEN** the agent gets `out_of_scope`, and the reader gets no question

#### Scenario: No reader

- **WHEN** no container engine is installed
- **THEN** the agent gets the message that the person gets

### Requirement: A question of an agent takes no file of a page

The grant of a question SHALL end when the answer arrives or the question fails. It SHALL take no place of the 64 files of the pages.

#### Scenario: Many questions beside the files of a page

- **GIVEN** 64 grants of a page that did not end
- **WHEN** an agent asks 10 questions
- **THEN** a read with the oldest grant of the page succeeds
