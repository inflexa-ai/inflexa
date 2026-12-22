## ADDED Requirements

### Requirement: The prompt holds the chart guide of the block contract
The prompt MUST hold the text of the block contract that gives each chart type and the channels that it reads. The prompt MUST take the text from the contract, thus one source holds it. The catalog of the script tools shows the fields with no meaning, thus without the guide the agent does not know that a survival curve can show the number of subjects at risk, or that a forest plot can show its p-values.

#### Scenario: The guide of the contract is in the prompt
- **WHEN** a reviewer reads the system prompt of the report agent
- **THEN** it holds the description of the chart type field of the block contract, word for word

### Requirement: The prompt says how a claim prints
The prompt MUST hold the text of the block contract that says how a claim prints: the page prints the sentence as the agent wrote it, and a binding prints only its marker. The prompt MUST take the text from the contract.

#### Scenario: The rule of the contract is in the prompt
- **WHEN** a reviewer reads the system prompt of the report agent
- **THEN** it holds the description of the prose field of a claim, word for word

#### Scenario: A claim carries its number
- **WHEN** the agent writes a claim about the fold change of one gene, and binds the cell of that fold change
- **THEN** the sentence of the claim holds the fold change

## MODIFIED Requirements

### Requirement: The prompt teaches the preset, the statistics, and the track
The prompt MUST hold one paragraph that teaches four rules:

- A plot of a field takes its preset, and the preset draws the canonical figure of that field from one table.
- A statistic that the figure prints binds as a statistic of the chart block, and each statistic reads one cell of the pinned evidence.
- A second table that the figure draws beside its table binds as the track of the chart block.
- When a clustering orders an axis of a heatmap, its edge table binds as the tree of that axis. The axis takes the leaf order of the tree.

The paragraph MUST name no dataset and no preset list, because the chart guide of the prompt carries the presets and their channels. It MUST state no numeric anchor.

#### Scenario: The prompt carries the preset paragraph
- **WHEN** a reviewer reads the prompt module
- **THEN** one paragraph teaches the preset, the statistic of the chart block, the track of the chart block, and the tree of a clustered axis

#### Scenario: The paragraph names no data
- **WHEN** a reviewer reads the preset paragraph
- **THEN** the paragraph holds no dataset name and no numeral

### Requirement: A derivation of a small table runs in a script

The report agent MUST have `read_table` and `write_derived` as script tools, thus a derivation of a table of up to 16 MiB starts no container. `read_table` MUST read only a member whose bytes match its pinned hash. `write_derived` MUST write a new name under the derived directory of the session, and its record MUST hold each input that the script read, the code of the script, and the output hash. A larger table does not derive. A name with no extension MUST land as a CSV file with the extension `.csv`.

#### Scenario: A script derives a table with no container

- **WHEN** a script reads a pinned table, sums a column by group, and writes `by_group.csv` with the pinned table as its input
- **THEN** the session state holds one derivation record with the source hash, the script text, and the output hash
- **AND** no sandbox starts

#### Scenario: A rerun of the call gives its record back

- **GIVEN** a script whose derivation record landed
- **WHEN** the step of the call runs again
- **THEN** the call gives the record back, and no second record lands

#### Scenario: A pinned table whose bytes changed

- **WHEN** a script reads a pinned table whose bytes no longer match the pinned hash
- **THEN** the call throws an Error that says that the table changed after the pin

#### Scenario: The scripts of a session stay beside its page

- **WHEN** a script runs in the report thread `t-1`
- **THEN** its code is at `report-sessions/t-1/scripts/{invocationId}.js`

#### Scenario: A name with no extension

- **WHEN** a script writes the derived table `headline_summary`
- **THEN** the session holds `derived/headline_summary.csv`, and the call gives that path for a block to bind
