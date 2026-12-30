# Proposal

## Why

The provenance log has the start and the end of a run and of its steps (inflexa#1106), but it does not say what a step made. The log must name each file version that the agent wrote, each command, and each result with the act that made its bytes. An entry is permanent, thus it must never name a wrong writer or a wrong version. A process that stops in the middle of a step must lose none of these facts.

## What Changes

- The collector of a step keeps its acts in their order: each write of a file tool, and each command with the files that it read and wrote.
- After each write and each command, the harness looks at the files that the act named, and it keeps their versions in the call record. The capture of the sandbox misses changes, thus only two equal versions prove that nobody changed a file.
- One function makes the facts of a step from the acts and from the hashes of its results. It names the writer of each result, and the version of its own files that each command read. When nobody knows one of the two, the fact says so.
- A step keeps these facts after its registration succeeded and before the registration counts as done. A step whose registration did not succeed keeps none.
- A command with no file is an entry too, and a command that no machine took is none. A call that ends with an error after it changed files keeps its record, thus a command past its deadline is an entry, and a script that landed is a version.
- Each free text of an entry ends at its first secret of a listed form, because an entry is permanent: the words of a command, the settings and the reasons of a template, the plan summary, and the title of a report.
- `foldCallRecord` of a tool gets the id of its call as a fourth value, because the record of a command does not hold it.
- The recorder makes the text of the facts one page at a time, because a step can have many thousand files.

The harness does these things only when the host gives a log. The reads of other files, and the entry that says if the reads are complete, come in the next change. Until then, `step_reads` says `cut` for each step.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `provenance-recorder`: the facts of what a step made, and when they are kept.

## Impact

- `src/execution/step-facts.ts`, `src/workspace/file-looks.ts`, and `src/provenance/entry-text.ts` (new), `src/provenance/event-map.ts`, `src/provenance/collector.ts`, `src/provenance/exec-frame.ts`, `src/provenance/recorder.ts`, `src/provenance/file-name.ts`, `src/workflows/sandbox-step.ts`, `src/runtime/assemble.ts`, `src/loop/tool-adapter.ts`, `src/sandbox/exec.ts`, `src/input-sanitization.ts`, and the tools `execute_command`, `run_template`, `write_file`, and `edit_file`.
- `foldCallRecord` in `src/tools/define-tool.ts`: a tool of an embedder that ignores the fourth value does not change. An embedder that calls it must give the id of the call.
- A limit until a new sandbox: the hook of the sandbox reports an open for a read and a write as a write only, for example with SQLite or HDF5. Such a read has the reason `open-of-write`, and in a folder with no watch it is lost.
- No table, no migration, no new dependency, no new setting, and no new durable operation. No host gives a log today.
- `ProvenanceFrameSchema` drops a path with a NUL.
- The output of a failed tool call can hold a call record.
- The disk of the analyses of a host with a log is a local one, or a network disk with close-to-open.
- The records of the artifact registry get one thing more: the script of a template whose call failed after the script landed.
