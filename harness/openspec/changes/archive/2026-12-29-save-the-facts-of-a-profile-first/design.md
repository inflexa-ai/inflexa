## Context

`runProfileBody` and `refreshIndexRootFacts` each list, group, and read headers. Only the refresh saves this result, and only the CLI calls it. A search reads the columns and the group of a listed file from its row, and only the end of a profile writes them.

## Decisions

1. **One function makes the facts.** `factsProfile` gives the result of a scan with no model, and one save writes the result and the search rows. The refresh and the profile call it. The profile keeps its recorded steps around the header reads, because a decode of Parquet can stop the process.
2. **The profile saves the facts under its own workflow.** The row is `running` then, thus the write needs the workflow that holds it. A refresh still changes nothing while a profile runs.
3. **A group with no words has a row too.** The group note of a file with no description has `note: null` and no embedding. It never replaces a group note with words, and a save of the facts deletes no note.
4. **The lost groups come from the store of the words.** The facts replace the stored result, thus a described group that matches no file is no longer in it. Its note is still in `cortex_group_notes`, and the next attempt reads it from there. The other way was a new member in the stored result, which each reader would see.
   The overview has no such second store. Thus the facts keep each variation and place that an agent wrote, also when its file is not in the listing. The next completed profile drops it.
5. **An attempt counts words that wait one time.** An attempt claims each left file that waits. Only a file that no attempt claimed starts another one. An attempt that failed and does not count gives its claims back.
6. **A new name for the queue.** DBOS never starts a workflow with no partition key from a partitioned queue (`getQueuePartitions` skips it). A profile that waits at the update has no key. Thus the partitioned queue has a name of its own, and the old queue drains with its old limit. The other way was a migration of the rows of DBOS.
7. **The partition is the organization of the run session**, also for the next attempt.

8. **The header decides the rights of a group with no words.** The other way was to move the file into its new group. Then the old words have no file, and no rule shuts them.
9. **The save of a refresh takes a generation of the notes.** Its pages commit alone, thus two refreshes could mix their groups. The save that began last wins. The other way was one transaction over all pages, which holds the locks of a large drive.

## Risks

- A failure that a person repairs, for example a refused credential, still starts the next attempt with no change. No model call finished in it, thus it cost nothing. A person who gave a new key must not wait for a change of a file.
- A failed embedding of a completed profile is repaired at the next attempt. It calls no model.
- Until the old queue is empty, both limits add up.
