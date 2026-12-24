# Design

## Decisions

**One pass, no loop.** The prune reads the analyses, takes the locks of their projects, and reads the folders and the analyses again. An analysis can move to a project that no lock covers. Its anchor then stays for the next prune. A loop that takes new locks until they cover each analysis has no end when analyses move again and again.

**The look under the locks has one limit of 2 seconds for all folders.** Each locked project waits for it. It runs no search for a moved folder. A folder that does not answer keeps its anchor.

**Only `ENOENT` and `ENOTDIR` mean that a folder is gone.** The first look obeys the same rule and has the same limit for each folder. A look at a hung mount cannot be canceled, thus a second look at the same path joins it.

**The delete goes by the id of the analysis.** The folder can come back during the purge and get a new analysis, whose project no lock holds. A repair takes no lock, thus it can give the anchor a new folder in the same time. The delete is one transaction, and it keeps an anchor with another analysis or with a new path.

**An unclear recorded folder keeps its anchor, and an unclear search place is a warning.** The recorded folder is the best knowledge of the place of the data, thus a failure there keeps the records of that anchor only. A place of the search is a guess: one drive in a drawer must not stop each prune. Thus the line has a warning, and the person decides.

**The server keeps an anchor with a warning that the request does not accept.** A warning can come between the list and the confirmation, and a client can send a prune with no list. `accepted` holds the warnings that the person saw, not only the anchors. Thus the rule holds for each client, and the command has no second path for a run with no terminal.

**The search of a prune reads each place again.** A prune does not use the remembered misses, because a folder can come back after a miss.

## Risks / Trade-offs

- [An anchor stays although its folder is gone, because the look failed or an analysis moved] → the next prune takes it.
- [A folder that a person deleted from an empty parent has a warning] → the person accepts it. The system gives the same answer for a drive that is not connected.
- [One place that the server cannot read gives a warning to each dead anchor, thus a run with no terminal deletes none] → the command names the place.
