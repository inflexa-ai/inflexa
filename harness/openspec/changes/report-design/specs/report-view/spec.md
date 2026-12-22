## MODIFIED Requirements

### Requirement: The markers and the reference list are in the view
The build MUST number each reference one time, in the order of its first appearance, as the reference ladder requires. The markers of a block MUST be in the order that the block shows them. An entry whose reference names a derived table of the session MUST carry the script, the hash of the script, and the sources of the derivation. It MUST carry the name of the script where the call of the script gave one. An entry whose reference names a file of a run MUST carry the id and the name of the step that made the file, where the pinned evidence holds that name.

#### Scenario: Two blocks share one entry
- **WHEN** a table and a chart bind the same reference
- **THEN** the list holds one entry, and each block carries its number

#### Scenario: A derived table states its script
- **WHEN** a chart binds a table that a script of the session wrote
- **THEN** the entry carries the text of the script, and the path and the hash of each source

#### Scenario: A script with a name
- **WHEN** a chart binds a table of a script whose call has the description `Top 20 genes by padj`
- **THEN** the entry carries that name beside the text of the script

#### Scenario: A file of a step
- **WHEN** a table binds `runs/r1/T1S1/output/de.csv`, and the plan of the run names the step `Differential expression`
- **THEN** the entry carries the step `T1S1` with the name `Differential expression`

### Requirement: One draw module serves each surface
`report-render/chart-draw.ts` MUST import no Node module. It MUST register the chart themes and each named renderer with the chart runtime of the caller, and it MUST give an option whose axis formatters are functions and whose colors and font are those of the chart style that the caller names. A caller can give a style of its own. The option that goes in MUST stay as it is. The SVG of the harness MUST draw through that module.

#### Scenario: A genome axis reads as a position
- **WHEN** a caller binds the option of a Manhattan plot
- **THEN** the axis formatter gives the label of a chromosome and the position in megabases
