# Design

## Context

`ReadAccess` decides each host read, and today it also opens the file. Its callers get a `FileHandle` and `Stats`. Thus "may this session read it" and "where are the bytes" are one component.

The managed host has a service that lists an index root in pages (path, version, size, time) and signs a URL for each of 1 to 100 files at a version. The storage serves ranges.

## Goals / Non-Goals

**Goals:** no tool, task, or report opens a project file by a disk path. The same behavior on a disk and on a storage. The cost of a profile depends on the count of the sets, not of the files.

**Non-Goals:** the mounts of a sandbox, the write path, the item record, the pin of a report by version, and the hashes of the reconcile.

## Decisions

### One port with two calls

`list` and `read`, in `workspace/host-files.ts`. `read` takes a batch, because the service signs in batches, and one range is a batch of one. First lines, last lines, first bytes, and a footer are ranges that the harness computes from the listed size.

*Alternative:* a call for the state of one file. Rejected by the user: a listing holds it, and the service needs no new route.

### The port covers three roots

A step folder of the own analysis is on the shared disk until it is stored, and then in the storage. With a port for the project files only, each tool must know which way to use. The host answers for all three, and the path stays the same.

### The host merges a folder above the step folders

One step of a run can be on the disk and another in the storage. The host lists the disk first, then the storage without what the disk gave. The cursor holds the phase, the cursor of that phase, the last path of the disk, and the names of the folders that the disk gave.

A step folder can leave the disk before the disk gave all of it. Thus the host looks after each page of the disk if the step folders that hold the files of the page, and the step folder of the last path before it, are still there. For a folder that is gone, the page gives no entry, and the cursor notes the last path that a page before gave. The storage then gives the entries of that folder after that path. The comparison is segment by segment, the order of a walk of a disk: the order of the keys of a storage differs, because `/` sorts after `-` and `.`. A listing of a step folder itself obeys the same rule, and it asks no storage while the folder stays on the disk. The bounds: a page needs one look for each step folder that holds a file of the page, with a fixed count of looks at one time. A listing that gives only folders needs none, because a folder is one entry in the two places. The cursor grows by one name for each step folder of the disk. A recursive listing can thus give a cursor of many kilobytes. The harness keeps that cursor in the process and never sends it to an agent, and a host must not put it into a URL. A host that needs a small cursor keeps this state on its side and gives its id. This needs one property of the host: a step folder leaves the disk in one move (a rename), and its files stay the same.

A file of the run folder itself, for example `runs/{run}/synthesis.json`, is in no step folder. Thus it is on the disk. The entries have no promised order, because a merge by name needs a cursor that starts at a name, and a storage gives an opaque one. `ReadAccess` sorts what it gives.

### A change is a value, and the harness tries one time more

`changed` starts one new listing and one new read. A working copy and its stored copy have different versions, thus this rule also covers the move of a step folder between two calls. A second `changed` reaches the caller as `changed`. A read of many ranges (a hash, a table) starts again from its first range, thus its bytes are of one version.

### `ReadAccess` gives a file that it decided

`find` and `list` give a `ReadableFile`: the target with its version and size. Only `ReadAccess` can make one (a private symbol). `read` takes only that type, thus no range is read without a decision.

### A refusal is a value

The host checks each request again: the disk by the confinement rule, the service by the mount of the project. `refused` keeps the difference between "not there" and "not yours" that the tools give today.

### The disk realization

`createDiskFiles({ directoryOf })` maps a root to a host directory and reads with `openBelow` and `listBelow`. The version is the size, the change time, and the status time in nanoseconds. It takes the facts from the open descriptor before and after the read, and gives `changed` when they differ. A page of a folder is a slice of its sorted names, and the cursor is the last name.

### The scan

One recursive listing gives names and sizes. The sets come from the names and the extensions. Then one batch reads the first bytes of one member for each format and wrapper that the names of a set show, and of the files of no set, up to the bound of the leftovers. A set can hold plain and compressed files, thus one read for a whole set would give a wrong wrapper. The other members take the format and the wrapper of the file that was read.

The sets are detected again after the read, because the profile detects them from the final formats. One pass over 100,000 paths takes 0.33 s.

*Trade-off:* a member whose content is not what its name says keeps the format of its set. The first real read finds it.

### The working directory of a read is a canonical path

A relative path joins the canonical working directory, and the result goes through the same decision as each absolute path. Thus a read and a command of one agent name a file in the same way, and no tool holds a second form of the working directory for the host.

### The report resolver

The identity of an artifact is its version. The hash still comes from the whole file, through ranges, one time for each version in the cache that exists. The pin by version comes with the item record.

### The mounts of a sandbox stay on the host folder

`sandbox/read-mounts.ts` mounts the `files` folder of an index root, and it needs the host path of the view until then. A mount service needs the id of the index root and the session, and no host path. At that time `ProjectIndexRoot.root` holds only the tree of a profile.

## Risks / Trade-offs

- [A listing for each single read costs a request] → one listing for each folder and call. The measurement gives the numbers for a folder of 5,000 files.
- [A hash of a stored artifact downloads the file] → the cache by version. The item record removes it.
- [A later run that reads an output of an earlier run has no hash after the upload] → recorded for the provenance work. The recorder stays as it is.
- [An embedder gives a wrong count of bytes, for example from a storage that decompresses] → the harness compares the count, and a mismatch is a failure.

## Migration Plan

One release with the managed host. No stored state changes.
