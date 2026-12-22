## Context

A stored document holds the records of each run of an analysis. A run informs its steps, a step informs its commands and file tools, and these generate files. A later run can read a file of an earlier run.

## Goals / Non-Goals

**Goals:**

- Show the approval, the models, the steps, the commands, the file tools, the inputs, and the outputs of one run, and nothing of a different run.
- Show a run in progress, and a run whose process stopped.

**Non-Goals:**

- The order of the commands. The document holds no time for a command.
- A proof that the document is not changed. `prov verify` gives it.
- Work that the document does not record or does not link to the run. See the next section.

## What the document records

This section is the one place that states it. The other texts of the change do not repeat it.

- A step registers its files and its commands after its agent loop. Before that, the document holds no record of the step. If the process stops in the agent loop, the summary does not show the step.
- Between the registration and the completion, a step has a record and no edge to its run. The same is true when the process stopped between the two. The summary shows it as `[not settled]`.
- A step that ended before its registration has only its completion, thus no command and no file.
- A command with no surviving output has no record. The synthesis file of the run has none.
- The manifest of a step leaves out some files, for example a cache or a symlink. Such a file has no writer in the document.
- An edit that no tool records, for example by a person in an editor, has no writer. In the folder of the run it looks the same as a cache file, thus the inputs leave it out. The step in the JSON still shows the read.
- A download of a step has a record, with the file and its source. It has no edge to its step or its run. Thus the summary does not show the download, and a downloaded file that the run read is an input.
- A file record has one generation edge, with an id from the path and the hash. If a later chat call writes the same bytes to the same path, that edge moves to the call. Then the file is no output of the run, and it is an input if the run read it.
- A stored document of an earlier version can hold the email of the user as an agent. Each format shows the agents of the run, thus also that email.

## Decisions

- The walk goes forward over `informed` and `generated` only. A `used` edge leads from an output into each later run that read it. The reads, the agents, and the approval are one edge away from the walk.
- Only `step_completed` writes the edge from a step to its run. A step with a record and no completion has none, thus the walk also starts at each such step. The QName `step-{runId}-{stepId}` gives its run. The longest run id that matches wins, because a host can give a run id that starts with a different one. The text shows such a step as `[not settled]`.
- The kernel stays as it is. An edge for a step that did not settle is a change of the format.
- The agent policy is `auto` with the safe flag `format`. The user approved it for PR #1095. The command only reads, and each value of `--format` only shapes the output.
- A file record is shared by each run that reads it, and it keeps the `source` that the last reader gave. Thus the summary leaves `source` out.
- The recorded writer of a file decides if the file is an input of the run:

  | Writer in the document | Path | Input |
  | --- | --- | --- |
  | an activity of the run | any | no |
  | an activity outside the run: another run, the chat, a download | any | yes |
  | none | in `runs/{runId}/` | no |
  | none | elsewhere | yes |

- A script in the sandbox can choose a path. Thus each row of a text format goes through `visibleRow`. The JSON keeps each string as it is recorded.

## Risks / Trade-offs

- The routes flush the recorder first, the same as the lineage route. If the flush fails, the answer misses the newest events, and the server logs it.

## Responsibility map

| Rule | Enforced at | Test |
| --- | --- | --- |
| R1. A summary holds no activity of a different run, and no value that a later run can change | `scopeRun` and `toFileEntry` in `run_summary.ts` | `run_summary.test.ts`: the later run that read the output |
| R2. A step that has a record and no completion is in its run | `scopeRun` | `run_summary.test.ts`: the step that did not settle |
| R3. A reference names one run, or the answer lists the candidates | `resolveRunRef` | `run_summary.test.ts`, `provenance.test.ts` (404 and 409) |
| R4. A script that a later emission resolved is no gap, in each format | `attributionGaps` | `run_summary.test.ts` |
| R5. The routes write nothing except the flush of the recorder | the two routes in `provenance.ts` call only `flushRecorder` and the reads of `run_summary.ts` | no test: the code has no write |
| R6. The agent policy of the command is `auto` with the safe flag `format` | `cli/src/cli/index.ts` | `agent_policy_tree.test.ts` |
| R7. No text of the command, a message included, prints a character that a terminal acts on | `visibleRow`, in `rowsText`, in the list, and in the two messages with the analysis name | `run_summary.test.ts` and `client/commands/test/prov.test.ts` and `provenance.test.ts`: the escape sequence, also in the name of the analysis |
| R8. A file that the run read is an input when an activity outside the run wrote it, or when it has no writer and is outside `runs/{runId}/`. Each other one is not | `writers` of `scopeRun`, `isInput` of `buildRunSummary` | `run_summary.test.ts`: the writer decides |

Questions for the user: none.
