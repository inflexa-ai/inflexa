# Spec Delta

## ADDED Requirements

### Requirement: A tool declares that its calls never move to the background

A tool definition MUST be able to declare `inline: true`. A call of such a tool MUST run to its end inside its turn, also when a user message arrives. When a definition does not declare it, each call of the tool can move to the background. A tool that declares `startsWorkflow: true` MUST NOT declare `inline: true`, because its child continues on its own. `defineTool` MUST throw at construction for a definition that breaks this rule.

#### Scenario: A tool with no declaration is promotable

- **WHEN** a tool is constructed with no `inline` field
- **THEN** the packaged `Tool` is promotable

#### Scenario: An inline tool finishes before the message enters

- **GIVEN** a running call of a tool with `inline: true`
- **WHEN** a user message arrives
- **THEN** the call ends with its own result, and the message enters the request after it

#### Scenario: A workflow tool cannot be inline

- **WHEN** a tool is constructed with `startsWorkflow: true` and `inline: true`
- **THEN** construction throws, and the error names the tool

### Requirement: A tool can give the summary of a background result

A tool definition MUST be able to declare `summarize(output)`, which gives the text of the notification item and the reference to the full output. When a definition does not declare it, the harness MUST use the model view of the output, cut to the cap of a tool result.

#### Scenario: A declared summary is used

- **GIVEN** a tool with `summarize` that gives the text `3 files` and a reference
- **WHEN** a promoted call of the tool ends
- **THEN** the `call.done` item holds the text `3 files` and the reference

#### Scenario: The default summary is the cut model view

- **GIVEN** a tool with no `summarize`, and a promoted call whose output is larger than the cap
- **WHEN** the call ends
- **THEN** the item holds the cut model view and a reference to the kept text
