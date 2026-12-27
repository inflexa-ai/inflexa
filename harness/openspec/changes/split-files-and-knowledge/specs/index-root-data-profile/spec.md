# index-root-data-profile

## REMOVED Requirements

### Requirement: Structurally familiar new files are absorbed without a model
**Reason**: One stored item that did not resolve ran the whole profile again.
**Migration**: "A replay keeps each stored item that still resolves".

## ADDED Requirements

### Requirement: A replay keeps each stored item that still resolves

The stored items SHALL name their members by scanner template, by the position and the values of a slot, or by path, never by an id of one scan. A variation that shows in a file name SHALL be stored the same way. The target of one file or one dataset SHALL also hold the key of the file, or null.

The profile workflow and the refresh of the facts SHALL replay the stored items against a fresh scan with one rule, before an agent starts. A target of one file SHALL resolve by its key first, then by its path. A path SHALL NOT resolve when the file there has another key. A new path SHALL also apply to the places of the variations and to the groups that name the file by path. A kept file with words of a profile on its key SHALL need no new words, also when it came from another drive. The words of a step SHALL NOT go into a stored profile.

A stored item, or a place of a variation, that does not resolve SHALL go alone. Its files that are still there SHALL be new files. When the replay covers each kept file, the profile SHALL complete with no sandbox and no model. The notes and the overview stay as they are, and the values of each variation are computed again. When files remain, the agent SHALL get the stored items that resolve, only the new files, and the old words of each group that did not resolve as a hint.

A file of an item with no note is not covered: the agent gets it as a new file. The rest of an earlier profile SHALL be stored by path up to a bound. A stored file of the rest is not new: it goes into the rest again. A file of the rest past the bound counts as new.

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

#### Scenario: A variation keeps its slot after a scan that reorders the sets

- **GIVEN** a completed profile whose variation shows in a slot of one set
- **WHEN** files are staged that make another set come first
- **THEN** the variation names the same slot of the same template, with values of the new scan

#### Scenario: Novel structure wakes the agent over the delta

- **GIVEN** a completed profile and new files that match no stored item
- **WHEN** the profile runs again
- **THEN** the agent gets the stored notes and the new files, and it does not write the stored notes again from nothing

#### Scenario: One described file gets a new name

- **GIVEN** a profile with a note on `meta/samples.csv`, whose column shows a variation
- **WHEN** the file gets the name `meta/design.csv`, and the profile runs
- **THEN** it starts no sandbox and asks no model, and the note and the variation name `meta/design.csv`

#### Scenario: One described file goes away

- **GIVEN** a profile with a note on `meta/samples.csv` and a note on a group
- **WHEN** a person deletes `meta/samples.csv`, and the profile runs
- **THEN** it starts no sandbox and asks no model, and the note of the group stays

#### Scenario: Another file comes to an old path

- **GIVEN** a profile with a note on `meta/samples.csv`
- **WHEN** the file moves to `old/samples.csv`, another file comes to `meta/samples.csv`, and the profile runs
- **THEN** the agent gets only `meta/samples.csv` as a new file, and the note is on `old/samples.csv`

#### Scenario: A described file comes from another drive

- **GIVEN** the profiles of `src1` and `src2`, and a note on a file of `src1`
- **WHEN** the file moves to `src2`, and the profile of `src2` runs
- **THEN** it starts no sandbox and asks no model, and the file of `src2` has the note

#### Scenario: The folder of a group gets a new name

- **GIVEN** a profile with a group over `raw/` and a note on `meta/samples.csv`
- **WHEN** the folder gets the name `2026`, and the profile runs
- **THEN** the agent gets the note on `meta/samples.csv`, the files below `2026` as new files, and the old words of the group as a hint

### Requirement: A profile replaces the words that a profile wrote on the files of its drive

A profile SHALL ask the host to make the keys of the files that its notes name, before it writes them. At its end it SHALL delete the words that a profile wrote on a key that its drive lists, outside of the folders of the known analyses, and that it did not write now. It SHALL NOT delete the words of a step, nor the words of a file that its drive does not list. A file with no key SHALL keep its words in the stored profile only, and the log SHALL name it.

#### Scenario: A file that is in another drive now

- **GIVEN** a file with words from the profile of `src1`, which moved to `src2`
- **WHEN** the profile of `src1` runs again
- **THEN** the words stay

#### Scenario: A busy file

- **GIVEN** a profile with notes on two files, and a host that always gives `busy` for the second one
- **WHEN** the profile ends
- **THEN** it is completed, the first file has its words, the log names the second one, and the next attempt after the wait tries again
