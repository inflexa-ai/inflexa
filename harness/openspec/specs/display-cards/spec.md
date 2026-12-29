# display-cards Specification

## Purpose
A conversation display card is a record of what the user saw. The stored card payload is the historical fact, and a reload never rebuilds a card from a tool name or from the current state.

## Requirements

### Requirement: Persisted conversation cards preserve emitted card data

Every durable conversation display card emitted during a turn SHALL be stored inside that turn's versioned display envelope, and transcript reload SHALL use the stored payload as the historical fact. Reload MUST NOT rebuild a card from a tool name, a tool input, current database state, or current filesystem state — not as a preference, and not as a fallback: a card is a record of what was shown, and anything recomputed from today's state is a different claim wearing the same shape.

#### Scenario: Tool rename does not change stored display

- **GIVEN** a persisted display envelope containing a card emitted by a tool that is later renamed or removed
- **WHEN** the transcript is reloaded
- **THEN** the card renders from its stored payload without consulting the historical tool name

#### Scenario: Mutable report state does not rewrite history

- **GIVEN** a turn whose stored report-preview card names version 1 and a later version 2 exists
- **WHEN** the earlier turn is reloaded
- **THEN** it continues to show the stored version-1 card rather than resolving to the latest preview

#### Scenario: Failure parts survive reload

- **GIVEN** a turn that emitted a durable report-preview failure part
- **WHEN** the transcript is reloaded
- **THEN** the same stored failure payload is available to the renderer even though it cannot be inferred from the tool call

### Requirement: Persisted cards retain semantic references

Persisting a display card SHALL freeze its emitted descriptor, not the referenced bytes or a host-specific resolved location. Hosts SHALL continue resolving paths and identifiers when the card is opened or rendered and SHALL continue degrading missing references without failing the transcript.

#### Scenario: Stored file card resolves at open time

- **GIVEN** a stored file-reference card carrying an analysis-rooted path
- **WHEN** the user opens it after the referenced file was removed
- **THEN** the host reports the reference as missing without modifying the stored card or failing transcript load

### Requirement: The id of a presentation card covers its whole content

The id of a presentation card MUST be the same for equal content and different for different content, also when only a nested member is different.

#### Scenario: Two charts with one title

- **WHEN** the agent shows two charts with the same title and different options
- **THEN** the two cards have different ids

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

### Requirement: A file card shows no refused path and no whole root

A path that the session cannot read, the root of an analysis, and the root of an index root MUST give `invalid_path`. One such path MUST refuse the whole call, thus no card shows.

#### Scenario: A drive that the session cannot read

- **WHEN** the agent shows `/project/s9/x.csv`, and `s9` is not in the view of the session
- **THEN** the call gives `invalid_path`, and no card shows

#### Scenario: A whole drive or a whole analysis

- **WHEN** the agent shows `/project`, `/project/s1`, or the root `/B` of another analysis
- **THEN** the call gives `invalid_path`, and no card shows

### Requirement: A file card names its analysis live and after a reload

The marker `fromAnalysis` of an entry MUST reach the client on the stream and MUST be in the message after a reload of the transcript. The marker MUST have the id of the analysis. Its name is optional: a host can give only the id, and a client MUST take such a card. `show` MUST give the name. When a later card of one message takes a file from an earlier card, two entries MUST count as one file only when their analysis and their path are equal.

A later chart of one message MUST take each table that it reads, also a tree or a track, from the card of the script that wrote it, and a card that then holds only the script MUST go. Each other file of the script MUST stay in that card, with the script. Only a file in the folder of the conversation of the script can leave the card, because the path of another file can name a file of another analysis too. A chart MUST NOT take a file from a card of `show`. The parts of the message MUST stay as they are, because a client can read the files of a script from them.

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

#### Scenario: The other tables of a chart

- **GIVEN** a message with the card of a script that wrote `mutations.csv` and `domains.csv`, and a later chart of both
- **WHEN** a client asks which cards lost a file to a later card
- **THEN** the card of the script goes

#### Scenario: A file that the person asked for

- **GIVEN** the same message, and a card of `show` with `counts.csv`
- **WHEN** a client asks which cards lost a file to a later card
- **THEN** the card of `show` keeps the file

#### Scenario: A card with the id only

- **GIVEN** a card whose entry has `fromAnalysis: { analysisId: "B" }`
- **WHEN** a client checks the part
- **THEN** the part is valid, and the entry keeps the id
