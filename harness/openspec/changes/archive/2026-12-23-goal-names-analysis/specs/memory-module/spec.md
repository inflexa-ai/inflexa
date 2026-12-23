# memory-module Specification

## ADDED Requirements

### Requirement: A goal gives the name of its analysis

A goal chain of a read view MUST carry the `title` of its current goal when that goal has a title. `analysisNameOfGoal` MUST give that title on one line. For a goal with no title it MUST give the text of the current goal by the rule of the thread titles (`deriveThreadTitle`): a short text as it is, else a cut at a word of at most 40 characters and an ellipsis. A cut MUST NOT split a character. The name MUST hold no control character and no bidi format character, and MUST NOT be blank. A title that has nothing else counts as no title. A title above 240 characters gets the same cut at 240. It MUST make no model call.

#### Scenario: A goal with a title

- **GIVEN** an active goal with the title "IL16 in responders"
- **WHEN** a host reads the catching-up view and asks for the name
- **THEN** the goal chain carries the title, and the name is "IL16 in responders"

#### Scenario: A goal with no title

- **GIVEN** an active goal with only the text "Find the genes that separate responders from non-responders"
- **WHEN** a host asks for the name
- **THEN** the name is the start of the text, cut at a word, with an ellipsis

#### Scenario: A refined goal

- **GIVEN** a goal with a title, and a goal with no title that refines it
- **WHEN** a host asks for the name
- **THEN** the name comes from the text of the refined goal, not from the title of the first goal

#### Scenario: A title with a control character

- **WHEN** the title of the goal holds an escape character
- **THEN** the name does not hold it

#### Scenario: A title with nothing to show

- **GIVEN** a goal whose title holds only control characters
- **WHEN** a host asks for the name
- **THEN** the name comes from the text of the goal
