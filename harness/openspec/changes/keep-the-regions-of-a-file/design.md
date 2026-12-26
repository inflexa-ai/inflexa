# Design

## Decisions

1. **A path says where a file is, and a key says which file it is.** Agents, sandboxes, and links go on with paths, because the harness also runs with no service that has IDs. The key is one more fact of the host, as the version is.
2. **A region hangs on the key.** A rename then costs nothing, and a new file at an old path cannot get the regions of the older one. No message about a move can get lost, because there is none.
3. **The column `cortex_items.file_id` holds the key.** It has the same fact for an output already. A second column would need a rule for the two.
4. **The key is asked at the open and at the drawing.** The records follow at the next look, and a region is right before it. A read takes the previous key too, for the same reason.
5. **The look repairs, and nothing has to arrive one time and in order.** It compares the whole listing with the records. A look that stops changes nothing, and the next one finds the same moves.
6. **Two files can change places,** thus a look moves all files at one time. A move of one file after the other would write over a record that did not move yet.
7. **An absent key says nothing.** A file on the drive of a customer has none until its first region. A listing with an older host must not remove what is known.
8. **The record of an output stays when the file leaves its analysis.** It is the history of the step, and the same holds for a deleted output today.
9. **The corners are a member of the place.** A volume has triples and the other kinds have pairs. One union holds the kind and its corners together, thus no reader needs a cast.
10. **`canMakeRegion` has no default.** An agent works with the credential of its thread, and only the host can say what the person of that credential can do.
11. **The part `data-file-region` is transient.** The region is in the store, and the part only tells an open view to read it again.
12. **A region of an agent has no version tag.** The app compares its own tag of a file. On a disk, the version that a tool reads has another form, and the app would call each new region old.

## Risks

- A file that goes to another index root with the same key keeps its regions. Its note and the link of a finding do not follow. The next profile writes the note again.
- A look reads the states of all workbenches when it found a moved file.
