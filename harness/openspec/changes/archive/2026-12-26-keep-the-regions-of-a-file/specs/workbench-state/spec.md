## ADDED Requirements

### Requirement: The paths of a state move with their files

When a look finds moved files, the harness MUST change each text of a stored state that is the old path of such a file, as an agent names it. It MUST change nothing else of the state, and it MUST increase the revision by 1. A state with no such path MUST stay as it is, and so MUST a state that the new paths make too large for a write. This is the one case in which the harness reads the content of a state.

#### Scenario: An open tab of a moved file
- **GIVEN** a state at revision 3 with the text `/project/src1/raw/a.tif`
- **WHEN** the file moves to `2026/a.tif`, and a look runs
- **THEN** the state has the text `/project/src1/2026/a.tif` and the revision 4

#### Scenario: A window with the old state
- **WHEN** a window writes with revision 3 after the look
- **THEN** it gets a stale-revision error with revision 4
