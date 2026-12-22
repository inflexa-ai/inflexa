## MODIFIED Requirements

### Requirement: The report tools name their calls
The report tools MUST give a call detail that names their subject. `add_block` names the kind, with the title of a section or the file name of a bound artifact. `change_block`, `move_block`, and `remove_block` name the block id. On an ok outcome, `preview_report` names the count of its blocks. `record_report_version` names the version on a creation, and it names the replacement on a later record. `look_at_block` names the blocks and the count that it showed, and the listing tool names the listed count with the truncation.

#### Scenario: An added section names its title
- **WHEN** the agent adds a section block titled "Summary"
- **THEN** the call line reads the kind and the title

#### Scenario: An added table names its file
- **WHEN** the agent adds a table block bound to a workspace path
- **THEN** the call line reads the kind and the file name of the path

#### Scenario: A re-record names the replacement
- **WHEN** the agent records on a thread that holds a version
- **THEN** the call line names the update, and it does not read as a refusal
