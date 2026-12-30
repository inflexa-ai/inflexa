# Proposal

## Why

The provenance log says what a step made (inflexa#1106), but it does not say what the step read outside its own folder. Without these reads, nobody can follow a result back to a file of the project or to the output of another step. Today the log says `cut` for each step, also for one that ended well. An entry is permanent, thus a read with no proof of its version must say so, and it must never get the name of another file.

## What Changes

- After its registration succeeded, a step keeps one entry for each file that it read outside its own folder, by a command or by a read tool. Each command names the same files as its inputs.
- One function (`nameReads`) names each read from the answers of the host and from the tables. A question with no answer gives an unknown read with a reason, and it never fails the step.
- The last entry of a step says if the list of the reads is complete, or why it is not (`step_reads`). When the facts cannot be made, the word is `no-facts`.
- A host can give its own record of the reads of a step (`ArtifactRegistry.readsOf`), with the parts and the digest of the received bytes. Only a complete record of the host gives the word `complete`.
- The harness can ask the host which analyses keep their outputs in a folder of the project (`ProjectViewAsk.outputFolders`), because one output must have one name on each path.
- The recorder keeps all facts of a unit of work in one transaction. A second execution of a step that finds `step_reads` keeps nothing.
- The time at which a step ended comes from the clock of the database, as the time of its start does.
- The looks of one command have a limit.
- Each option of `curl` with a credential is a listed form of a secret, also behind other short options (`-sSfu ana:pw`). Before, only `-u` and `--user` were.
- `read_file` gives the size of the whole file with each read, and `read_file_regions` records the table whose rows it counts.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `provenance-recorder`: the facts of what a step read, the word of the reads, and one transaction for the facts of a step.
- `artifact-manifest`: the registry can give the record of the host of what a step read.
- `project-read-view`: an ask can name output folders.
- `host-hooks`: `ArtifactRegistry.readsOf` is a gate.
- `exec-provenance-lineage`: `read_file_regions` records the table that it counted.

## Impact

- `src/execution/step-reads.ts` and `src/state/read-evidence.ts` (new), `src/execution/step-facts.ts`, `src/execution/artifact-registry.ts`, `src/provenance/recorder.ts`, `src/provenance/collector.ts`, `src/provenance/workspace-reads.ts`, `src/provenance/entry-text.ts`, `src/state/step-executions.ts`, `src/state/outputs.ts`, `src/state/listed-files.ts`, `src/workspace/project-view.ts`, `src/workspace/read-access.ts`, `src/workspace/file-looks.ts`, `src/workspace/filesystem.ts`, `src/tools/workspace/read-file.ts`, `src/tools/workspace/file-regions.ts`, `src/tools/script/file-tools.ts`, and `src/workflows/sandbox-step.ts`.
- `readsOf` and `outputFolders` are optional, thus a host with no log changes nothing. A host with a log that keeps outputs in an index root must answer `outputFolders`.
- The call record of a read tool gets the version and the size of the file.
- No table, no migration, no new dependency, and no new durable operation. No host gives a log today.
