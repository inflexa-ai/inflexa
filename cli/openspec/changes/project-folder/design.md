## Context

A source stages its items by hard link into its root, and a pass mirrors the items. The pass runs in one queue for each source and hashes each new file. The walk skips each entry that starts with a dot, each link, and each noise folder.

## Goals / Non-Goals

**Goals:** no add step for the project folder; a download that a step can read at once; no model before a message of a person.

**Non-Goals:** no change of the source rules, of the walk, or of the hash of a pass; no compatibility path for the reference store; no change of the provenance recorder.

## Decisions

1. **A flag on the item, not a second kind of source.** The pass, the mount, the records, and the views work with no change. A comparison of the item path with the home folder of the project cannot replace the flag, because after a move the item holds the old path.
2. **The server makes sure of the item at the open of a chat.** A migration cannot do it, because it must resolve real paths and apply the source rules. An open is the deliberate act that runs the pass already.
3. **The stage of a download does not use the queue of the source.** The first pass of a large folder can take minutes, and the agent that asked for the file waits. The stage takes only the publish lock, for the check that the item is live and for the rename. The server holds the paths that arrived while a pass runs, and the pass does not remove a record that is in that set. The set is empty again when no pass runs.
4. **The hash of a download comes from the harness.** The stage compares the size, and writes the version tag that the file has after its link. The next pass then finds equal tags and reads nothing.
5. **The answer about a copy is on the project.** It covers the project folder and the download folder. Each other item keeps its own consent from its add.
6. **A message starts the profile in the queue of the source.** Thus it runs after a pass that runs, and it sees the files of that pass. The mark in SQLite stays the one record that a profile is pending. `source refresh` keeps its trigger, because a person runs it to get the profile.
7. **`inflexa geo download` goes.** The tool of the harness has the same code path, and a command needs its own resolution of the folder and its own approval.

## Risks / Trade-offs

- [The first pass hashes a large project folder] → It does so in the background, as for each added folder. No turn waits, and a file that the pass did not reach reads as absent.
- [A file of the project folder that a person also added has two paths] → Accepted. The entry of an item never changes.
- [A download into a folder with a name that the walk skips] → The tool result names each such file.

## Migration Plan

One SQLite migration adds the columns with constant defaults. The release note names the folder of the old store and the command `inflexa source add`.
