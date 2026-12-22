## Context

A sandbox mounts the staged files of each index root at `/project/{indexRootId}`, and each read tool reads that path. A file that the host stages there is visible to each analysis of the project. Thus a download needs no mount and no listing tool of its own. It needs a place to write, and a host that stages the result.

The design keeps what the three old paths do well: the check of each address and each redirect, the list of known hosts and the ask for the others, the limits of a clone, the extraction rules, the folder listing after a 404, and the choice of the files of a GEO Series. `download_ref` says that it resumes a transfer, but it deletes the partial file on each failure. The new tool resumes.

## Goals / Non-Goals

**Goals:** one tool and one port, on each host; the source of a file in the lineage of each step that reads it; no model and no sandbox for the facts of a file.

**Non-Goals:** no migration of files or settings of the reference store; no change of the hash checks of a step or of the recorder of a host; no pins for the curated datasets, because their catalog never held a digest.

## Decisions

1. **The host gives a folder, and the harness writes into it.** `folderOf(session)` gives a host path and optional byte limits. `filesComplete(session, folder, files)` gives the same folder back with each file, its size, and its hash, because the setting can change during a download. It and returns its place in an index root, or the reason that no agent can read it. A CLI gives a folder of the person. A cloud host gives a scratch folder and uploads. The alternative, a `write(stream)` port, makes each host repeat the resume, the extraction, and the check of an existing file.
2. **Partial files sit in a hidden folder of the download folder.** `.download-{uuid}` is on the same file system, thus each move into place is a hard link and the removal of the first name. A rename would replace a file that came after the check. On a disk with no hard links, an empty exclusive file takes the target, and a rename replaces that file. A stager skips a dot name. The start of a call removes such a folder when it is older than one day and no call of the process writes it.
3. **A download never replaces a file.** A target that exists with equal bytes is complete. A target with other bytes fails the source and names the file. The folder belongs to a person, and an overwrite loses work.
4. **An entry whose path has a segment that starts with a dot is not written.** An archive that holds `.git/config` or `.vscode/tasks.json` can run code when the person opens the folder. The result gives the count of these entries. A dot folder that the caller names (`.claude/skills`) loses its leading dots in the local path, thus the agent can still read it.
5. **The layout is flat and readable:** `{host}/{path}` for a URL, `{accession}/` for a GEO Series, `github.com/{owner}/{repo}@{commit}/` for a repository, and `{name}/` for a curated dataset.
6. **The hash comes from the transfer.** The transfer, the tar reader, and the extractor each hash while they write. The host gets the hash, thus it does not read the file again.
7. **The ledger has one row for each file, with the key of its request.** The row goes with the record of the staged file by a foreign key. A request is reused when each file of its key is staged with the hash of the row. The alternative, a file beside the data, is not readable from the lineage of a step in SQL, and a person can edit it.
8. **The approval resolves the source one time.** The ask of a repository shows a commit. The call downloads that commit, also when the branch moved. The plan stays in memory by the id of the call. A call with no plan did not raise the ask, thus it transfers nothing for a source that needs one. A recovery runs the approval hook again, thus it has its plan. The commit of a repository is a step of the workflow, thus the saved answer meets the commit that the person saw.
9. **GEO over 32 GB asks the person** with the size, in place of a flag. Less asks nothing, because the host is on the list.
10. **The free facts are a profile record.** The scan, the set detection, and the header readouts exist and run in the host. The record holds each group with `described: false`, thus each reader works with no change of its input. A model run removes these groups from the recipe before the absorb, thus the absorb gives them as the delta, and the model describes only them. A second record of facts would need a merge in each reader.
11. **The host decides when the model starts.** The harness gives the two calls. The host calls `refreshIndexRootFacts` after each stage, and `triggerIndexRootProfile` after a message of a person.

## Risks / Trade-offs

- [A GEO Series that changes upstream is not downloaded again] → The files are normal files. When one is deleted, the next request downloads the Series.
- [A resume of a file that changed] → The request carries `If-Range` with the ETag or the modification time. With neither, the transfer starts again.
- [A large scan after each download] → The scan stops at 100,000 files and says so. It never blocks a turn.
- [A person loses the shared store of the machine] → A person can point the download folder of more projects to one folder.

## Migration Plan

Each host removes the settings of the reference store and binds the port in the same release. A host with no port still starts, and its agents have no download tool.
