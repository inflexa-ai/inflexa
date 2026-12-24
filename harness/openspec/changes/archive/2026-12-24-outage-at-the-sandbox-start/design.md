## Context

`passGate` gives a refusal of the kind `failed` with `transient`. `hostLabelsFor` and `readMountsFor` drop the flag. `SandboxLease.start` runs in the body of a workflow, thus it can record a pause, and it already does for the suspend flag of an analysis.

A tool call runs in one durable step. A tool that throws a failure of the host makes the step throw, the wrapper of the adapter gives the error to `failRun`, the abort cuts the reply, and the series ends as `failed`. `onStepEnd` does not run for a cut reply, and it is the only place that folds the call records. `run_script` throws before it makes its card and its record.

## Goals / Non-Goals

**Goals:**
- An outage at the start of a machine waits, for an analysis and for an index root.
- One call can give its record and end the series, and a replay gives the same record and the same end.

**Non-Goals:**
- A refusal of the kind `credential` at the two gates. It ends the lease, as today.
- A script that a stop cuts: its own record is lost, as today.
- A call that moved to the background: its end folds no record, as today.
- The text that the model reads for a call that met the host failure. It stays "Not run". A script that runs again writes the same bytes again, and the scratch directory accepts them.

## Decisions

**1. The lease uses the pause of the work, with `resumable: false` for an index root.** `spawn` gives `{ kind: "outage", reason }` for a transient refusal. `start` calls `pause.afterFailure(new HostOutage(reason), attempt)`, thus the wait has the schedule, the row, and the one `work_outage` record of each other outage. `attempt` counts the timer retries in a row, and a resume starts it again. The rule "an index root waits for no person" moves from a condition in `start` into `resumable`, which has that meaning already: `forCause` gives `undefined`, and the lease ends as `refused`.

An outage waits in `retrying` with no end. Only an empty schedule of an index root gives no wait. The lease then ends as `refused` with the default message of `HostOutage` (`a service of the host does not answer`), because the reason of an outage is a text for the log.

**2. The mirror shows each state of the wait.** The consumer polls the row of the pause. The mirror compares the topic and the state, thus a hold by a person shows as `paused`. The end of a wait in `retrying` is `retry` at or after `retryAt`, and `resume` before it. A release gives `abort`.

**3. A failure of the host is an output of the step, not a throw.** `settleCall` changes a host failure into `{ kind: "host_failed", failure, message, record? }`, and the step records it. The wrapper around the step reads the output, on the first run and on a replay alike. It gives the call record and the failure to the loop. There is one path for each tool, with a record or without one.

Alternatives:
- The script writes its provenance event itself before it throws. Then a crash between the event and the end of the step gives two events, and the fold of the nested calls needs a second path.
- Only `run_script` gives an output, and each other tool throws. Then one failure has two forms in the checkpoints.

The step boundary keeps the message only. The adapter logs the thrown error with its causes first.

**4. The tool gives the record on the error.** `run_script` throws a new `HostOutage` that carries the record under `toolCallRecordKey`, the key of an ok value. It is a new error, because a host can throw one shared error from parallel calls.

The script itself catches a `HostOutage` with the default message. A script can write what it catches into a file, and the reason of the host is for the log.

**5. The loop folds the records of a cut reply in one place.** The wrapper gives each output to the open step. After the stream ends, the loop folds the records of the open step in the order of the calls. The open step is empty after a completed reply, because `onStepEnd` folded and replaced it. A cancel of the workflow folds nothing, because its recovery owns the rest.

This also covers a reply that a stop cuts after a call completed. A model request that fails cuts no call, because the calls of a reply start after its end.

## Risks / Trade-offs

- A lease that waits for an outage keeps its grant, the same as one that waits at the suspend flag. → A release and a stop end the wait. The idle removal cannot run, because the start holds the mailbox.
- The abort cuts the calls of the same reply that still run, as today. A call that settles after the loop left the reply gives no record.
- On a replay, the failed call can come back from its checkpoint before a sibling that completed. → The failure waits until each other call of the reply came back from its checkpoint or runs its body, which is one read of the database. The loop takes the results and the records of a cut reply from the outputs of the steps, not from the stream that the abort cuts. A call that starts a child workflow runs in the body, thus its result can still come too late. No such tool gives a call record.
- The consumer reads the pause each 10 s, and the row does not keep how a wait ended. Thus a resume near `retryAt` can show as `retry`. → Nothing acts on this field, and the recorded pause of the start holds the true end in the log.
- A script whose card does not reach the stream during an outage must still wait. → The failure of the card is a warning, and the outage wins.
