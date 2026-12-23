# Design

## Context

`FileNote.title` is optional in the contract, a write drops it, and no read gives it. The form of the profiler and the form of a step are one schema (`NoteSchema`). A group names itself in `target.name`.

## Goals / Non-Goals

**Goals:**

- Each new note of a file or a dataset has a title that a person can read in a list.

**Non-Goals:**

- A title for an old note, for a group, for a summary, or for a synthesis.
- The title in the hits of a search.

## Decisions

**The title is a part of the target in the form.** The targets `file` and `dataset` take a required `title`, and `group` has its required `name`. Thus each thing that an agent describes has exactly one short name, and a group with a second name does not parse. An optional `title` beside the description would let an agent leave it out, and it would let a group carry two names.

**The title is a part of the note after the form.** `notedTargetOf` moves it into `FileNote.title`, because it is the words of an agent, and the stored target of a profile holds no words. The stored type of a target does not change, thus a stored profile stays readable.

**One place for the words.** The description of `title` in the schema says what a title is. The two agents get it with their submission tool, thus no prompt repeats it.

**The replay gives the form back.** New files send the notes of an earlier profile back to the agent. `noteFormOf` is the inverse of `notedTargetOf`, thus the agent gets entries that the tool takes.

**At most 60 characters.** The bound of the schema is the enforcement, as for each other text. A longer title is an error that the agent corrects.

**One nullable column.** `cortex_file_notes.title`, permitted only for the target `item`. It is `NULL` for a note from before. The new check is `NOT VALID`, because each row of now obeys it, thus the migration reads no row.

**The embedding holds the title.** It comes before the description, thus a search by the short name finds the file.

## Risks / Trade-offs

- An agent writes more tokens, about ten for each described file. → The eval cases of the notes run before and after, and the pull request gives the numbers.
- The migrator refuses a migration that sorts before one that ran. → This change lands before the change that adds the title to a hit.
