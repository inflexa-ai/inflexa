## ADDED Requirements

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

## REMOVED Requirements

### Requirement: The palette opens the page of the open report session
**Reason**: No server page exists. The report is one HTML file with no script.
**Migration**: Refer to "The palette opens the HTML file of the open report session".
