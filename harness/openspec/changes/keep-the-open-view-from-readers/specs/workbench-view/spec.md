# Delta: workbench-view

## MODIFIED Requirements

### Requirement: A message carries the view of the app

A chat message MUST take one reference `view`. It holds the version of the contract, the open tab with its view, the second side of a comparison, the theme and the size of the screen, and a list of what is cut. It MUST NOT name a tab that is not open. The open tab MUST be absent when no tab is open. Only the first view of a message counts, also when the reader cannot read it. A list of more than 128 references MUST be refused before the reader walks it.

#### Scenario: No tab is open

- **WHEN** a message comes with a view that has a screen and no open tab
- **THEN** the turn starts, and the agent reads that nothing is open

#### Scenario: A view with a member that the contract does not have

- **WHEN** a message comes with a view that names the other tabs
- **THEN** the turn starts, no name of them stays, and the note says that the server cannot read the open tab

## ADDED Requirements

### Requirement: The notes of a view are a closed list

Each note in `cut` MUST be one of the notes that the contract lists, and only a note about a list of names has a count. The list holds a note for each part that the limit removes, for an unsafe text, for an open tab that the host cannot read, for a chart that the agent drew in an earlier message, and for earlier notes. Thus the files of the open tab decide each text of a view that names a file.

#### Scenario: A note with a count

- **WHEN** a message comes with the note `the names of the selection: 50 of 412`
- **THEN** the agent reads the note

### Requirement: A text outside the list becomes one note

Each parse of a view, of a new and of a stored message, MUST replace the texts in `cut` that are not in the list with one note `earlier notes on what is cut`. Each note MUST be there one time.

#### Scenario: A text that is not in the list

- **WHEN** a message comes with a text in `cut` that the contract does not list
- **THEN** the turn starts, and the agent reads `earlier notes on what is cut` in its place

### Requirement: No reader of a thread gets the view

The view of a message MUST go to the agent only. No frame of a turn, no event of a thread, and no transcript MUST hold it, for the message that opens a turn, a message during a turn, and the message that opens a wake turn. The references that a person attached MUST stay. A read of a stored message that holds a view MUST leave the view out.

#### Scenario: A message with a view and a run

- **GIVEN** a message with a view of a file and a reference to a run
- **WHEN** a person reads the stream of the turn, or the transcript later
- **THEN** the message has the run and no view

#### Scenario: A stored message with a view

- **GIVEN** a stored display whose message holds a view
- **WHEN** a host reads the transcript
- **THEN** the message has no view
