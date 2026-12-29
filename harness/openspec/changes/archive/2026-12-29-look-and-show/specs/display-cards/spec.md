## MODIFIED Requirements

### Requirement: The agent shows each file that its session can read

`show` MUST take each path that `ReadAccess` lets the session read: of its analysis, of another analysis of the project, and of a project file. One call MUST be able to hold files of all these places. The entry of a project file MUST hold the canonical path `/project/{indexRootId}/...` and no `fromAnalysis`. The entry of a file of an analysis MUST hold the path below the root of that analysis.

#### Scenario: A file of the project

- **GIVEN** an index root `s1` in the view of the session
- **WHEN** the agent shows `/project/s1/meta/samples.csv`
- **THEN** the card has one entry with the path `/project/s1/meta/samples.csv`, with no `fromAnalysis` and no `runId`

#### Scenario: Files of three places in one gallery

- **GIVEN** a session of analysis `A`, another analysis `B` of the project, and an index root `s1`
- **WHEN** the agent shows an own figure, a report of `B`, and a file of `s1` in one call
- **THEN** one card holds the three entries in their order, and only the entry of `B` has `fromAnalysis`

### Requirement: A file card names its analysis live and after a reload

The marker `fromAnalysis` of an entry MUST reach the client on the stream and MUST be in the message after a reload of the transcript. The marker MUST have the id of the analysis. Its name is optional: a host can give only the id, and a client MUST take such a card. `show` MUST give the name. When a later card of one message takes a file from an earlier card, two entries MUST count as one file only when their analysis and their path are equal.

A later chart of one message MUST take its table from the card of the script that wrote it, and a card that then holds only the script MUST go. Each other file of the script MUST stay in that card, with the script. Only a file in the folder of the conversation of the script can leave the card, because the path of another file can name a file of another analysis too. A chart MUST NOT take a file from a card of `show`. The parts of the message MUST stay as they are, because a client can read the files of a script from them.

#### Scenario: A reload keeps the analysis of a file

- **GIVEN** a stored card with the file `reports/r1/report.html` of analysis `B`
- **WHEN** the transcript is reloaded
- **THEN** the entry has the `fromAnalysis` of `B`

#### Scenario: One path in two analyses

- **GIVEN** a message with a card of `runs/r1/qc.png` of the own analysis, and a later card of `runs/r1/qc.png` of analysis `B`
- **WHEN** a client asks which cards lost a file to a later card
- **THEN** no card lost a file

#### Scenario: A table that only feeds a chart

- **GIVEN** a message with the card of a script that wrote `counts.csv`, and a later chart of `counts.csv`
- **WHEN** a client asks which cards lost a file to a later card
- **THEN** the card of the script goes, and the chart is the one card

#### Scenario: A file that the person asked for

- **GIVEN** the same message, and a card of `show` with `counts.csv`
- **WHEN** a client asks which cards lost a file to a later card
- **THEN** the card of `show` keeps the file

#### Scenario: A card with the id only

- **GIVEN** a card whose entry has `fromAnalysis: { analysisId: "B" }`
- **WHEN** a client checks the part
- **THEN** the part is valid, and the entry keeps the id
