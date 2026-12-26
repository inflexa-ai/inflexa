# Design

## Decisions

1. **The key is the owner and the path.** The harness runs with no service that has IDs of files, and an agent and a sandbox know only paths.
2. **A region has the drive as its owner when the host names one.** The same drive can have more than one index root, and an index root ends with its last mount. A drive survives both. The view of the project names the drive and the base folder of each index root, thus the harness makes the key and asks no function of the host.
3. **A stored output has one key for its regions: its place in the drive.** From an analysis to its place is always possible with the view. The other direction is not, because a view lists a part of the analyses.
4. **Regions have no foreign key to an index root.** The removal of an index root deletes records and notes, which come again. A region does not come again.
5. **The corners are a member of the place.** A volume has triples and the other kinds have pairs. One union holds the kind and its corners together, thus no reader needs a cast.
6. **`canMakeRegion` has no default.** An agent works with the credential of its thread, and only the host can say what the person of that credential can do.
7. **The part `data-file-region` is transient.** The region is in the store, and the part only tells an open view to read it again.

## Risks

- A move of a file outside of the harness leaves its regions at the old path.
