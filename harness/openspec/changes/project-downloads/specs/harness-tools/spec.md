## MODIFIED Requirements

### Requirement: A tool declares that the model can start its calls in the background

A tool definition MUST be able to declare `backgroundable: true`. In a turn with background calls, the schema of such a tool that the model reads MUST hold the boolean field `background`. The field MUST NOT be part of the input schema of the tool: the adapter MUST remove it from the input before the parse and before `execute`. In a run with no background calls, the schema MUST NOT hold the field. A tool that declares `inline: true` or `startsWorkflow: true` MUST NOT declare `backgroundable: true`. `defineTool` MUST throw at construction for a definition that breaks this rule. `run_script` and `download` MUST declare it.

#### Scenario: The field is only in a turn with background calls

- **GIVEN** a tool with `backgroundable: true`
- **WHEN** a chat turn and a step agent each list their tools
- **THEN** the schema of the tool in the chat turn holds `background`, and the schema in the step agent does not

#### Scenario: The tool never reads the field

- **WHEN** the model calls a backgroundable tool with `{ gene: "EGFR", background: true }`
- **THEN** `execute` gets `{ gene: "EGFR" }`

#### Scenario: An inline tool cannot be backgroundable

- **WHEN** a tool is constructed with `inline: true` and `backgroundable: true`
- **THEN** construction throws, and the error names the tool
