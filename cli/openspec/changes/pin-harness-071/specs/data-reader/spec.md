## ADDED Requirements

### Requirement: The pinned reader answers aggregate questions and omits the slide label

The pinned reader MUST answer aggregate questions about a supported table. The preview of a slide MUST exclude the label image.

#### Scenario: An aggregate question gives a sum for each group

- **GIVEN** a table with a group column and a numeric column
- **WHEN** an agent asks the pinned reader to sum the numeric column for each group
- **THEN** the reader returns the sum for each group

#### Scenario: A slide has a label image

- **GIVEN** a slide that contains a label image
- **WHEN** the pinned reader gives the slide preview
- **THEN** the preview excludes the label image
