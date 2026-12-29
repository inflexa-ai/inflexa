# Proposal

## Why

The recorder keeps the facts of an analysis and sends them to the log of the host (inflexa#1106), but no code gives it a fact. The run is the first caller. The log must hold who approved it, when it started, how each of its steps ended, and how the run ended. No stop of the process and no failed write can lose one of these facts, and two writers of one end must not give two different answers.

## What Changes

- The launch of an approved plan keeps the approval in the transaction that starts the run.
- The run keeps its start, with the ids of the source folders that it can see, before its first step starts.
- The writer that ends the row of the run keeps the end of the run and of each started step, in the transaction of that write. The writer is the body of the run, the run canceler, or the launch of a retry, which ends the paused run that it continues. No other code keeps an end.
- **A step that a cancel ended stays `canceled`.** Before, a late write of the step could change it to `completed`.
- **The cancel of a run fails as one.** When the cancel cannot end the steps of the run, the run stays `running`, the person sees that the stop failed, and a second stop does the two. Before, the run ended, its steps stayed `running`, and a stop of paused work reported a success.
- **A run that ended has no open step.** A step whose process died before its last write is `failed` when its run ends. Before, it read as `running` for all time.
- **A run waits for the database at its end.** Before, the run closed its charge after about 15 s of failed writes, and it read as `running` until a person canceled it. Now it tries again until the database answers, and then it ends correctly. Its charge stays open for that time, and a cancel ends the wait.
- A run whose row names no person has a gap in the place of its start. The harness invents no person.
- The harness makes the recorder before it assembles its runtime, thus each part of the runtime can keep a fact.

The harness does these things only when the host gives a log. The changes in bold are for each host.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `provenance-recorder`: the facts of a run, and who keeps each one.
- `run-cancellation`: the end of the run, the end of its steps, and the facts of the end are one transaction.
- `step-execution-tracking`: a step row ends one time, and one function ends the open steps of a run.
- `run-retry`: the launch of a retry also ends the open steps of the paused run and keeps the facts of its end.
- `workflow-failure-lifecycle`: the status write waits for the database, and it ends the open steps and keeps the facts.
- `work-pause`: a stop that did not end the run is an error.

## Impact

- `src/execution/run-facts.ts` (new), `src/execution/run-canceler.ts`, `src/workflows/execute-analysis.ts`, `src/tools/execute-analysis.ts`, `src/runtime/assemble.ts`, `src/runtime/boot.ts`, `src/state/step-executions.ts`, `src/state/purge-analysis.ts` (the order of its locks), `src/app/work.ts`, `src/provenance/event-map.ts`, `src/provenance/recorder.ts`, `src/lib/db-result.ts` (the rule for an error that a later try can pass).
- The text of a failed abort in the terminal app (`cli`).
- No table, no migration, no new dependency, and no new setting. No host gives a log today.
- The provenance events of today (`ProvenanceSeam`) do not change.
