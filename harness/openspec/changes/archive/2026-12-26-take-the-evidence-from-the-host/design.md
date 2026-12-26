# Design

## Decisions

1. **The two questions are on `ArtifactRegistry`.** They are about a step, and they can meet an outage or an ended right. `register` has the same subject and the same failures, and the step knows how to wait for them. `HostFiles` works for a session and has only `FsError`.
2. **The harness names the files, the host names the versions.** The capture and the read tools know which files a step opened. The capture also reports an open that failed, thus the host must be able to say `absent`. `unknown` is a different answer: the host lost its record, and the read stays with `unknown:{runId}/{stepId}`.
3. **A hash that a tool gave wins.** A tool reads the version of now, which can be newer than the one that the sandbox saw. A read tool names the version of a project file also for a part of the file.
4. **The hash of an output comes from its item when the item holds the asked version.** `recordStoredFiles` writes `stored_version`. Else the harness reads the bytes at the asked version. No time takes part.
5. **The disk compares the change time with the start of the step.** The question carries `startedAtFsMs`, on the clock of the analysis trees. A host that fixes the versions does not read it. The version of a file on a disk holds its change time, thus an equal version and an earlier change time are one fact, and the item adds nothing to it.
6. **A download names its own version.** It never replaces a file, thus its row stands for a file that arrived during the step and for which the host has no version.
7. **The machine goes first.** `sandbox-server` ends a command and not the programs that it left in the background. With no machine, the list of the results and the last look of the host see the same folder. What still differs, the registry reports in `notCounted`.
8. **The list of the results is a step of the workflow.** A replay takes the recorded list and asks no host. The host bounds the list, and a file beyond its bound is among the files that are not stored. The disk realization has no bound, as the walk before it.
9. **`DBOS.patch` guards the new order.** A step that waits in a pause during an upgrade ends in the order that it recorded.

## Risks

- A sibling file of which a read tool read only a part takes the version of the host, and not the one that the tool saw. The outputs of a finished step do not change, thus the two are the same.
- The recorded list of a very large step is some megabytes in the system database.
