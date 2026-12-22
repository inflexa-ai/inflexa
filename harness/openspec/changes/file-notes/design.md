# Design

## Context

See proposal.md for the reason. The scan already gives what this design needs: sets with templates and slots, leftovers, companions, and a header for one file of each set. The resolver computes membership and the partition from operations on that menu. The absorb replays a stored recipe against a fresh scan.

## Goals / Non-Goals

**Goals:** one form for an agent; facts and notes that are different types; a smaller question and a smaller answer with the same facts for a planner.

**Non-Goals:** one table for all items (the next change), the detection of a dataset by its metadata (the next change), a new shape of the scan or of `scan_inputs`, and a reader for the old record.

## Decisions

### D1. One target union replaces the four operations and the member annotations

```ts
type NoteTarget =
  | { kind: "file"; path: string }
  | { kind: "dataset"; path: string }            // a folder that is one thing
  | { kind: "group"; name: string; members: GroupMembers[] };
type GroupMembers = { setId: string } | { setId: string; slotId: string; values: string[] } | { paths: string[] };
```

`use` is a group of one set. `merge` is a group of several sets. `split` is several groups, each with some values of one slot. `group` is a list of paths. An annotation of a member is a note on a file. Thus no `reason` has a place, and one group per value is written out, because each group needs its own description.

*Alternative:* keep the four operations with a note inside each. It keeps two ways to say "this file": a group of one path, and an annotation.

### D2. A file that a group holds can have its own note

A note on a file covers the file when no group holds it. When a group holds it, the file stays in the group, and the note is an addition. Two groups that hold one file are an error, as today. A dataset covers each kept file below its folder.

### D3. The stored item is facts plus a note or null

```ts
type ProfileItem = { id; target: StoredTarget; facts: ItemFacts; note: FileNote | null };
type StoredTarget = file | dataset | { kind: "group"; name; members: StoredMembers[] } | { kind: "unclassified"; paths; truncated };
```

`StoredMembers` names a template and a slot position in place of an id of one scan. Thus the item is its own recipe, and the separate list of steps goes. `note: null` is "no agent described it", which replaces `described: false` and the stand-in sentences. `overview: null` is a profile of facts only.

### D4. The host reads the values of a column

The agent names a variation and where it shows: a slot of a set, or a column of a file. Before the resolution, the host reads one bounded prefix of each named file and takes the distinct values of the column. A column that the header does not hold is an error that goes back to the agent. A file that the host cannot read as a table gives `values: null`, and the description names the values. The resolver stays pure: it takes the read columns as an argument, thus the absorb and the refresh of the facts use the same function.

*Alternative:* the agent gives example values, as today. Then an agent writes a fact, and nothing tests it.

### D5. One closed list of kinds

`contracts/file-notes.ts` holds each kind with one line of definition. The Zod enum, the prompt, and the type come from it. The list merges the roles, the categories, and the free `dataType` of a step, and it adds what a step makes: a result table, a figure, a model. `other` stays, and the description says what the file is.

### D6. A step uses the same targets over its own files

The follow-up request scans the manifest of the step by name with the set detection of the profile, and it lists sets and single files. The agent submits notes. There is no coverage rule: a script, a log, or a scratch file needs no note, and it keeps its facts. The tool id `submit_file_metadata` stays, thus the allowlists and the usage records do not change.

One submission is the whole answer, as in the profile, thus the cell keeps no record of described paths.

### D7. The raw tier depends on the note

A log, an `.h5ad`, an `.rds`, a `.pkl`, or an `.npz` with no note stays out of the default search. With a note it is a normal row. The note of a group of outputs is one row of the type `output-group`, and its files get rows with their facts only. Thus 40 equal plots give one good hit.

### D8. The body of a profile holds no lease

The body calls the readouts with no lease. The readout of an HDF5 file says that the host cannot read it. The decoder of `scan_inputs` stays, because the agent calls it after it acquired a sandbox. The replay path of the earlier lease order goes: the migration ends each profile workflow that did not end, thus none replays.

### D9. Old profiles get a new run

The migration removes each stored result and the profile rows of the file index, sets a completed or running profile to `pending`, and ends the workflows of a profile that still run. The next trigger of the embedder starts a new profile. *Alternative:* a reader for both shapes. It keeps the code that this change removes.

## Risks / Trade-offs

- [The tokens of one new profile for each drive after the upgrade] → the brief accepts it, and the facts of an index root show at once with no model.
- [A planner loses a fact that a removed field gave] → the evals grade the text that a planner reads, before and after.
- [The GUI refuses the new record] → named in the pull request, and it ships in the same release.
- [A column read adds I/O to a submit] → at most 12 variations with 4 places each, one prefix of 256 KiB for each file.
