## ADDED Requirements

### Requirement: The TUI asks one time before a copy of the project files

After the ask for the chat context, and at the end of each turn, the TUI MUST read the copy question of the project (`project-sources`, "A project has one answer about a copy"). When the server gives a warning, the TUI MUST show it in a confirm dialog, and MUST send the answer. A cancel of the dialog MUST send no answer, thus the next open asks again. After a cancel, the TUI MUST NOT ask again before the next open.

#### Scenario: A project folder on another volume

- **GIVEN** a project with no answer, whose folder is on another volume than the sources dir
- **WHEN** the person opens a chat, and confirms the dialog
- **THEN** the TUI sends `copy: true`, and the next open shows no dialog

#### Scenario: A download folder on another volume

- **GIVEN** a project with no answer, whose download folder is on another volume
- **WHEN** a turn downloads a file and ends, and the person confirms the dialog
- **THEN** a pass copies the file, and an agent can read it

## MODIFIED Requirements

### Requirement: The TUI asks for the chat context at its edges, which runs the pass of the Local files

The TUI MUST keep the Local files source of the project of the open analysis at parity with the files of its items. The local server runs each pass. The TUI MUST ask the server for the chat context (`GET {A}/chat-context`), which runs a pass of the source of the project of the analysis (`project-sources`), at one edge:

- when the boot store reaches `ready` with an analysis open, and again when the open analysis changes in place. The ask is de-duplicated by the analysis id, thus a repaint, a settled boot phase, or a refresh of the sidebar does not ask again.

The TUI MUST keep this ask, also with no data profile on screen, because the ask starts the pass that stages the files of the items. A pass MUST NOT wait for a transfer. The ask starts no profile. After an add, a remove, or a refresh of this client, the TUI MUST read the sidebar again. The sidebar MUST show the Local files of the project with the state of the source and of each item, and no input list of the analysis. The TUI MUST show no data profile, the same as the graphical clients.

#### Scenario: Opening a chat runs the pass

- **GIVEN** a project whose Local files source holds two items
- **WHEN** the TUI opens an analysis chat of that project with a ready runtime
- **THEN** the server runs one pass of the source, and the TUI shows the state of each item

#### Scenario: A refresh of the sidebar asks nothing again

- **GIVEN** an open analysis whose chat context the TUI asked for
- **WHEN** the sidebar reads its data again at its poll
- **THEN** the TUI does not ask for the chat context again
