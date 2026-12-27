# Proposal

## Why

The key of a file came last, and only the regions hang on it. All else that the harness knows about a file hangs on a path, in many tables. Thus each look rewrites those tables when a file moves (`state/file-moves.ts`, `tasks/key-moves.ts`), and two rows of one output are copied onto each other. One described file with a new name also strands the replay of the whole profile, thus the drive gets a new profile with a sandbox and a model.

The host knows which file it is, where it is, which version it has, and who can read it. The harness knows what a run made and what an agent learned. Each fact about one file hangs on its key.

## What Changes

- `cortex_items` becomes two tables. The LISTING (`cortex_listed_files`) is the copy of the last look at an index root, and nothing refers to it by path. The OUTPUTS (`cortex_outputs`) are what a step, a run, or a chat made: the path at that time, the hash, and the key when the file is stored. A move never changes an output.
- The words about one file hang on its key (`cortex_file_notes`). The words of an output with no key hang on the output. The words about a group or a variation stay with their drive or analysis (`cortex_group_notes`).
- A download row hangs on the key.
- A look writes the listing and nothing else. **BREAKING** `followFileKeys`, `findFileMoves`, `copyOutputColumns`, `copyStoredKeys`, and `previousKeys` go.
- A profile finds a described file by its key, then by its path. A stored item that does not resolve goes alone. No replay strands.
- The rights on the words of a file come from the drives that list it now.
- A cleanup asks the host which keys are gone. It marks them, and it deletes their words after 30 days with the mark and a second answer.
- **BREAKING** The port of the files answers for a list of paths (`fileKeysOf`), and the host answers which keys are gone (`findGoneKeys`).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `file-key`: what hangs on a key, the questions to the host, and the cleanup. The move of records goes.
- `project-items`: the listing and the outputs are apart.
- `project-file-index`: where a note hangs, and the rights on it.
- `index-root-data-profile`: the replay with no strand, and what a replace deletes.
- `data-profile-init`: the key in the target of a stored item.
- `project-downloads`: the row hangs on the key.
- `file-regions`: one key for each file.
- `analysis-purge`: the tables of the footprint.
- `artifact-manifest`: the ids of an output.

## Impact

- Hosts: `HostFiles`, `DiskFileKeys`, `ListedFile`, `RegionFile`, `FileNotesAccess`, the accessors of `state/items.ts`, and `DataProfileTarget` change. Cortex reads and writes the tables in its release scripts. The CLI is the disk host.
- A migration moves the rows. The words of a drive with no key are written again by the next profile, from its stored result and with no model.
- Not changed: a project that does not hold an analysis finds its stored outputs by path and columns, with no word of a step.
- Visible: an output that left the folder of its analysis is a hit at the place where it is now. An open tab, and a finding, keep the path from before a move.
