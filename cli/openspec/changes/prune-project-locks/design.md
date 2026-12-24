# Design

## Decisions

**One pass, no loop.** The prune reads the analyses, takes the locks of their projects, and reads the folders and the analyses again. An analysis can move to a project that no lock covers. Its anchor then stays for the next prune. A loop that takes new locks until they cover each analysis has no end when analyses move again and again.

**The look under the locks has one limit of 2 seconds for all folders.** Each locked project waits for it. It runs no search for a moved folder. A folder that does not answer keeps its anchor.

**Only `ENOENT` and `ENOTDIR` mean that a folder is gone.** The first look obeys the same rule and has the same limit for each folder. A look at a hung mount cannot be canceled, thus a second look at the same path joins it.

**The delete goes by the id of the analysis.** The folder can come back during the purge and get a new analysis, whose project no lock holds. A repair takes no lock, thus it can give the anchor a new folder in the same time. The delete is one transaction, and it keeps an anchor with another analysis or with a new path.

**A search with no clear answer keeps the anchor.** The search gives no path for three causes: nothing found, a folder that did not answer, and more than one folder with the marker. Only the first one is `absent`. A prune does not use the remembered misses of the search, because a folder can come back after a miss.

## Risks / Trade-offs

- [An anchor stays although its folder is gone, because the look failed or an analysis moved] → the next prune takes it.
- [A drive that is not connected reads as gone, because the system says that nothing is there] → as before: the command shows the list and asks first.
