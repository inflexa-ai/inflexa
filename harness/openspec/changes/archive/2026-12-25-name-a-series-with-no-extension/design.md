# Design

## Context

A series holds the files with the names of a slice, but in a folder with two `.dcm` files only these. A listing sees the folder. The version of a read, the origin of a file, and a listing that stopped see one path and the stored item. The path alone does not say if the folder has two `.dcm` files.

## Decisions

- **The item keeps the fact.** `cortex_items.any_slice_name` is true for a series whose slices are not only `.dcm` files. `isMemberOf` takes the shape of the item and not only its kind, thus no caller decides by the name alone. A list of the members per item is not necessary, and it has no bound.
- **The names of the members give the fact, at each write of the item.** The version of a dataset is a digest over these names. Thus two items with one version have one value, and the write that compares only versions misses no change.
- **`false` is the default.** Each stored series has only `.dcm` slices. Thus the migration reads and writes no row.
- **The state module drops the item of a folder for a file that is no member.** Its callers get no item, thus they need no rule of their own.
- **A listing that stops can miss the second `.dcm` file.** Thus it cannot turn a stored series of `.dcm` slices into one with other names. Two `.dcm` files in a part of the listing are also in the whole, thus the other direction is a proof, and the item of the old names goes.
- **The bytes decide, and the name only keeps `DICOMDIR` and `README` out.** Another file with no extension beside the slices, for example `LICENSE`, makes the folder stay files when a probe reads it. The first and the last name are always read. When no probe reads it, it is a wrong member, the same as an unread `.dcm` file today.
- **A name is no proof for a listing that stopped.** With no proof, each file with no extension counts as a slice. Thus such a listing keeps the item of a series with other names as it is. A whole listing whose slices do not read keeps the rule of the item, until a listing reads them.
- **Two `.dcm` files win.** Such a folder keeps the dataset of today, thus a file with another name beside them cannot break its proof.
- **Only a store holds another dataset.** The name of a folder can be the name of a slice, thus a dataset below a series keeps its item.
- **The other names come last.** A cache or a repository holds thousands of folders with such names. The limit of the probes of one listing then leaves these folders unread, and not a series of `.dcm` files or a Zarr store.
