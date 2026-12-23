# Design

## Decisions

**The path of the folder is the identity.** A file is a drive, a path, and a version. A dataset is a folder that the harness knows, thus it needs no second identity, no manifest, and no table.

**The harness decides, and a host asks.** The proof is in the metadata, and a name such as `cells.zarr` proves nothing. Thus a client holds no list of names. The host asks for the paths that it shows, and it shows a folder until the answer comes.

**One detection for a drive and for a step.** `findDatasets` takes a listing and a read of first bytes. For a step, the listing is the manifest that the stage has, and the read opens a file below the step directory with the confined open. Only the files below `work/output/` are candidates, with that folder as the root. Thus `output` itself is no dataset, the same as the root of a drive.

**Each stage after a step takes the entries of the step.** The request for the notes, the summary, the registration, and the write of the notes list a dataset as one entry, as the scan of a profile does. Thus the note of a dataset is a note on its item, and no group stands for a store. The notes and the summary come before the reconcile, and they detect the datasets of the manifest from before it. The registration detects those of the reconciled one, and it gives its entries to the stages after it. Thus the outputs of the step and its notes name the items that exist. A registration that runs again deletes each item of the step that it did not give. A file that the reconcile drops changes only the count. The cost is one read of metadata for each candidate.

**The file tree of a step holds each file.** The tree is the step directory, thus it has the members of a dataset, as the live tree has them. The outputs of the step hold one entry for a dataset.

**The hash of a dataset of a step** is a digest over the path and the hash of each member. It changes when a member changes, and nothing compares it with a hash of bytes.

**The external ids stay with the registry.** The registry gives one id for each file, and a member has no item to hold it. The count of the registered files does not change.

**`otherFiles` is a yes or a no.** A 10x folder and a DICOM folder can hold other files of a person. They keep their own items, thus a search finds them. The value lets a client say that more is in the folder. A count costs a read that grows with the folder. In a Zarr store, each file is a member.

**A file with its index is no answer of the read.** A person sees the two files as two rows. The item with the shape `indexed` serves the search of an agent only.

**The origin of a member is inferred from the folder.** The directory of a step takes no write after its step: a chat cannot write below `runs/`, and a new run has its own directory. Thus each file in the folder of a dataset of a step came from that step.

**The upload of the managed host does not read the items.** Its uploader takes the files of the step directory from its own mount, and it keeps the state of each upload itself. An upload that selects the files by `queryUnsyncedStepArtifacts` loses the members of a dataset. Thus this change and the new uploader land in one release, and a test of that host stores a step with a dataset.

**An `@` reference to a dataset is its path.** The context of a turn is assembled with no read of the database, thus it does not say the kind. The agent reads it with `workspace_search`, which gives the kind and the count.

## Risks

- A note on a dataset whose metadata did not read goes to its folder as a group of files. The next profile of the drive finds the dataset.
- A step that ends while a store is not complete gives an item with fewer files. Zarr permits a missing chunk, thus the harness cannot see it.
