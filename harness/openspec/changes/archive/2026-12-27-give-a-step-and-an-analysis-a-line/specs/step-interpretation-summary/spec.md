# step-interpretation-summary Specification

## ADDED Requirements

### Requirement: The summary of a step can hold one result line

The call that gives the step summary MUST take one optional line with the result of the step. The line MUST need no other model request. The `data-step-summary` part MUST hold the line, and it MUST have no such member when there is no line. The harness MUST drop a line that is empty, that is longer than 100 characters, or that has a number that the summary does not have. A dropped line MUST NOT change the summary. A thousands separator MUST NOT make two numbers different. A different sign MUST make them different. A digit inside a name, for example `ISG15`, MUST NOT count as a number.

#### Scenario: A step with a result

- **GIVEN** a summary that says that 2,300 cells stay after the filter
- **WHEN** the step agent gives the line `2300 cells after the filter`
- **THEN** the part holds the summary and the line

#### Scenario: A number that the summary does not have

- **WHEN** the line says `2,400 cells after the filter`, and the summary says 2,300
- **THEN** the part holds the summary and no line

#### Scenario: A step with nothing to say

- **WHEN** the step agent gives a summary and no line
- **THEN** the part holds the summary, and it has no member for the line
