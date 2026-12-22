# report-session-navigation Specification

## Purpose
How a user moves between an analysis conversation and the report sessions that it spawned. It covers the remappable keybind pair, the report picker of the palette, the entry in the transcript, and each dead-direction notice. The code lives across the keymap, the chat shell, the command registry, two hooks, and two components.

## Requirements

### Requirement: A remappable keybind pair moves between a conversation and its report children
The TUI MUST declare two remappable command ids in `KEYBIND_DEFAULTS`. The ids MUST be `session.open-parent`, which opens the parent, and `session.open-report`, which opens a report child. A user MUST be able to override each id through `config.keybinds`.

The default value of each id MUST be one chord: `left` and `right`. Each binding MUST build the sequence of the leader chord and the resolved chord of its id. Thus the reachable key is `<leader> left` or `<leader> right`. The leader prefix MUST NOT ride the default value, because the resolution of a remappable id gives one chord and never a sequence. A ctrl-arrow MUST NOT be a default, because macOS binds it to its own window control and it never reaches the terminal there.

Each binding MUST carry a description and a group, thus the reachable-keys overlay documents the pair from the binding itself.

#### Scenario: The pair is remappable

- **WHEN** the configuration binds a different chord to either id
- **THEN** the leader and that chord run the flow, and the default chord no longer does

#### Scenario: The overlay documents the pair

- **WHEN** the user opens the reachable-keys overlay after the leader stroke
- **THEN** the overlay lists both bindings with their descriptions

### Requirement: The back keybind opens the parent conversation
The back flow MUST read the open thread. When that thread is a report child, the flow MUST swap the chat onto the parent thread of the child. The parent belongs to the same analysis. The swap MUST use the one session-open operation, thus nothing relaunches.

When the open thread is a conversation, the flow MUST raise a notice that names the reason, and it MUST leave the scope unchanged. A parent row that no longer resolves MUST raise a notice, and it MUST NOT throw.

#### Scenario: A report child opens its parent

- **WHEN** the open thread is a report child and the user runs the back flow
- **THEN** the chat swaps onto the parent conversation, and the transcript of the parent loads

#### Scenario: A conversation has no parent to open

- **WHEN** the open thread is a conversation and the user runs the back flow
- **THEN** a notice names the reason, and the open thread does not change

#### Scenario: An absent parent degrades

- **WHEN** the parent thread of the open report child resolves to no row
- **THEN** a notice names the absence, and nothing throws

### Requirement: The forward keybind opens a report child
The forward flow MUST read the report children of the open conversation, narrowed by the parent thread id and the `report` thread type. When exactly one child exists, the flow MUST swap the chat onto that child with no picker. When more than one exists, the flow MUST open a picker over them.

Each read of the report children MUST read the live children alone. An archive sets a tombstone over the whole subtree, thus an archived child leaves each of these surfaces on its own.

When the open conversation holds no report child, the flow MUST raise a notice. A report child MUST also raise a notice that names the reason. The thread tree under an analysis stays flat, thus a report child spawns none.

#### Scenario: One child opens with no picker

- **WHEN** the open conversation holds exactly one report child
- **THEN** the chat swaps onto that child, and no dialog opens

#### Scenario: Several children open a picker

- **WHEN** the open conversation holds more than one report child
- **THEN** a picker lists them, and the pick swaps the chat onto that child

#### Scenario: A conversation with no child gives a notice

- **WHEN** the open conversation holds no report child
- **THEN** a notice names the absence, and the open thread does not change

#### Scenario: A report child cannot go forward

- **WHEN** the open thread is a report child and the user runs the forward flow
- **THEN** a notice names the reason, and the open thread does not change

### Requirement: The palette lists the report children of the open conversation
The palette MUST offer the command `session.report-switch`, with the title "Switch report session", in the Session category. The command MUST list the report children of the open conversation. The listing MUST narrow by the parent thread id and the `report` thread type. The pick MUST swap the chat onto that child in place.

When the open thread is a report child, the command MUST list the children of its parent instead. That listing is the siblings of the open session, with the open session among them. The row of the open session MUST name that state, and a pick of it closes the dialog with no swap. Thus the picker inside a report session is never empty, and the family reads from either side.

The flow reads the open row first, because that row decides the family. When that read fails, the flow MUST refuse with a notice, and no picker opens.

On a conversation, the command and the forward keybind MUST read one population. Thus the two surfaces cannot list different sets, and the picker of each is the same component over that one listing.

A report row MUST carry the shape of a session row of the switch picker. Its title and its last-activity stamp read the same, because a report child is a session. Each row MUST also carry the short session id, and the detail line of the focused row MUST carry the full id beside its timestamp. The thread type is the one thing that sets a report child apart, and the population of the picker already states that.

The flow MUST read its listing before the dialog opens, and it MUST read the open analysis again after that read. When the analysis changed across the read, the flow MUST raise a notice and open no dialog. A listing failure MUST degrade to a notice.

The command MUST be offered only when an analysis is open and the boot state is ready. A dispatch by id under any other state MUST raise a notice, because a leader chord bypasses the offer predicate.

#### Scenario: The picker lists the report children

- **WHEN** the user opens the report-session command with the runtime ready
- **THEN** the picker lists the report children of the open conversation, and no conversation appears

#### Scenario: The command and the chord list one set

- **WHEN** the open conversation holds more than one report child
- **THEN** the picker of the command and the picker of the forward chord hold the same rows

#### Scenario: A pick swaps the chat

- **WHEN** the user picks a report session
- **THEN** the chat swaps onto that thread in place, and its transcript loads

#### Scenario: A report session lists its siblings

- **WHEN** the user opens the report-session command while a report child is open
- **THEN** the picker lists every report child of the parent conversation, and the open session is named

#### Scenario: A pick of the open session changes nothing

- **WHEN** the user picks the row of the open session
- **THEN** the dialog closes, and the open thread does not change

#### Scenario: An unreadable open row refuses the picker

- **WHEN** the read of the open row fails
- **THEN** a notice names the failure, and no picker opens

#### Scenario: The rows carry the ids

- **WHEN** the report picker renders
- **THEN** each row carries the short session id, and the detail line of the focused row carries the full id

#### Scenario: A changed analysis refuses the dialog

- **WHEN** the open analysis changes while the listing reads
- **THEN** a notice names the change, and no picker opens

#### Scenario: A dispatch before the runtime is ready gives a notice

- **WHEN** the command runs by id and the boot state is not ready
- **THEN** a notice names the state, and the scope does not change

### Requirement: The chat shows an entry point into each report child at its anchor
The chat MUST show an openable entry for each live report child of the open conversation. The entry MUST open that child in place.

The anchor is the persisted `data-child-session-started` part whose thread type is `report`. The harness records the part into the turn at the position of the spawn. Thus the mounted transcript states the position, and the TUI computes none. The entry MUST render where the part sits. The same part comes from the live stream and from a reload, thus the two paths place the entry at the same position.

The part names the child, and the listing describes it. The entry MUST join the live report-children listing by the thread id of the part. It MUST read the title and the last-activity stamp off the row. The listing is the authority for the existence, the title, and the archived state of the session. A part whose row the listing does not hold MUST render nothing. Thus an archived child leaves the transcript at the next refresh, and a failed listing shows no entry and does not break the transcript.

A live child that no mounted part claims MUST render at the end of the mounted transcript. Two states reach that position, and both belong there. A session that a turn spawned before the part became durable carries no part. A part whose message left the mounted window is not mounted.

The listing MUST read again when the part arrives on the live stream, thus the entry paints inside the turn that spawned the session. The listing MUST also read again after the turn settles, because the title of the child is seeded after its first message. The open thread does not change at a spawn.

#### Scenario: An entry sits at its spawn part

- **WHEN** the open conversation holds a report child whose spawn part is mounted
- **THEN** the entry renders at the position of the part, inside the turn that spawned the session

#### Scenario: A reloaded transcript keeps the entry at its part

- **WHEN** the transcript reloads after a turn that spawned a report child
- **THEN** the entry renders at the position of the persisted part, with the title from the listing

#### Scenario: A session that a turn spawns gets its entry inside the turn

- **WHEN** a turn of the open conversation spawns a report child
- **THEN** the transcript shows the entry when the part arrives, and the open thread does not change

#### Scenario: The entry opens the child

- **WHEN** the user opens the entry
- **THEN** the chat swaps onto that report child in place

#### Scenario: A child with no mounted part renders at the end

- **WHEN** a live report child has no mounted spawn part
- **THEN** the entry renders at the end of the mounted transcript, and nothing throws

#### Scenario: A part without its row renders nothing

- **WHEN** a mounted spawn part names a thread that the live listing does not hold
- **THEN** no entry renders for that part, and each other child keeps its entry

#### Scenario: A failed listing leaves the transcript whole

- **WHEN** the listing of the report children fails
- **THEN** the transcript renders with no entry, and no error reaches the user as a crash

#### Scenario: An archived child shows no entry

- **WHEN** a report child of the open conversation is archived
- **THEN** the transcript shows no entry for that child, and each other child keeps its entry

### Requirement: The palette opens the HTML file of the open report session

The palette MUST offer the command `session.open-report-page`, with the title "Open report page", in the Session category. The command MUST be offered only when an analysis is open and the boot state is ready. A dispatch by id under any other state MUST raise a notice, because a leader chord bypasses the offer predicate.

The flow MUST read the open thread first. When that read fails, the flow MUST raise a notice and open nothing. When the open thread is not a report child, the flow MUST raise a notice that names the reason, and it MUST open nothing. A conversation, and a thread with no row, are not report children.

For a report child, the flow MUST ask the server to export the report as HTML (`POST {A}/report-sessions/{threadId}/export`). The request MUST carry `draft` and `preview`, thus the file is a private copy of the last finished draft. Then it MUST open the file of the answer in its default application. Each open exports again.

When the open analysis or the open thread changed across the reads, the flow MUST open nothing.

The outcomes MUST each give a notice:

- A 404 `not_found` answer MUST give a notice that the report has no finished draft yet.
- Each other failure of the request MUST give a warning that describes the failure.
- An opener that fails MUST give a warning that carries the path, thus the person can open it manually.
- An open that succeeds MUST give a notice that the page opened. When the draft changed after its last finished form, the notice MUST say so.

#### Scenario: A report session opens its HTML file

- **GIVEN** an open report session whose draft a preview finished
- **WHEN** the user runs "Open report page"
- **THEN** the server writes the HTML file, and the TUI opens the path of that file

#### Scenario: An edit runs

- **GIVEN** an open report session whose draft changed after the last preview
- **WHEN** the user runs "Open report page"
- **THEN** the last finished form opens, and the notice says that the agent changed the report after it

#### Scenario: A conversation has no report file

- **WHEN** the open thread is a conversation and the user runs "Open report page"
- **THEN** a notice names the reason, and nothing opens

#### Scenario: A session with no finished draft

- **GIVEN** an open report session whose draft never finished
- **WHEN** the user runs "Open report page"
- **THEN** a notice says that the report has no finished draft yet, and nothing opens

#### Scenario: The opener of the file fails

- **WHEN** the server gives the path and the opener of the operating system fails
- **THEN** a warning carries the path

#### Scenario: The command runs before the runtime is ready

- **WHEN** the command runs by id and the boot state is not ready
- **THEN** a notice names the state, and nothing opens

### Requirement: A command exports a report

`inflexa report export <analysis>` MUST write the recorded version of a report through the export route of the server, and print the path of the file. With `--draft`, it MUST write the last finished draft instead. `--format` MUST take `html`, which is the default, or `docx`. `--output` MUST name the file, relative to the working folder of the command. With no `--output`, the file goes into the folder of the report session in the workspace. `--report` MUST name the report session.

With no `--report`, the command MUST export the one report of the analysis. When the analysis has more than one report, the command MUST list the id and the title of each and export none, because a guess exports the wrong report. When the draft changed after its last finished form, the command MUST say so.

The agent policy of the command MUST be `approval`, because the command writes a file.

#### Scenario: The one report of an analysis

- **WHEN** the user runs `inflexa report export liver`, and the analysis has one report
- **THEN** the HTML file lands in the folder of the report session, and the command prints its path

#### Scenario: A Word file at a path of the user

- **WHEN** the user runs `inflexa report export liver --format docx --output for-pi.docx`
- **THEN** the Word file lands at that path in the working folder

#### Scenario: More than one report

- **WHEN** the analysis has two reports, and the user gives no `--report`
- **THEN** the command prints the id and the title of each and exits with 1, and no file is written
