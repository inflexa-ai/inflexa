# Design

## Context

`confinedWrite` is the one write path of `write_file`, `edit_file`, `run_template`, and the script tools. Node gives no `openat` and no `renameat`. `workspace/confined-open.ts` already proves an open descriptor for each read (`openBelow`), with one rule for each platform.

## Decisions

1. **The landing reuses `openBelow` for the target directory.** The proof is the same as for a read, thus there is one rule for the two. On Linux, each later call goes through `/proc/self/fd/{fd}`, which names the open directory and not its path. `listBelow` does this already. The two share `pathThrough`.
2. **macOS has no path through a descriptor of a directory.** There, the open of the temporary file refuses a symbolic link at each place of its path (`O_NOFOLLOW_ANY`). A swap before that open refuses the write. Each other call takes the path again: the look at the target, the removal of an entry at the temporary name, the rename, and the cleanup. After a swap, the look can read the mode of another file, and it writes nothing. The other three name only the temporary file, and the other directory has no file of that name. Its name is a hash of the call. Thus no byte of the write lands there. Only a script that can already write into the other directory can put such a file there. A call of `renameatx_np` through `bun:ffi` closes that rest, and it is not worth its code for a platform of development.
3. **The real prefix is the relative path of the working directory below the real root.** Before, it was the real path of the working directory, thus a link in its place moved the prefix too. The root itself can be behind a link.
4. **A loop is an absent path.** A link that leads to itself has no target. For a read-only directory, the lexical path counts. For an ancestor of the target, the write is refused.

5. **The temporary file is always a new file** (`O_EXCL`). A script can put a hard link at its name, and an open with a truncate then changes the linked file. An entry that is there goes first, also the file of a dead process.
6. **A swap is a refusal, not a failure.** One rule covers each file call in the open directory: an absent path or a symbolic link on the way gives `symlink_denied`.
7. **The file calls are an argument of the landing.** A test wraps them, and it swaps the directory right before and right after each one. A test with a clock did not reach the late calls on macOS.

## Risks / Trade-offs

- [The mkdir of a missing parent still takes a path] → a swap there can leave an empty directory in another place, and no byte. A mkdir for each segment through a descriptor works only on Linux, and it costs an open for each segment.
- [win32 and other platforms] → the check of the real path stays, with the proof of the handle on win32. The window between the proof and the rename stays there.
