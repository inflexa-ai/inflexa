# Design

## Context

`isMemberOf` decides the membership of a path by its name alone, for the origin of a file and for the version of a read. A listing reads at most four files of a folder. Thus no read can prove each member.

## Decisions

- **The bytes decide, and the name only keeps `DICOMDIR` and `README` out.** Another file with no extension beside the slices, for example `LICENSE`, makes the folder stay files when a probe reads it. The first and the last name are always read. When no probe reads it, it is a wrong member, the same as an unread `.dcm` file today.
- **Two `.dcm` files win.** Such a folder keeps the dataset of today, thus a file with another name beside them cannot break its proof. That file keeps its own item, which comes before the item of the folder in each read by a path.
- **The refresh uses the function of the listing** (`slicesOf`) when the slices of a stored series do not read. A folder is never a slice, thus a store below a series keeps its item.
- **The other names come last.** A cache or a repository holds thousands of folders with such names. The limit of the probes of one listing then leaves these folders unread, and not a series of `.dcm` files or a Zarr store.
