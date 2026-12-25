# Delta: chat-turn

## ADDED Requirements

### Requirement: An identity field keeps its Unicode form

The check of an attached reference MUST accept an identity field in each Unicode normalization form, and it MUST NOT change the form. Two fields that differ only in their form MUST stay two targets. The refusal of a credential MUST read the field as it is and in its composed form.

#### Scenario: A file name with a decomposed accent

- **GIVEN** a `file` reference whose path and column hold an accent as a letter and a mark
- **WHEN** a person sends the message
- **THEN** the turn starts, and the agent reads the exact path and column
