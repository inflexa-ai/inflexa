# Design

## Context

The reconcile of a step names a project read by the version of its item from before the start, and it compares that version with the one of the host now. It asks the host through `ReadAccess.findEach`, which lists exactly the read paths in one batch. Thus the host already gives the version of a file with no item, and nothing uses it.

## Goals / Non-Goals

**Goals:** no read of a project file, or of a file of another analysis, falls out with only a line in the log. No recorded version that the step possibly did not read.

**Non-Goals:** the reads of the own tree keep their rules. No new method of the port.

## Decisions

- **The time of the host stands in for a missing item, and never for an item.** A storage gives the start of a long upload as the time of the object. An upload that replaced a file during the step can thus have a time from before the start. An item of another version shows this, thus such a read is `unknown:`. `ItemBefore.isChangedSince` tells an item that changed after the start from a path with no item: without it, a listing during the step hides the earlier version.
- **`changedAt` is a new field beside `modifiedAt`.** A writer can set the modification time back, for example a copy that keeps the time of its source. The disk gives the change time of the inode, which no writer can set.
- **The hash `unknown:{runId}/{stepId}` holds the step.** An entity of the provenance is a path and a hash. With a constant text, two steps that read two versions would share one entity, and the record would say that they read the same bytes.
- **An output of another analysis with no item from before the start is always `unknown:`**, also when its stored copy is old: the time of a stored copy is the time of the upload, and not of the output.
- **A hash that a read tool gave stays in place of `unknown:`**, and a version that it gave stays in place of the one that the host gives now. An item and a download still win: they name the entity that other steps share, and their version did not change during the step.
- **The listing races a limit of 60 seconds.** A longer wait holds the end of a step for a record that can say "not known". The port takes no abort signal, thus the call of the host ends in the background, and nobody reads its answer.
- **The margin of the two clocks is 2 seconds.** The host and the step read two clocks, and a storage gives whole seconds. A file that came less than 2 seconds before the start is `unknown:`.

## Risks / Trade-offs

- A person who removes the newest version of an object in the storage makes an earlier version live again with its old time. The rule finds this only when an item exists. Accepted: the host makes no such removal.
- Two long uploads of one path before its first listing can name the second one. Accepted: no item shows the first one.
- A reader that compares hashes with no scheme can match a run id. The search of the cli skips the scheme.
