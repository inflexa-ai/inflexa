## MODIFIED Requirements

### Requirement: A file card names its analysis live and after a reload

The marker `fromAnalysis` of an entry MUST reach the client on the stream and MUST be in the message after a reload of the transcript. The marker MUST have the id of the analysis. Its name is optional: a host can give only the id, and a client MUST take such a card. `show_file` MUST give the name. When a later card of one message takes a file from an earlier card, two entries MUST count as one file only when their analysis and their path are equal.

#### Scenario: A reload keeps the analysis of a file

- **GIVEN** a stored card with the file `reports/r1/report.html` of analysis `B`
- **WHEN** the transcript is reloaded
- **THEN** the entry has the `fromAnalysis` of `B`

#### Scenario: One path in two analyses

- **GIVEN** a message with a card of `runs/r1/qc.png` of the own analysis, and a later card of `runs/r1/qc.png` of analysis `B`
- **WHEN** a client asks which cards lost a file to a later card
- **THEN** no card lost a file

#### Scenario: A card with the id only

- **GIVEN** a card whose entry has `fromAnalysis: { analysisId: "B" }`
- **WHEN** a client checks the part
- **THEN** the part is valid, and the entry keeps the id
