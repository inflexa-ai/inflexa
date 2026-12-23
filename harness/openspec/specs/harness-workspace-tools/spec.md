# harness-workspace-tools Specification

## Purpose

Define the harness Workspace surfaces — the sandbox-independent **read surface**
(`read_file`, `grep`, semantic `search`) and the **mutate surface**
(`write_file`, `edit_file`, `execute_command`). In the mutate surface, only
`execute_command` is sandbox-gated. The two file tools write with the host
filesystem after the `resolveForWrite` confinement. Both surfaces resolve paths
through one canonical resolver so a file written by a sandbox step is read back
by `read_file` / `grep` at the identical path.

The resolver implements a **frame-aware path model**: earlier the layer exposed
three disagreeing relative bases (read against the analysis root, write
confinement against the step directory, exec with no default `cwd`), so
`write_file("output/x.csv")` could never succeed and scripts silently wrote into
a discarded `/workspace`. The model collapses this to one rule, parameterised by
the agent's writable **working directory** (a step → `runs/{runId}/{stepId}/work`; the
data profiler → its profile directory; the conversation agent → the analysis
root):

- **Relative paths are frame-local** — they resolve against the working
  directory. The same string names the same byte in `read_file`, `write_file`,
  `edit_file`, `execute_command`, and the scripts the agent runs.
- **Absolute `/{resourceId}/...` paths are canonical and frame-independent** —
  they ignore the working directory and resolve against the analysis root in
  every frame. Absolute is the interchange format: any path crossing an agent or
  frame boundary (sub-agent argument, working-memory entry, plan reference) is
  absolute.
- **Reads roam, writes are confined.** Reads resolve anywhere in the analysis
  tree (read-only outside the working directory); a write outside the working
  directory comes back `out_of_prefix`, an out-of-tree or foreign-analysis path
  `out_of_scope`. Both are data variants — never a throw.

The read surface is built on a `WorkspaceFilesystem` seam injected as a
construction-time dependency; the mutate surface is unified behind a
`WorkspaceMutator` seam that owns resolve-and-confine (`resolveForWrite`) +
host byte-write + provenance, so confinement is enforced in one place rather
than re-implemented per tool.

## Requirements

### Requirement: Workspace read seam is a construction-time dependency

The harness SHALL expose a workspace filesystem read seam —
`createWorkspaceFilesystem(deps)` returning `{ readFile, list, stat }` over the
analysis workspace tree — injected at the composition root as a construction-time
dependency (see the harness-durable-runtime spec). Its deps SHALL carry the port
`HostFiles` (see the host-files spec) and the port of the read view, and no host path.
It SHALL NOT be retrieved from an ambient context magic
key. A tool that depends on the seam SHALL receive it through a factory closure
(e.g. `createReadFileTool(fs, workingDir?)`) so the dependency is visible in the
factory signature and replaceable with a fake in tests.

Each read SHALL go through `ReadAccess` and then through `HostFiles`. The seam SHALL NOT write provenance and SHALL NOT depend on any
sandbox. Relative paths resolve against the caller-supplied `workingDir`, a canonical
path (`/{analysisId}/...`), the same path that a command of the agent sees; when omitted
they resolve against the analysis root, which is the conversation-agent behaviour. A host
path SHALL NOT be a working directory of a read.

#### Scenario: A tool factory takes the filesystem as a parameter

- **GIVEN** the `createReadFileTool` factory
- **WHEN** the factory is called at the composition root
- **THEN** it accepts an `fs` parameter typed as the workspace filesystem seam,
  and returns a tool whose `execute` closes over that `fs`

#### Scenario: ToolContext does not carry the filesystem

- **GIVEN** the harness `ToolContext` type
- **WHEN** a workspace read tool's `execute` is typed against it
- **THEN** the filesystem is not reachable through `ToolContext` — it is captured
  by the factory closure

#### Scenario: A materialized file is read from the workspace root

- **GIVEN** an analysis whose input file is on the disk of the host, and the realization of `HostFiles` for a disk
- **WHEN** the seam's `readFile` is called with that path
- **THEN** it returns the file content read from under the analysis's resolved
  workspace root without a remote round-trip

#### Scenario: A relative path resolves below the own tree

- **GIVEN** a step whose working directory is `/A/runs/r1/de/work`
- **WHEN** the seam's `readFile` is called with `output/de.csv`
- **THEN** the port gets a read of `runs/r1/de/work/output/de.csv` of the own tree

### Requirement: Frame-aware path resolution

Relative paths SHALL resolve against the caller's working directory; absolute
`/{resourceId}/...` paths SHALL resolve against the analysis root regardless of
the working directory. The resolver (`resolveWorkspacePath` in
`workspace/paths.ts`) SHALL return an `out_of_scope` data variant for any input
that escapes the analysis's resolved workspace root — `..` traversal, absolute
paths outside the tree, and `/{otherResourceId}/...` — never a throw. The
container-absolute `/{resourceId}/...` form is unchanged by where the root
lives on the host: it maps onto the root via the shared host↔container formula.

For a read, the resolver SHALL also resolve two read-only roots of the project
read view, and the paragraph above applies to them with this change: a path
under `/{otherResourceId}/...` resolves when the view names that analysis as a
sibling. `/project/{indexRootId}/...` resolves against the staged files of that
source, and `/{siblingId}/...` resolves against the root of that sibling. Each is
canonical and frame-independent, and each is its own confinement root. A `..`
escape from either root, a source that the view does not name, and a sibling that
the view does not name SHALL give `out_of_scope`. The resolved path SHALL name
its root, thus a consumer records the canonical path of the read. A write SHALL
resolve only against the own analysis root, thus each path under a read-only
root gives `out_of_scope` for a write. A read of a path under `.sandbox/` of a
sibling root gives `out_of_scope`, the same as under the own root.

#### Scenario: A relative path is frame-local

- **GIVEN** a step whose working directory is `runs/{runId}/{stepId}/work`
- **WHEN** a tool resolves the relative path `output/x.csv`
- **THEN** it SHALL resolve to that step's `output/x.csv`, the same file a
  script's `open("output/x.csv")` and a later `read_file("output/x.csv")` name

#### Scenario: An absolute path is frame-independent

- **GIVEN** the same step working directory
- **WHEN** a tool resolves `/{resourceId}/data/inputs/x.csv`
- **THEN** it SHALL resolve against the analysis root, ignoring the working
  directory, so the same absolute path names the same byte in every frame

#### Scenario: A traversal escape is out_of_scope

- **GIVEN** an active analysis `A`
- **WHEN** any caller resolves a path that escapes `/A/` (e.g.
  `/A/../B/secret.txt` or `/etc/passwd`)
- **THEN** the resolver SHALL return `out_of_scope` before any I/O

#### Scenario: A project path resolves for a read

- **GIVEN** a view that names the source directory `src1`
- **WHEN** a read tool resolves `/project/src1/raw/a.fastq`
- **THEN** it resolves to `{root of src1}/files/raw/a.fastq`

#### Scenario: A project path is out of scope for a write

- **WHEN** `write_file` resolves `/project/src1/raw/a.fastq`
- **THEN** the resolver returns `out_of_scope` before any I/O

#### Scenario: An escape from the project root is out of scope

- **WHEN** a read tool resolves `/project/src1/../../other-project/x.csv`
- **THEN** the resolver returns `out_of_scope` before any I/O

#### Scenario: A sibling that the view names resolves for a read

- **GIVEN** analysis `A` with a view that names the sibling `B`
- **WHEN** a read tool of `A` resolves `/B/runs/r1/de/work/output/de.csv`
- **THEN** it resolves against the workspace root of `B`

### Requirement: read_file tool reads workspace files with bounded output

The harness SHALL expose a `read_file` tool over the workspace read seam. Its
input SHALL be a workspace path (relative to the working directory, or absolute
`/{resourceId}/...`). It SHALL return file content as data. A missing path SHALL
be a `not_found` data variant and an out-of-tree path an `out_of_scope` data
variant — not a throw. The result payload SHALL be bounded by a maximum byte
count (default 256 KiB); a read that exceeds the bound SHALL return a `truncated`
data variant carrying the partial content and the total size.

A file that changes at each read SHALL be a `changed` data variant.

Only unexpected failures (a failure of the port) SHALL throw,
so the harness loop's error contract can wrap them as `is_error` results.

#### Scenario: A present file is read back as data

- **GIVEN** a workspace file that exists
- **WHEN** the model invokes `read_file` with that path
- **THEN** the tool result contains the content as an `ok` data variant and is
  not `is_error`

#### Scenario: A missing file is reported as a not-found data variant

- **GIVEN** a path that does not exist
- **WHEN** the model invokes `read_file` with that path
- **THEN** the tool result is a `not_found` data variant and `execute` does not
  throw

#### Scenario: An oversize file returns a truncated variant

- **GIVEN** a workspace file whose size exceeds the `read_file` byte bound
- **WHEN** the model invokes `read_file` with that path
- **THEN** the tool result is a `truncated` data variant carrying the first N
  bytes and the total size

### Requirement: read_file supports head and tail line windows for bio files

The harness `read_file` tool SHALL accept optional `headLines` and `tailLines`
parameters. `headLines: N` returns the first N lines; `tailLines: N` returns the
last N complete lines. The byte cap remains in force — when it binds before the
line cap the result is a `truncated` data variant. The two parameters SHALL be
mutually exclusive; setting both SHALL return an `invalid_input` data variant and
perform no I/O. The implementation SHALL stop reading as soon as the requested
window is satisfied — a 100-line window from a multi-gigabyte file SHALL NOT page
the whole file into memory.

#### Scenario: headLines returns the first N lines of a multi-line file

- **GIVEN** a workspace file with 100 lines
- **WHEN** the model invokes `read_file` with `headLines: 5`
- **THEN** the tool result content contains exactly the first 5 lines, and `mode`
  is `head`

#### Scenario: tailLines returns the last N complete lines

- **GIVEN** a workspace file with 100 lines
- **WHEN** the model invokes `read_file` with `tailLines: 3`
- **THEN** the tool result content contains exactly the last 3 lines, and `mode`
  is `tail`

#### Scenario: headLines is RAM-bounded for huge files

- **GIVEN** a 10,000-line workspace file far larger than the byte cap
- **WHEN** the model invokes `read_file` with `headLines: 5`
- **THEN** the tool returns the first 5 lines and the underlying read stops
  streaming after those lines

#### Scenario: headLines and tailLines together is invalid_input

- **WHEN** the model invokes `read_file` with both `headLines` and `tailLines`
  set
- **THEN** the tool result is an `invalid_input` data variant and no read is
  performed

### Requirement: grep tool searches workspace files with bounded results

The harness SHALL expose a `grep` tool over the workspace read seam. It SHALL
accept a pattern and a workspace path (file or directory). It SHALL return
matches as data, including the empty-result case as a data variant rather than a
throw. Both the match count and the per-match payload SHALL be bounded; results
exceeding either bound SHALL carry a truncation marker.

A folder SHALL be searched with each folder below it. A search of a folder SHALL stop at 5,000 files, at 256 MiB of read bytes, or after 30 seconds. The answer
SHALL then hold the matches so far, the limit that stopped it, the count of the searched files, and how to
continue: a narrower path, or a script in a sandbox. When a file of the folder changes at each read, the answer
SHALL also be `incomplete`, and it SHALL name such files.

#### Scenario: A pattern with matches returns match data

- **GIVEN** a workspace file containing the literal pattern `sample_id`
- **WHEN** the model invokes `grep` with that pattern and the file's path
- **THEN** the tool result is a data variant containing one or more matches and
  is not `is_error`

#### Scenario: A pattern with no matches returns an empty-result variant

- **GIVEN** a workspace file containing no occurrence of the pattern
- **WHEN** the model invokes `grep` with that pattern and the file's path
- **THEN** the tool result is an empty-match data variant and `execute` does not
  throw

#### Scenario: A search of a very large folder stops with a clear answer

- **GIVEN** a folder with 20,000 text files and no match
- **WHEN** the model invokes `grep` on that folder
- **THEN** the search stops at 5,000 files
- **AND** the answer names that limit and the 5,000 searched files, and it does not say that there is no match

#### Scenario: A file changes during a search of a folder

- **GIVEN** a folder with a file that a script writes during the search
- **WHEN** the model invokes `grep` on that folder, and no other file has a match
- **THEN** the answer is `incomplete` and names the file, and it does not say that there is no match

### Requirement: list_files states its scope in its own description

`list_files`'s `description` SHALL state that the directory it lists belongs to the analysis's own workspace tree, to the project files at `/project`, or to a sibling analysis that the project map names, and that the tool never reaches another directory — including the host process's current working directory. This makes the tool self-describing at attach time: an agent SHALL be able to tell, from the description alone, that a question about a directory outside those roots is not one `list_files` answers, without any prompt-level guidance restating it.

The statement SHALL be context-neutral. `list_files` is attached to sandbox agents as well as the conversation agent, and sandbox agents receive no host-contributed tools, so the description SHALL disclaim the outside scope without asserting that any other tool covers it, and SHALL NOT name or assume a host tool. Which tool — if any — answers for a directory outside the analysis is that tool's own description to claim.

#### Scenario: The description bounds the tool to the analysis tree

- **WHEN** an agent reads `list_files`'s description
- **THEN** it states that the listed directory is part of the analysis's own workspace tree, of `/project`, or of a sibling analysis of the project map, and that the tool never reaches another directory, including the host process's current working directory

#### Scenario: The description names no tool for the outside scope

- **WHEN** the description disclaims directories outside those roots
- **THEN** it neither names a host-contributed tool nor asserts that one is attached, so the same description is correct for a sandbox agent that has none

#### Scenario: A listing of /project gives the source directories

- **GIVEN** a view that names the source directories `src1` and `src2`
- **WHEN** an agent lists `/project`
- **THEN** the listing gives the two directories

### Requirement: The run-phase id synthesis is rejected as a step id

Plan validation SHALL reject any step whose id equals `synthesis`,
case-insensitively: the id is
reserved for the run-phase ledger row in `cortex_step_executions`
(`PRIMARY KEY (run_id, step_id)` would collide), and a step directory
`runs/{runId}/synthesis/` would additionally sit beside the run-level
`runs/{runId}/synthesis.json`. The validation error SHALL name the reserved-id
rule so the planner gets actionable feedback.

#### Scenario: A synthesis step id fails plan validation

- **GIVEN** a plan with a step whose id is `synthesis` (or `SYNTHESIS`)
- **WHEN** the plan is validated
- **THEN** validation SHALL fail with an error naming the reserved-id rule, and
  the plan SHALL NOT execute

### Requirement: execute_command is the single chokepoint for sandbox command execution

The harness MUST expose an `execute_command` tool as a dependency-bearing factory
`createExecuteCommandTool(deps)`. The factory captures a `SandboxClient`, the
live `SandboxRef`, and the step deadline. Its `execute` MUST be the **only** path
through which a model runs a command that it wrote. A tool, an agent, or a
workflow step MUST NOT POST to the `/exec` of sandbox-server directly. Each exec
goes through `SandboxClient.exec`. Thus the durability, the idempotency, and the
liveness that `SandboxClient` owns hold for each command (see the
harness-sandbox-exec spec). The factory MUST capture the `SandboxClient` at
construction (see the harness-durable-runtime spec), and never get it from an
ambient context.

The loop runs each call as one durable step. The `execute` MUST run one exec
through `SandboxClient.exec`, inside that step. Thus the exec id is the id of
the step, and a replay returns the cached result with no submit. The `execute`
MUST forward the sandbox events through `ctx.emit` for the live tool activity.
It MUST return the bounded `ExecResult` as a data variant.

The `execute` MUST default `cwd` to the in-sandbox working directory of the
agent. A relative `cwd` resolves against it, and an absolute `/{resourceId}/...`
`cwd` is used as it is. Thus the relative paths in a script agree with the
relative paths in the file tools. Only an unexpected failure MUST throw.

#### Scenario: ToolContext does not carry the SandboxClient

- **GIVEN** the harness `ToolContext` type
- **WHEN** an `execute_command` tool's `execute` is typed against it
- **THEN** the `SandboxClient` is not reachable through `ToolContext`, because the factory closure captures it

#### Scenario: execId is derived deterministically

- **GIVEN** an `execute_command` call that the loop runs as the step `5` of the workflow `wf1`
- **WHEN** `execute_command` runs
- **THEN** the exec id is `"wf1:5"`
- **AND** a replay of the call returns the cached step output and sends no request to the sandbox

#### Scenario: cwd defaults to the working directory

- **GIVEN** an `execute_command` call that omits `cwd`
- **WHEN** the command runs
- **THEN** it runs in the in-sandbox working directory of the agent
- **AND** the relative paths of a script match the relative paths of the file tools

#### Scenario: No other tool spawns sandbox work

- **GIVEN** the harness tool registry
- **WHEN** the registry is enumerated
- **THEN** `execute_command` is the only tool that runs a command that the model wrote
- **AND** no registered tool POSTs to the `/exec` of sandbox-server, and each exec goes through `SandboxClient.exec`

### Requirement: execute_command result is bounded with a truncation marker

The `execute_command` result MUST bound each of `stdout` and `stderr` at the stream budget `EXEC_STREAM_BYTE_CAP`, 1,048,576 bytes. The budget is the maximum of a kept text of the tool output store (refer to the harness-agent-loop capability). When a stream exceeds the budget, the result MUST carry the truncation flag of that stream and the original total length. The exit code, the duration, the timeout flag, and each synthetic-failure discriminant MUST pass through with no change.

The budget bounds the memory of the host and the size of a kept text. It does not keep the context of the model small. The loop cuts a long result into an excerpt, and it keeps the text for `read_tool_output`.

The description of the tool MUST state the budget of each stream. It MUST also state that a long result comes back as an excerpt with a reference.

#### Scenario: Oversize stdout is truncated with a marker

- **GIVEN** an `ExecResult` whose `stdout` exceeds 1,048,576 bytes
- **WHEN** `execute_command` returns the result
- **THEN** the returned `stdout` holds at most 1,048,576 bytes, and the result carries the stdout truncation flag with the original total length

#### Scenario: A stream under the budget comes back whole

- **GIVEN** an `ExecResult` whose `stdout` has 200 KiB
- **WHEN** `execute_command` returns the result
- **THEN** the returned `stdout` holds the 200 KiB, and the stdout truncation flag is false
- **AND** the loop then cuts the result into an excerpt and keeps its text

#### Scenario: Exit code and synthetic-failure pass through truncation

- **GIVEN** an `ExecResult` that carries a synthetic failure with an oversize stderr
- **WHEN** `execute_command` returns the result
- **THEN** the synthetic-failure discriminant stays, and `exitCode`, `durationMs`, and `timedOut` come back with no change

### Requirement: write_file writes with the host filesystem and is confined to the working directory

The harness MUST expose a `write_file` tool as a factory closure
`createWriteFileTool({ mutator })` — a thin adapter over the `WorkspaceMutator`
seam (see the harness-durable-runtime spec). The mutator owns resolve + confine
+ host byte-write + provenance. The tool only declares the input schema (a
`path` and UTF-8 `content`) and forwards.

The mutator MUST resolve `path` through `resolveForWrite` (relative → working
directory, absolute `/{resourceId}/...` → analysis root). It MUST confine the
result to the working directory of the agent. The mutator MUST write the bytes
with the host filesystem, under the resolved workspace root. No sandbox exec is
part of the write.

A write whose resolved path is in-tree but outside the working directory MUST
return an `out_of_prefix` data variant. The read-only `data/` inputs and the
directories of other runs are outside it. A write that escapes the analysis
tree (`..` traversal, a foreign analysis, an absolute out-of-tree path) MUST
return `out_of_scope`. Neither is a throw, a silent clamp, or a permissive
write — the model sees the rejection and corrects. Only an unexpected host I/O
failure causes a throw.

#### Scenario: A write inside the working directory succeeds

- **GIVEN** a step whose working directory is `runs/{runId}/{stepId}/work`
- **WHEN** the model invokes `write_file` with `path` `output/result.csv` and
  content
- **THEN** the mutator resolves the path against the working directory and
  confirms that it is inside
- **AND** it writes the bytes with the host filesystem
- **AND** it returns an `ok` data variant with the resolved
  `/{resourceId}/...` path and `bytesWritten`

#### Scenario: A write outside the working directory is out_of_prefix

- **GIVEN** the same step working directory
- **WHEN** the model invokes `write_file` with `path` `/{resourceId}/data/inputs/x.csv`
  (the read-only inputs tree)
- **THEN** the tool result MUST be an `out_of_prefix` data variant, no write
  MUST occur, and `execute` MUST NOT throw

#### Scenario: A traversal escape is out_of_scope

- **GIVEN** the same step working directory
- **WHEN** the model invokes `write_file` with a path that escapes the analysis
  tree (for example `../other-analysis/x.csv`)
- **THEN** the tool result MUST be an `out_of_scope` data variant and no write
  MUST occur

#### Scenario: A file-tool write reaches a later sandbox exec

- **GIVEN** a confined `write_file` that succeeded
- **WHEN** a later `execute_command` reads the same workspace path
- **THEN** the script sees the file through the analysis mounts, because the
  host write landed under the same resolved workspace root

### Requirement: edit_file writes with the host filesystem and is confined to the working directory

The harness MUST expose an `edit_file` tool as a factory closure
`createEditFileTool({ mutator, workspaceFilesystem, workingDir })`. The tool
composes the read seam (the fetch of the current content), a search-and-replace,
and `WorkspaceMutator.writeFile`. It obeys the same resolution and confinement
contract as `write_file`, with no path logic of its own.

Edit semantics:
replace `old_string` with `new_string`. `old_string` MUST occur in the file.
When `replace_all` is false (default), it MUST occur exactly once. The expected
outcomes (`file_not_found`, `not_found`, `not_unique`, `out_of_prefix`,
`out_of_scope`) MUST be data variants — never throws. The read surface MUST
read the post-edit content at the same path.

#### Scenario: A round-trip through edit_file and the read surface agrees on path

- **GIVEN** a step that edits `output/notes.md` with new content
- **WHEN** the read surface is then called with the same workspace path
- **THEN** it MUST return the post-edit content, because both surfaces resolve
  the path through the shared resolver

#### Scenario: A non-unique old_string is not_unique

- **GIVEN** an `edit_file` call with `replace_all` false whose `old_string`
  occurs more than once
- **THEN** the tool result MUST be a `not_unique` data variant that carries the
  occurrence count, and no write MUST occur

#### Scenario: An edit outside the working directory is out_of_prefix

- **GIVEN** a step whose working directory is `runs/{runId}/{stepId}/work`
- **WHEN** the model invokes `edit_file` with a target under `data/inputs/`
- **THEN** the tool result MUST be an `out_of_prefix` data variant and no
  write MUST occur

### Requirement: The mutate seam refuses a symlink escape

The mutate seam MUST refuse a write whose real target escapes the write
prefix. The prefix check of `resolveForWrite` compares path strings, and a
symbolic link can turn an in-prefix string into an out-of-prefix target. The
real write prefix is the relative path of the working directory below the real
root of the workspace. Thus a symbolic link in place of the working directory,
or of a directory above it, does not move the prefix.

Before the byte-write, the seam MUST find the deepest ancestor of the resolved
path that exists, and compare the realpath of the target directory against the
real write prefix. Then the seam MUST open the target directory, prove that the
open directory is inside the real write prefix, and write through it. A script
that swaps a directory for a symbolic link after the check MUST NOT aim a byte
of the write outside the prefix, on Linux and on macOS. The temporary file MUST
be a new file, thus a link at its name does not aim the bytes elsewhere. A swap
during the write gives a refusal, or the write lands in the directory that the
seam proved.

If the target directory escapes the write prefix, the seam MUST refuse the write
with the `out_of_prefix` data variant. If the final component of the resolved
path is a symbolic link, the seam MUST refuse the write with the
`symlink_denied` data variant. The seam MUST make an absent parent directory
only inside the write prefix. Each refusal MUST be a data variant — never a
throw — and no bytes land.

#### Scenario: A symlinked ancestor that escapes the prefix is refused

- **GIVEN** a directory inside the working directory that is a symbolic link to
  a location outside the write prefix
- **WHEN** the model invokes `write_file` with a path under that directory
- **THEN** the realpath re-check refuses the write, the result is an
  `out_of_prefix` data variant, and no bytes land outside the prefix

#### Scenario: A working directory that is a symbolic link is refused

- **GIVEN** a step whose working directory, or the directory of its run, is a symbolic link to a directory under `data/inputs/`
- **WHEN** the model invokes `write_file` with a path in the working directory
- **THEN** the result is an `out_of_prefix` data variant, and the staged input stays unchanged

#### Scenario: A directory that is swapped during the write

- **GIVEN** a write whose bytes wait in the temporary file
- **WHEN** a script swaps the target directory for a symbolic link to a directory under `data/inputs/`
- **THEN** no byte lands under `data/inputs/`

#### Scenario: A directory that is swapped at any moment

- **WHEN** the target directory or the working directory becomes a symbolic link, right before or right after any file call that the landing makes itself
- **THEN** the result is `ok`, `out_of_prefix`, or `symlink_denied`, and only an `ok` has its bytes in the directory that the seam proved

#### Scenario: A link at the name of the temporary file

- **GIVEN** a hard link or a symbolic link to a staged input at the name of the temporary file of a write
- **WHEN** the write lands
- **THEN** the staged input stays unchanged

#### Scenario: A symlinked final component is refused

- **GIVEN** an in-prefix path whose final component is a symbolic link
- **WHEN** the model invokes `write_file` with that path
- **THEN** the tool result is a `symlink_denied` data variant, and no write
  occurs through the link

#### Scenario: A parent directory is made only inside the prefix

- **WHEN** a confined write names a path whose parent directories do not exist
- **THEN** the seam makes those directories inside the write prefix only, and
  the write then succeeds

#### Scenario: A link at the staged inputs that leads to itself

- **GIVEN** a symbolic link at `data/inputs` whose target is itself
- **WHEN** a chat writes `notes/a.md`, and then `data/inputs/a.md`
- **THEN** the first write lands, and the second one is `read_only`

### Requirement: The read seam refuses a symlink escape

The read seam MUST refuse a read whose real target escapes the root of its path.
The lexical resolver compares path strings, and a symbolic link can turn an
in-tree string into an out-of-tree target. The seam holds no host path, thus the
realization of `HostFiles` for a disk makes this check on the open descriptor
(see the host-files spec) and answers `refused`. The seam MUST give the
`out_of_scope` data variant for `refused`. This covers `read_file`, `grep`,
`list_files`, and `file_stat`, because each one reads through the port.

A symbolic link at the end of a path MUST NOT be followed by a content read.
The listing of its folder gives the link as an entry with its own size, and
`file_stat` gives that entry, with no fact of the target. A listing of the path
of the link itself gives the entries of the target on Linux, when the real
target is a directory inside the tree. On macOS it gives `out_of_scope`.

A symbolic link in a parent segment of the path, with a real target inside
the tree, stays readable. A symbolic link with a target that does not exist
MUST map to the `not_found` data variant, the same as an absent path. Each
refusal MUST be a data variant — never a throw.

#### Scenario: A symlink that escapes the tree is out_of_scope

- **GIVEN** a symbolic link in the writable step directory that points to a
  file outside the analysis tree
- **WHEN** the model invokes `read_file` with the path of that link
- **THEN** the result is an `out_of_scope` data variant, and no out-of-tree
  content reaches the model

#### Scenario: grep does not read through an escaping symlink

- **GIVEN** the same escaping link inside a directory
- **WHEN** the model invokes `grep` over that directory
- **THEN** no match from the target of the link appears in the result

#### Scenario: An in-tree symlink stays readable

- **GIVEN** a path with a parent segment that is a symbolic link to a
  directory inside the analysis tree
- **WHEN** the model invokes `read_file` with that path
- **THEN** the read succeeds, because the real target stays under the
  workspace root

#### Scenario: A dangling symlink is the absent-path outcome

- **GIVEN** a symbolic link with a target that does not exist
- **WHEN** the model invokes `read_file` with the path of that link
- **THEN** the result is a `not_found` data variant, the same as a path that
  is not there

### Requirement: edit_file supports a bulk regex mode

`edit_file` MUST accept an optional `regex` flag. When `regex` is true, the
tool MUST interpret `old_string` as a JavaScript regular-expression pattern.
It MUST interpret `new_string` as the replacement text, in which a
capture-group reference (`$1`, `$2`, ...) is legal. A regex call MUST carry
`expected_matches` (an exact count) or `replace_all: true`. A call with
neither MUST return an invalid-input data variant and write nothing.

When the
actual match count differs from `expected_matches`, the tool MUST write
nothing. The result MUST then report the actual count and the line numbers of
the matches. When `regex` is absent or false, the exact-string mode MUST apply
unchanged. A regex replacement MUST write through the same `mutator.writeFile`
chokepoint as the exact-string mode.

#### Scenario: A regex replace with the expected count succeeds

- **GIVEN** a file in which the pattern matches 3 times
- **WHEN** the model invokes `edit_file` with `regex: true` and
  `expected_matches: 3`
- **THEN** the tool replaces the 3 matches, applies each capture-group
  reference in `new_string`, and writes once through the mutator chokepoint

#### Scenario: A count mismatch writes nothing

- **GIVEN** a file in which the pattern matches 5 times
- **WHEN** the model invokes `edit_file` with `regex: true` and
  `expected_matches: 3`
- **THEN** the tool writes nothing, and the result reports the actual count 5
  and the line numbers of the 5 matches

#### Scenario: replace_all replaces every match

- **GIVEN** a file with more than one match
- **WHEN** the model invokes `edit_file` with `regex: true` and
  `replace_all: true`
- **THEN** the tool replaces every match and writes once through the mutator
  chokepoint

#### Scenario: A regex call without a match contract is invalid

- **WHEN** the model invokes `edit_file` with `regex: true` and neither
  `expected_matches` nor `replace_all: true`
- **THEN** the tool result is an invalid-input data variant and no write occurs

#### Scenario: The default mode is unchanged

- **WHEN** the model invokes `edit_file` without `regex`
- **THEN** `old_string` is a literal string, and the exact-string rules
  (`not_found`, `not_unique`, `replace_all`) apply unchanged

### Requirement: Mutate and read surfaces share one canonical resolver

The `WorkspaceMutator` seam SHALL import `resolveForWrite` from
`workspace/paths.ts` — the same module whose `resolveWorkspacePath` the read seam
uses. There SHALL be no second path-construction module on the mutate side;
agreement between the read and mutate surfaces is a structural property of sharing
one module, not a per-surface convention. Scope checking (`/{resourceId}/`
confinement, `..` rejection, absolute-out-of-tree rejection) therefore happens in
the resolver; the mutator layers the `out_of_prefix` working-directory check on
top of a resolved, scope-checked path.

#### Scenario: Mutate and read tools share the path module

- **GIVEN** the harness source tree
- **WHEN** the imports of the mutate path are inspected
- **THEN** the `WorkspaceMutator` SHALL import its resolver from the same module
  as the read seam, and no second resolver implementation SHALL exist on the
  mutate side

#### Scenario: A file written by the mutate surface is read back at the identical path

- **GIVEN** a `write_file` call that writes a step output
- **WHEN** the read surface is called with the same workspace path
- **THEN** both surfaces SHALL resolve to the same session-tree location and the
  content written SHALL be returned

### Requirement: The read seam converts an unresolvable workspace root into an error value

`createWorkspaceFilesystem` SHALL call `resolveWorkspaceRoot` inside its own boundary conversion and return `err(FsError)` — `type: "read_failed"`, `op: "workspace.resolveWorkspaceRoot"`, with the resource id as `path` and the rejection reason as `cause` — rather than propagating the exception. It SHALL NOT rely on a caller's incidental `catch` (the agent loop's `dispatchTool` wraps `tool.execute`) to contain it, because the seam's type says the failure is a value.

`resolveWorkspaceRoot` signals an unresolvable resource by a rejection (workspace-root-resolution), which is the correct protocol inside a DBOS body. `createWorkspaceFilesystem` is not a DBOS body: `readFile`, `list`, and `stat` are typed `ResultAsync<_, FsError>`, and they are reachable from a live chat turn whose analysis root may have been moved or deleted since the turn began.

#### Scenario: An unresolvable root is an err on every read method

- **GIVEN** a `WorkspaceFilesystem` whose `resolveWorkspaceRoot` rejects for the session's resource
- **WHEN** `readFile`, `list`, or `stat` is called
- **THEN** each returns `err(FsError)` with `op: "workspace.resolveWorkspaceRoot"` — no exception escapes

#### Scenario: An unresolvable root is distinguishable from an out-of-scope path

- **GIVEN** a `WorkspaceFilesystem` whose root resolves normally
- **WHEN** `readFile` is called with a path that escapes the analysis tree
- **THEN** it returns `ok({ kind: "out_of_scope" })`, not an err — scope violations remain in-band data, and only resolution failure uses the error channel

### Requirement: The mutate seam records file-tool provenance

The `WorkspaceMutator` seam MUST own write provenance the same way it owns
confinement. `createWorkspaceMutator` MUST accept the `ProvenanceCollector` of
the step as an optional construction-time dependency. `writeFile` MUST accept
the agent-visible name of the invoking tool (`write_file`, `edit_file`, or
`run_template`) and the `invocationId` of the tool call, beside `path` and
`content`. `run_template` MUST also give the facts of its render, and the write
record and the provenance record MUST carry them.

The record and the write MUST be two calls. On a successful confined write,
`writeFile` MUST give back a write record: the analysis id, the path, the hash
and the size of the exact bytes that landed, the tool name, the invocation
id, and the facts of a render when the tool gave them. On each other outcome it MUST give back no record. `recordWrite(record)`
MUST record the write: the step realization calls `recordFileToolWrite` on its
collector, and the session realization emits the `write-file` session event.

The tool MUST carry the write record as its call record, and its
`foldCallRecord` MUST give the record to `recordWrite` (see the harness-tools
spec). Thus a replay of the call does not write the bytes again. The fold still
records the write into the state of the new process. When no collector
was supplied, the write MUST proceed with no change and record nothing.
`ToolContext` MUST NOT carry the collector.

#### Scenario: write_file passes its tool name through the chokepoint

- **WHEN** the model invokes `write_file` and the confined write succeeds
- **THEN** the seam records the artifact under `toolName: "write_file"` with the `invocationId` of the context
- **AND** the tool factory forwards the two values, and it never touches the collector itself

#### Scenario: edit_file records through the same seam

- **WHEN** the model invokes `edit_file` and its whole-content write succeeds
- **THEN** the same `mutator.writeFile` chokepoint gives the write record under `toolName: "edit_file"`, and the fold records it
- **AND** no second path records the write

#### Scenario: A replayed write records again with no second write

- **GIVEN** a `write_file` call that completed in a step, and a workflow that recovers in a new process
- **WHEN** the loop replays the call from the step cache
- **THEN** the mutator does not write the bytes again
- **AND** the fold records the cached write record into the collector of the new process

#### Scenario: A collector-less mutator writes without recording

- **GIVEN** a mutator constructed without a collector
- **WHEN** a write succeeds
- **THEN** the result of the write is unchanged and no provenance record exists

### Requirement: The conversation agent holds the write pair confined to the analysis root

The conversation agent MUST hold `write_file` and `edit_file`. The
composition root MUST wire the two tools over a session-scoped
`WorkspaceMutator` realization. That realization MUST resolve the workspace
root per call, from the analysis scope of the session. The working directory
of the conversation agent is the analysis root, thus a write can land in its
own analysis tree.

The staged inputs under `data/inputs/` are immutable, and only a step writes below `runs/`. The session-scoped mutator MUST refuse a write or an edit under each of the two with the `read_only` data variant, before any I/O. The variant carries a `reason` that names the refused directory and the directory of the chat, `conversation-sessions/{threadId}/`. The landing MUST also refuse, as `read_only`, a target whose real path is under one of the two. Thus a symbolic link cannot aim a write into them. A write of a sandbox step under `data/` stays `out_of_prefix`, because the working directory of the step excludes `data/`.

The confinement MUST NOT become weaker. A `..` traversal, a foreign analysis,
and an out-of-tree path give `out_of_scope`. The symlink checks of the mutate
seam refuse a symlink escape. The chat route holds no sandbox, and the write
path uses none.

A scope that is not an analysis scope has no workspace tree. A write under
such a scope MUST give `out_of_scope` before any I/O.

#### Scenario: A chat write lands inside the analysis tree

- **GIVEN** the conversation agent on the chat route
- **WHEN** the model invokes `write_file` with the path `notes/summary.md`
- **THEN** the mutator resolves the path against the analysis root and writes
  the bytes with the host filesystem
- **AND** the result is an `ok` data variant with the `/{resourceId}/...`
  path and `bytesWritten`

#### Scenario: A chat write that escapes the tree is refused

- **WHEN** the model invokes `write_file` with `../other/x.csv` or with
  `/{otherAnalysisId}/x.csv`
- **THEN** the result is an `out_of_scope` data variant and no write occurs

#### Scenario: A symlink escape is refused in the chat context

- **GIVEN** a symbolic link inside the analysis tree with a target outside it
- **WHEN** the model invokes `write_file` with a path through that link
- **THEN** the mutator refuses the write, and no byte lands outside the tree

#### Scenario: A chat write or edit of a staged input is read_only

- **GIVEN** a staged input at `data/inputs/f1/counts.csv`
- **WHEN** the model invokes `write_file` or `edit_file` on that path, or `write_file` on a new path under `data/inputs/`
- **THEN** the result is a `read_only` data variant with a `reason` that names `data/inputs/`
- **AND** the input bytes stay unchanged, and no provenance event is emitted

#### Scenario: A symbolic link into the staged inputs is read_only

- **GIVEN** a symbolic link in `notes/` whose target is a directory under `data/inputs/`
- **WHEN** the model invokes `write_file` with a path through that link
- **THEN** the result is a `read_only` data variant, and the input bytes stay unchanged

#### Scenario: A chat write or edit below runs/ is read_only

- **GIVEN** the output `runs/r1/s1/output/de.csv` of a step
- **WHEN** a chat of the thread `t-1` invokes `write_file` or `edit_file` on that path, or `write_file` on a new path below `runs/`
- **THEN** the result is a `read_only` data variant with a `reason` that names `conversation-sessions/t-1/`
- **AND** the file of the step stays unchanged, and no provenance event is emitted

### Requirement: A conversation-agent write records provenance

Each successful conversation-agent write MUST emit one `write-file` session
event through the provenance seam. The event MUST carry:

- the analysis id
- the thread id, when the scope holds one
- the analysis-root-relative path of the landed file
- the SHA-256 hash of the exact bytes that landed, computed in-process
- the size in bytes
- the name of the file tool that did the write
- the `invocationId` of the tool call

A refused write and a failed write MUST emit nothing. An unbound session emit
records nothing, and the write itself continues unchanged.

#### Scenario: A chat write emits one session event

- **WHEN** `write_file` succeeds on the chat route
- **THEN** the session emit of the seam receives one `write-file` event with
  the path, the hash, the size, the tool `write_file`, and the invocation id

#### Scenario: A refused chat write emits nothing

- **WHEN** a chat write returns `out_of_scope` or `out_of_prefix`
- **THEN** the session emit receives no event

### Requirement: list_files gives a bounded listing

`list_files` SHALL give at most 1,000 entries, sorted by name. When the folder holds more, the answer SHALL hold a cursor and SHALL say that the same call with that cursor gives the next entries. `/project` SHALL give each index root of the view, also one that holds no file.

#### Scenario: A folder with more entries than one answer

- **GIVEN** a folder with 2,500 files
- **WHEN** an agent lists it, then calls the tool again with the cursor of each answer
- **THEN** the three answers give each file one time, and the last answer has no cursor
