# Design

## Context

`ReadAccess` decides a path and reads it through `HostFiles` (host-files spec). A tool of an agent already reads this way. The code that is left reads below `resolveWorkspaceRoot`:

| Read | Of finished work |
| --- | --- |
| `loadStepSummariesFromDisk`, for the seed of a step, the end of the steps, and the checks of the synthesis | yes, the steps that a retry reuses |
| `readSynthesisText`, for the pin of a report, the memory fold, the run stream, and the route of the local server | yes, except the run stream |
| `fillInputHashesFromDisk`, the inputs in the own tree and in another analysis | yes, each input of an earlier run |
| The walk, the hashes, and the datasets of the outputs of a step, its table headers, the scratch of a profile, the records of a lease, the write tools | no, only the current work |

The folder of a step leaves the disk only after its run ended and each of its files is stored. The folder of a chat stays. Thus a step of the current run never reads a folder that left.

An entity of the lineage is a path and a hash, in each host. The registry gets each file of a dataset with the hash of that file.

## Goals / Non-Goals

**Goals:**

- One way to read finished work: `ReadAccess`.
- An edge of the lineage meets the entity that the step before wrote.
- A host that keeps each file on its disk gives the same answers as before.

**Non-Goals:**

- The outputs of the current step. They are on the disk, and the reconcile hashes them there.
- The columns `artifact_id` and `file_id` of an item.

## Decisions

### The summaries

One function reads the summaries of a list of steps with `ReadAccess.firstBytes`, thus one call of the port serves many steps, with a bound of 1 MiB for each. It gives the summaries, and the ids of the steps with none. A read that fails is an `err`, which the DBOS step of the caller throws. The two steps of the run workflow that read the summaries get retries, because the read can now cross a network.

The caller decides what a missing summary means. The seed of a step and the end of the steps ask only for completed steps, thus there it is an error in the log. The checks of the synthesis ask for each step of the plan, thus there it is normal.

`UpstreamHandoff` holds `summary: { markdown, path } | null`. With `null`, the briefing says that the step completed and that its summary is missing, and it tells the agent to read the files.

Alternative: fail the step. A completed step can have no summary, because the request for it can fail and that does not fail the step.

### The edges of the lineage

The disk stays the first place, because the change time of a file there proves that no write came after the start of the step. A read that finds no file on the disk goes to a second pass, `attestStoredReads`:

1. `ReadAccess.findEach` finds each file. A file that the host does not have was never read, or it is gone: the edge is dropped, as before. The port comes first, because a capture layer reports an attempted open. An item alone would make an edge for a file that a person deleted.
2. The item of the file, from before the start of the step, gives the hash when its size is the size that the host gave.
3. Else the bytes give the hash, through the port. In the own tree this is each other file, for example an old import. In another analysis an item from before the start of the step must stand for the file, the item of its dataset or its own: nothing else says that the file did not change during the step.

The item of a dataset holds a digest over all members. The read of a member cannot use it as its hash: no step wrote an entity with that hash, thus the edge would end nowhere. Measured with the entity key of the kernel: the digest matches the hash of no member.

Alternatives:

- **Bytes for each file, and no item.** One way less, but a 20 GB matrix crosses the network for a hash that the item holds.
- **Keep the hash of each member in the item.** A store has up to many thousand chunks, and each one would be in a row again.

A chunk is small, and a step reads many. `firstBytes` reads the files up to 8 MiB in batches of the port. A larger file goes through `open`, 8 MiB at a time. The hash of a path at a version stays in the cache of the process, because the port promises that one version has one content.

A hash that finds its file gone after the stat sends the read to the same pass: the folder leaves in one rename, at any time.

A failure of the host drops the edge with a warning, the same as for a project file. A failed query throws, the same as for a project file.

### The time of an item

`changed_at` of an item of a step or of a session keeps the time of its first write. A second registration can bring another hash. Then the old time would say that the new content is older than it is. The upsert sets the time when the hash changes, and the upsert of a synthesis, which has no hash, sets it each time.

### The synthesis

One function reads the text of the records of a list of runs with `firstBytes`, under the cap of 1 MiB. The pin of a report gives all runs in one call, and `readRunSynthesis` gives one.

The pin needs a session, because the host reads for a session. `ensureSessionState` and the gateway `load` take it from their callers. The runtime and the pin always take a read access: each composition has one, and a pin with no citation evidence helps nobody.

A read that fails fails the pin with the kind `synthesis-read-failed`. The pin runs one time for each session. An empty citation list from a short outage would stay forever. The next tool call pins again. A session of another analysis than the thread fails before the pin.

`run-ended` has one producer, the run workflow. It just read and checked the record, and the memory read the same file again when that failed. The draft now holds the synthesis, and a record that does not read, after the retries of its step, is a warning of the workflow and no fold. The steps are complete then, thus it does not fail the run.

## Risks / Trade-offs

- [A step that read a store of many thousand chunks reads them again for the hashes] → Batches, and the cache. The disk path reads the same bytes today.
- [A file of another analysis with no item loses its edge when the disk does not hold it] → Each output has an item. The log names the read.
- [`ensureSessionState` changes its arguments] → The hosts in this repository and the managed host call it only through the harness. The compiler finds each other caller.
