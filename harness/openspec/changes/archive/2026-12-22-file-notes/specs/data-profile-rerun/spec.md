# Spec Delta

## MODIFIED Requirements

### Requirement: Structurally familiar new files are absorbed without a model

The stored items SHALL name their members by scanner template, by the position and the values of a slot, or by path, never by an id of one scan. A variation that shows in a file name SHALL be stored the same way.

The profile workflow SHALL replay the stored items against a fresh scan before it starts an agent. A file that fits a stored template joins its group, and the facts are computed again, with no sandbox and no model. When the replay covers each kept file, the profile completes there. The notes and the overview stay as they are, and the values of each variation are computed again. When files remain, the agent gets the stored items and only the new files.

The rest of an earlier profile SHALL be stored by path up to a bound. A stored file of the rest is not new: it goes into the rest again. A file of the rest past the bound counts as new, thus the agent gets it again.

When a template, a slot, or a stored path no longer resolves, the profile SHALL run again in full. It SHALL NOT complete with a part of the earlier items.

#### Scenario: Template-matching files absorb deterministically

- **GIVEN** a completed profile whose group covers a per-sample template
- **WHEN** files for additional samples that match that template are staged
- **THEN** the replay adds them to the group, computes the counts and the signature again, and completes without a model call

#### Scenario: A new member keeps the notes of its group

- **GIVEN** a group with a note, and one of its files with its own note
- **WHEN** a new file joins the group
- **THEN** the note of the group and the note of the file stay

#### Scenario: An unchanged tree costs no model call, residue included

- **GIVEN** a completed profile that left some files in the rest, within its bound
- **WHEN** the profile runs again over the same tree
- **THEN** it completes without a model call, and the same files are in the rest

#### Scenario: A dimension's slot binding survives a re-scan that reorders the sets

- **GIVEN** a completed profile whose variation shows in a slot of one set
- **WHEN** files are staged that make another set come first
- **THEN** the variation names the same slot of the same template, with values of the new scan

#### Scenario: Novel structure wakes the agent over the delta

- **GIVEN** a completed profile and new files that match no stored item
- **WHEN** the profile runs again
- **THEN** the agent gets the stored notes and the new files, and it does not write the stored notes again from nothing

#### Scenario: A stranded recipe falls back loudly

- **GIVEN** stored items whose templates no longer resolve against the fresh scan
- **WHEN** the profile runs
- **THEN** it profiles the tree in full, and the log names what did not resolve

#### Scenario: A step that resolves to no group strands rather than deleting it

- **GIVEN** a stored item whose files are all deleted
- **WHEN** the profile runs
- **THEN** it does not complete by the replay alone
