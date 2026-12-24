# Design

## Context

A listing goes three ways into a delete: the difference of the items (`writeListedItems`), the empty completion of a refresh and of a profile, and the replace of the notes and of the stored profile. Only the first one looked at `truncated`. The other two take the files of the scan as each file of the index root.

## Goals / Non-Goals

**Goals:** no note, item, group, or variation goes because of a file that a listing did not reach.

**Non-Goals:** a higher ceiling, and a listing in parts that covers a drive past the ceiling.

## Decisions

**A refused page is a failure, and the ceiling is not.** `listInputs` set `truncated` for the two. The spec says that a refused listing changes no item, thus a refusal of any page now sets `refused`, and the sync fails. The ceiling is permanent for a large drive, thus a failure there would stop each profile of that drive.

**A file after the cut comes from its item.** An earlier listing named it, thus `cortex_items` holds its path, its size, and its shape. `withStoredItems` puts these files into `TreeListing.unlisted`, and the scan covers them with the listed files. Thus the sets, the replay, the groups, the headers, the files that an agent left out, and the variations need no rule of their own, and the notes are replaced as after each other listing. The alternative was a split of the stored profile at the cut, with a merge after it. Each part of a profile then needs its own rule: a group that the cut splits, two groups with one slug, and the columns of a header.

**A stored dataset proves its folder.** When the metadata of a dataset does not read, or when the cut comes before it, the item still says that the folder is a dataset. The listed files below it are its members. When a cut listing names fewer members than the item holds, the item stays as it is, because the listing says less. The metadata of a Zarr store sorts after its subfolders, and a subfolder can have metadata of its own. Thus a dataset that the listing proves below a stored one gives its members to the stored one. When the metadata of a folder does not read, the detection does not look at the folders below it, thus a stored dataset there stays too.

**A data file with its index is a dataset of two files.** A cut can come between the two, and an index can sort before its data file. Thus the item stays when the listing does not name the two, and the scan reads it as one file after the cut. The detection of a whole listing finds the data file of each index, over the listed files and the stored items. A new file that the listing did not reach is not known, and the next listing that names it corrects the item. Thus `s1.bai` stays with a listed `s1`, and not with a stored `s1.bam`.

**A file after the cut gets the format of its name.** A read of its first bytes starts with a lookup of its path, and that lookup pages through the whole folder, past the ceiling that stopped the listing. When a set has a listed file, the first bytes of that file give the format of the set. A read of a named column finds the compression in its own bytes, because the name can hide it.

**A bound.** The items after the cut are at most `MAX_SCANNED_FILES`, the same as the listing. Past it, the sync fails with `too_large`, and nothing changes. Only a drive past the ceiling whose files come and go for a long time gets there, because no cut listing deletes an item.

**One rule for each delete.** `provesGone` says if a listing proves that a file is gone: the listing is complete, and it names a file. The delete of an item, the delete of the older notes at the end of a profile, the delete of the notes at an empty completion, and the delete of a download row each ask it. The scan of the stored items keeps the profile right after a cut. This rule keeps the notes also when the scan does not: for example, a replay that does not fit makes the agent run again.

**An empty root is no proof.** A drive that is not mounted shows an absent folder or an empty one. An absent root and a folder that goes during the walk refuse the listing. An empty listing of a drive that has items fails with `emptied`. An embedder that knows that a person removed the files calls `removeIndexRootProfiles`.

## Risks / Trade-offs

- A listing of a disk is not one moment. A folder that goes, or that another folder replaces, during the listing can be absent from a complete listing, and its items and notes go. The walk finds only an entry that a page starts at and that is not there. → Accepted: it is a real change on the disk of the person, and the next listing gives the new state. When the folder comes back, its files are new, and the next profile writes their notes again.
- A drive that a person emptied keeps its items and its notes, and its profile fails with the reason. → The removal of the drive deletes them.
- After a cut, an agent that runs again leaves the older notes next to the new ones. → The next complete listing deletes them.
- An `IndexRootFactsRefusal` has a second new kind, `emptied`. → An embedder with a switch over the kinds adds a case.

- A drive past the ceiling keeps the item and the note of a deleted file. → No listing proves that the file is gone. The warning in the log names the drive and the count of these files.
- The item of a data file with its index does not name the index. → After a cut, the facts of its group say that the index is not there. The note stays.
- An `IndexRootFactsRefusal` has a new kind, `too_large`. → An embedder with a switch over the kinds adds a case.
