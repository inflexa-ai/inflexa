# Proposal

## Why

Each host tool of the harness (list, read, grep, the profile, a report) opens a file by a path on a disk. A managed host must thus copy each project drive to a disk before an agent can look at it, also a drive of 100,000 files of which an agent reads ten. The one way around the disk, `PresignedFallback`, gets whole files, up to 8 MiB, of the own analysis only.

## What Changes

- **One port of the host, `HostFiles`:** list a folder in pages, and read ranges of files at a version. The host decides where the bytes are. It serves the own tree, the other analyses, and the index roots.
- **`ReadAccess` decides first, then it calls the port.** It gives no open handle and no host path.
- **A read names a version.** A file that changed since its listing gives a typed answer, never the bytes of two versions.
- **The harness ships the realization for a disk,** `createWorkspaceDiskFiles`, with the confinement rules that exist. The CLI uses it.
- **The scan reads the first bytes of one file of each set,** and not of each file.
- **`grep` and `list_files` have limits,** and their answer says how to continue.
- **BREAKING for an embedder:** `PresignedFallback` goes. `createWorkspaceFilesystem` and `createReadAccess` take `files: HostFiles` in place of `resolveWorkspaceRoot`. `ReadAccess.open`, `openEach`, `ReadTarget.hostRoot`, and `ReadTarget.absolute` go.

## Capabilities

### New Capabilities

- `host-files`: the port, its versions and pages, the merge of the disk and the storage, and the realization for a disk.

### Modified Capabilities

- `harness-workspace-tools`: the read tools read through the port, the presigned fallback goes, and `grep` and `list_files` have limits.
- `input-scan-manifest`: one listing gives the names and the sizes, and the first bytes come from one file of each set.
- `project-read-view`: an index root with no file is an empty folder, and `ReadAccess` holds no confinement rule of its own.

## Impact

- Harness: `workspace/`, `input-scan/`, `tasks/data-profile.ts`, `tasks/profile-columns.ts`, `report-model/production-resolver.ts`, `runtime/assemble.ts`, `tools/workspace/`, `tools/report-session/`, `tools/knowledge/run-template.ts`.
- CLI: the composition root and `modules/harness/artifact_open.ts`.
- The managed host implements `HostFiles`, and it deletes its presigned fallback, in the same release.
- No change: the mounts of a sandbox, the write tools, the reads of the step that runs, and the provenance recorder.
