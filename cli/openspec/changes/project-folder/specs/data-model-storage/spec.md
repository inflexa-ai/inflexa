## ADDED Requirements

### Requirement: The project folder, the download folder, and the copy answer are stored

`source_items` MUST have `standing`, 0 or 1, and at most one live item of a source MUST have 1. `projects` MUST have `download_dir`, NULL or a canonical absolute path, and `copy_answer`, NULL, 0, or 1. The migration MUST give each existing item the value 0, and each existing project NULL in the two columns.

#### Scenario: A second standing item is refused

- **GIVEN** a source with a live standing item
- **WHEN** a second live item of that source is written with `standing` 1
- **THEN** the write fails with a constraint error

#### Scenario: An upgrade

- **GIVEN** a database of the version before, with a project and its items
- **WHEN** the migration runs
- **THEN** each item has `standing` 0, and the project has no download folder and no copy answer
