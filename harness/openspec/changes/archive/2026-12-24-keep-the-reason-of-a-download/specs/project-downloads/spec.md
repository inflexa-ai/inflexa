# Spec delta: project-downloads

## ADDED Requirements

### Requirement: A download keeps its reason

A call of `download` MUST give a `reason` of at most 300 characters, counted before the cleaning. The check of the input MUST refuse a reason that holds a character that a person does not see, other than a tab or a line break, and MUST tell the agent to write it again. The refused characters are the control, format, default-ignorable, private use, and noncharacter classes of Unicode, a lone surrogate, and the known blank signs and placeholders. A different disguise of a secret is a limit: a filter cannot list each one. It MUST clean each other reason: one line, and a marker in place of each secret that the rules of the shared memory or of the detail of a tool call find. It MUST refuse a reason with no text left after the cleaning. The row of each file of the call MUST hold the clean text. `file_stat` MUST give the reason of a file under `/project/` when it gives its source. A call that transfers nothing MUST leave the reason of the rows. A row with no reason MUST give none.

#### Scenario: An agent of another analysis asks why a file is there

- **GIVEN** a Series that analysis `A` downloaded with the reason `Validate the basal signature in an independent cohort`
- **WHEN** an agent of analysis `B` of the same project calls `file_stat` on a file of it
- **THEN** the result gives the accession and that reason

#### Scenario: The project has the source

- **GIVEN** a downloaded URL with its reason
- **WHEN** a second call gives the same URL with another reason
- **THEN** the call gives the existing path, and `file_stat` gives the first reason

#### Scenario: A reason with a credential

- **WHEN** a call gives a reason that holds an API key and a line break
- **THEN** the row holds one line, with a marker in place of the key

#### Scenario: A split key

- **WHEN** a call gives a reason that holds an API key with a space inside it
- **THEN** the row holds a marker in place of the key

#### Scenario: A hidden character

- **WHEN** a call gives a reason that holds a zero-width character, a bidi override, or a control character
- **THEN** the call fails and says to write the sentence again, no request goes out, and no person is asked

#### Scenario: A reason with no text

- **WHEN** a call gives a reason of spaces and line breaks
- **THEN** the call fails, no request goes out, and no person is asked

#### Scenario: A changed file

- **GIVEN** a downloaded file whose bytes a person changed
- **WHEN** an agent calls `file_stat` on it
- **THEN** the result gives no source and no reason
