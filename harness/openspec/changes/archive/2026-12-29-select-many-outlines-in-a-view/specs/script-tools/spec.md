## ADDED Requirements

### Requirement: A shape with many outlines gets no answer

One question to the data reader takes one outline. `measure_rows` and `measure_image` MUST refuse a shape with more outlines before they ask the data reader. The error MUST give the count of the outlines, and how to ask for each one. When the outlines need more conditions than one question can hold, the error MUST send the agent to an analysis run. The tools MUST NOT answer for some of the outlines.

#### Scenario: A shape with many outlines
- **WHEN** a script gives a shape with two outlines to `measure_rows` or to `measure_image`
- **THEN** the call fails, the error names the two outlines, and the data reader gets no read
