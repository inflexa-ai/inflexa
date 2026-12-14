## ADDED Requirements

### Requirement: A quiet tool emits no call events

A tool definition MAY declare itself quiet. The tool adapter MUST emit no `tool-started` event and no `tool-finished` event for a call of a quiet tool. The call MUST still run, and the model MUST still read its result in the transcript. A quiet tool MUST be inline, and it MUST NOT ask an approval or be a script tool. A call that the loop refuses before it runs still shows its two events, because the loop writes them from the body of the workflow.

#### Scenario: The stream holds no frame of a quiet call

- **GIVEN** a turn in which the model calls a quiet tool and then replies with text
- **WHEN** a reader reads the frames of the turn
- **THEN** no `tool-started` or `tool-finished` frame names the quiet tool
- **AND** the reply text is in the frames

#### Scenario: A quiet call still runs

- **GIVEN** a turn in which the model calls a quiet tool
- **WHEN** the turn ends
- **THEN** the effect of the tool is stored, and the transcript of the model holds the call and its result

#### Scenario: The stored display holds no part of a quiet call

- **GIVEN** a turn in which the model calls a quiet tool
- **WHEN** the display of the turn is stored
- **THEN** no tool part of the stored display names the quiet tool

#### Scenario: A quiet tool that can show by another path is refused

- **WHEN** a tool declares itself quiet, and it is not inline, asks an approval, or is a script tool of an agent
- **THEN** the definition or the agent assembly throws an error that names the tool
