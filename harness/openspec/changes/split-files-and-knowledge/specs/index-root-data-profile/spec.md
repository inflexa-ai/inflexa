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

### Requirement: A stored profile gives no words about a protected file

Each reader of the stored profiles SHALL ask the rule of the project-file-index spec with the index roots of its view: the planner, the step seed, the run agent, `inspect_data_profile`, and a host. A shut item SHALL keep its path or its pattern and its counts, and it SHALL have no note and no columns. A shut group SHALL have its pattern in place of its name, because an agent gave the name. The overview SHALL be absent when a protected index root of the view lists any file of the index root.

The answer SHALL say why: `withheld` with the value `protected_files`, for the overview and for each shut item. An item whose file no open index root of the view lists any more, and no protected one, SHALL be shut with the value `not_listed`. A described file with no key SHALL count as listed only while its index root lists its path, or a file below it. An agent SHALL read one sentence with that reason in the place of the summary. With `withheld`, the reason of a failed profile SHALL be a fixed text, because it can hold words about the files. A row that gives no result and no failure SHALL have no `withheld`.

#### Scenario: The profile of a protected drive

- **GIVEN** a completed profile of the protected index root `src1`
- **WHEN** the planner starts, and an agent calls `inspect_data_profile` for the overview and for the items
- **THEN** each one gets the paths and the counts, no note, no column, and no summary, and the reason `protected_files`

#### Scenario: An open drive with one file of a protected drive

- **GIVEN** the open index root `src1` with a described file, a group, and a summary, and a protected index root that lists the key of the described file
- **WHEN** an agent reads the profile of `src1`
- **THEN** the file has no note, the group keeps its note, and the summary is absent with the reason `protected_files`

#### Scenario: A failed profile

- **GIVEN** a failed profile of an index root with a protected file, whose reason names a file
- **WHEN** a host or an agent reads its state
- **THEN** it gets the state `failed` with a fixed text

#### Scenario: A described file that is gone

- **GIVEN** a view with no protected index root, and a stored profile with a note on a file that no index root lists any more
- **WHEN** an agent reads the items before the next profile
- **THEN** the item has its path, no note, and the reason `not_listed`, and the summary is there

#### Scenario: A described file with no key that left its drive

- **GIVEN** a stored profile of an open index root with a note on a file with no key
- **WHEN** the index root does not list the path any more
- **THEN** the item has no note

#### Scenario: No protected drive

- **WHEN** a reader reads the profile of an open index root that shares no file with a protected one
- **THEN** the answer has no `withheld`, and each word is there

### Requirement: The words of a drive are written again after a file leaves into a protected drive

When a protected index root of a view lists a file that left an open index root since the words of the open one were written, a reader of that view SHALL NOT get the overview, the reason of a failure, the words of the group of the file, and the variations of the open index root, in a stored profile and in a search. This SHALL begin with the look that sees the file go and the look that lists it in the protected index root, in each order. It SHALL hold through each refresh, each profile with no model, and each failed profile, until a profile wrote these words again with a model.

The words of an open index root SHALL wait for a rewrite while an index root that its host protects lists such a file. While they wait, a trigger SHALL run a profile also with no change of the files, and the profile SHALL ask the model. The model SHALL NOT get the old words that wait. The other notes SHALL stay. One profile SHALL write the words again for all the files that left before its start. The move of a file between two open index roots SHALL start no sandbox and ask no model.

#### Scenario: From an open drive to a protected drive

- **GIVEN** the open index root `src1` with a summary, a variation, the group `reads`, and the group `tables`, and the protected index root `src2`
- **WHEN** a file of `reads` moves to `src2`, and a look at each one runs, in each order
- **THEN** a reader gets no summary, no variation, and no words of `reads` of `src1`, and it gets the words of `tables`

#### Scenario: A refresh does not open the words

- **GIVEN** the words of `src1` that wait for a rewrite
- **WHEN** the facts of `src1` are refreshed, also more than one time
- **THEN** the words are still shut, and the host learns that `src1` needs a profile

#### Scenario: The new profile opens them

- **GIVEN** the words of `src1` that wait for a rewrite
- **WHEN** the host triggers `src1` with no other change, and the profile completes
- **THEN** the model got no old summary and no old words of `reads`, each reader gets the new words, and the note of `tables` is the old one

#### Scenario: Many files move at once

- **GIVEN** 1,000 files of two groups of `src1` that move to `src2` at once
- **WHEN** the looks run, and the host triggers `src1` two times
- **THEN** one profile asked the model, and the second trigger starts no work

#### Scenario: The new profile fails

- **WHEN** the profile that writes the words again fails
- **THEN** the words stay shut, and the next attempt after the wait writes them

#### Scenario: A move between two open drives

- **WHEN** a described file moves from `src1` to the open index root `src3`, and the profiles of the two run
- **THEN** no sandbox starts, no model is asked, and the summary of `src1` stays

#### Scenario: The other drive becomes protected later

- **GIVEN** a file that moved from `src1` to the open index root `src3`
- **WHEN** the host protects `src3`
- **THEN** a reader gets no summary of `src1` from that time, and the words wait after the next look at `src3`

#### Scenario: The last file leaves

- **GIVEN** the open index root `src1` with a summary
- **WHEN** each of its files moves to the protected index root `src2`, and the profile of `src1` completes with no file to describe
- **THEN** `src1` has no result, no words of it wait, and the host learns that it needs no profile
