## REMOVED Requirements

### Requirement: A derivation of a small table runs in a script

**Reason**: Its scenario "A rerun of the call gives its record back" is not true now. A script whose record landed does not run again.

**Migration**: "A script derives a small table" has each other sentence and scenario.

## ADDED Requirements

### Requirement: A script derives a small table

The report agent MUST have `read_table` and `write_derived` as script tools, thus a derivation of a table of up to 16 MiB starts no container. `read_table` MUST read only a member whose bytes match its pinned hash. `write_derived` MUST write a new name under the derived directory of the session, and its record MUST hold each input that the script read, the code of the script, and the output hash. A larger table does not derive. A name with no extension MUST land as a CSV file with the extension `.csv`.

#### Scenario: A script derives a table with no container

- **WHEN** a script reads a pinned table, sums a column by group, and writes `by_group.csv` with the pinned table as its input
- **THEN** the session state holds one derivation record with the source hash, the script text, and the output hash
- **AND** no sandbox starts

#### Scenario: A script with a landed record does not run again

- **GIVEN** a script whose derivation record landed, and then the host stopped
- **WHEN** the step of the script runs again
- **THEN** the script does not run, the agent reads the path of the table, and no second record lands

#### Scenario: A pinned table whose bytes changed

- **WHEN** a script reads a pinned table whose bytes no longer match the pinned hash
- **THEN** the call throws an Error that says that the table changed after the pin

#### Scenario: The scripts of a session stay beside its page

- **WHEN** a script runs in the report thread `t-1`
- **THEN** its code is at `report-sessions/t-1/scripts/{invocationId}.js`

#### Scenario: A name with no extension

- **WHEN** a script writes the derived table `headline_summary`
- **THEN** the session holds `derived/headline_summary.csv`, and the call gives that path for a block to bind
