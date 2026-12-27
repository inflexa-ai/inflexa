# workbench-view Specification

## ADDED Requirements

### Requirement: The view of a table names its sheet

The view of a table MUST be able to name one sheet of a workbook by its name. Null MUST be the first sheet, and it MUST be the default.

#### Scenario: The second sheet of a workbook

- **WHEN** a reader parses a view of a workbook with the sheet `Treated`
- **THEN** the view has this sheet, and a view that names none has null
