## MODIFIED Requirements

### Requirement: A running tool block shows the progress of its call

A `data-tool-progress` frame of the root agent MUST set the activity line of the running tool block of its `toolUseId` to the text of the frame. The frame MUST NOT add a part to the transcript. The line leaves on completion, the same as the line of a sub-agent.

#### Scenario: A download reports its bytes

- **GIVEN** a running `download` block
- **WHEN** a `data-tool-progress` frame for that call gives `a.gmt: 1.0 MB of 4.0 MB`
- **THEN** the block shows that text on its activity line, and the transcript holds no part of the frame
