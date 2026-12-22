# Spec Delta

## MODIFIED Requirements

### Requirement: Each output has a format that a reader understands

`sandboxAnalysisStepStandardsPrompt` MUST name the default formats of the data that a step writes, with the reason: Parquet for a table, and `.h5ad` for an annotated matrix. The reason is that these formats keep the types and the exact values, that Python and R both read them, and that they load faster than text. The prompt MUST name only a format that both Python and R read back in the sandbox.

The prompt MUST name the cases that keep a different format: a format that the request or the next tool asks for, and a small table whose only reader is a person. The prompt MUST state that a step writes no CSV copy of a Parquet table, because an agent converts it when a person asks. The rule is about data, thus a figure and a report keep their own formats. A reader understands each file without the script that made it. The prompt MUST NOT give a list of fixed column names.

A template step keeps the outputs of its template in the files and the formats that the template writes. The template-step section MUST state this.

#### Scenario: The prompt states the principle

- **WHEN** a plannable analysis-step agent's prompt is assembled
- **THEN** it names Parquet for a table and `.h5ad` for an annotated matrix, with the reason, and it names no fixed column name

#### Scenario: A later step reads the table

- **WHEN** a step writes a table for a later step, and the request names no format
- **THEN** the step writes the table as Parquet, with no copy in a text format

#### Scenario: A person asks for a format

- **WHEN** the request asks for an Excel or a CSV file
- **THEN** the step writes that file in the format of the request
