# Design

## Decisions

**`by` is required.** It names how the search finds a file. `words` makes no model call. A search that calls a model is another value, thus no client gets a model call that it did not ask for.

**The server makes the path of a hit.** The entry of a hit of the Local files names the staged copy, and only SQLite knows the file of the person that it came from. The mapping is the one of `artifact-open`. It reads the items of one page in one statement. The path of an output is the workspace folder of its analysis and the entry.

**The search does not look at the disk for a hit.** A stat for each hit can hang on a mount. A file that is gone gives 404 at the read. For the same reason, the path of an output comes from the last known place of the analysis folder, and the search reads no marker. After a move of the folder, the path is old until another request of the analysis finds the new place.
