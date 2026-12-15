# Spec Delta

## MODIFIED Requirements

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
sibling. `/project/{sourceId}/...` resolves against the staged files of that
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
