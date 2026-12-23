# display-cards Specification

## ADDED Requirements

### Requirement: The id of a presentation card covers its whole content

The id of a presentation card MUST be the same for equal content and different for different content, also when only a nested member is different.

#### Scenario: Two charts with one title

- **WHEN** the agent shows two charts with the same title and different options
- **THEN** the two cards have different ids
