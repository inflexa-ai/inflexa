# report-brief Specification

## Purpose
Define the structured brief of a report session: the contract that the conversation agent writes, the seed text that the report session reads, and the parse that a host uses to show the brief.

## Requirements
### Requirement: The brief is a title, an objective, and sections with items
A brief MUST hold a `title`, an `objective`, and four sections: `audience`, `findings`, `exclusions`, and `openQuestions`. Each section is a list of items. `audience` MUST hold at least one item, and each other section can be empty. The findings are in order of strength. The contract MUST be in a module that imports only `zod`, thus a browser host validates with the same schema.

#### Scenario: A brief with no audience is refused
- **WHEN** a caller validates a brief with an empty `audience`
- **THEN** the schema refuses it

#### Scenario: A brief with no findings is valid
- **WHEN** a caller validates a brief with an empty `findings` section
- **THEN** the schema accepts it

### Requirement: Each part of the brief is one bounded line
Each item, the title, and the objective MUST be one line with a character that is not white space, and each one MUST carry a length bound. A section MUST hold at most 8 items.

#### Scenario: A brief with a line break in an item is refused
- **WHEN** a caller validates a brief whose finding holds a line break
- **THEN** the schema refuses it

### Requirement: The seed text is the canonical form of the brief
The seed text MUST start with the line `# Report Brief`. Then each field MUST follow in a fixed order, as one `## <name>` heading and one `- <item>` line for each item. An empty section MUST give no heading.

#### Scenario: An item that reads as a heading stays an item
- **WHEN** a finding is the text `## Audience`
- **THEN** the seed text holds the line `- ## Audience`, and the parse gives the finding unchanged

### Requirement: The parse gives the brief back
The contract MUST give the parse of the seed text, and the parse of a formatted brief MUST give the same brief. The parse MUST stop at a line that is not a heading or an item of the brief, thus the copy of the working memory after the brief is not part of it. A text that does not start with the heading, or that misses a required field, MUST parse to no brief.

#### Scenario: A round trip keeps the brief
- **WHEN** a caller formats a brief and parses the text
- **THEN** the parse gives the same brief

#### Scenario: The memory copy is not part of the brief
- **WHEN** the seed text holds the brief and then the heading of the working memory with its entries
- **THEN** the parse gives the brief alone
