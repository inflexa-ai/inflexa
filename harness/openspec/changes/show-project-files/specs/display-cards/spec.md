# Spec Delta

## ADDED Requirements

### Requirement: The agent shows each file that its session can read

`show_file` MUST take each path that `ReadAccess` lets the session read: of its analysis, of another analysis of the project, and of a project file. One call MUST be able to hold files of all these places. The entry of a project file MUST hold the canonical path `/project/{indexRootId}/...` and no `fromAnalysis`. The entry of a file of an analysis MUST hold the path below the root of that analysis.

#### Scenario: A file of the project

- **GIVEN** an index root `s1` in the view of the session
- **WHEN** the agent shows `/project/s1/meta/samples.csv`
- **THEN** the card has one entry with the path `/project/s1/meta/samples.csv`, with no `fromAnalysis` and no `runId`

#### Scenario: Files of three places in one gallery

- **GIVEN** a session of analysis `A`, another analysis `B` of the project, and an index root `s1`
- **WHEN** the agent shows an own figure, a report of `B`, and a file of `s1` in one call
- **THEN** one card holds the three entries in their order, and only the entry of `B` has `fromAnalysis`

### Requirement: A file card shows no refused path and no whole root

A path that the session cannot read, the root of an analysis, and the root of an index root MUST give `invalid_path`. One such path MUST refuse the whole call, thus no card shows.

#### Scenario: A drive that the session cannot read

- **WHEN** the agent shows `/project/s9/x.csv`, and `s9` is not in the view of the session
- **THEN** the call gives `invalid_path`, and no card shows

#### Scenario: A whole drive or a whole analysis

- **WHEN** the agent shows `/project`, `/project/s1`, or the root `/B` of another analysis
- **THEN** the call gives `invalid_path`, and no card shows

### Requirement: A file card names its analysis live and after a reload

The marker `fromAnalysis` of an entry MUST reach the client on the stream and MUST be in the message after a reload of the transcript. When a later card of one message takes a file from an earlier card, two entries MUST count as one file only when their analysis and their path are equal.

#### Scenario: A reload keeps the analysis of a file

- **GIVEN** a stored card with the file `reports/r1/report.html` of analysis `B`
- **WHEN** the transcript is reloaded
- **THEN** the entry has the `fromAnalysis` of `B`

#### Scenario: One path in two analyses

- **GIVEN** a message with a card of `runs/r1/qc.png` of the own analysis, and a later card of `runs/r1/qc.png` of analysis `B`
- **WHEN** a client asks which cards lost a file to a later card
- **THEN** no card lost a file
