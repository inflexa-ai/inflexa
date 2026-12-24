## Context

The AI SDK does not wait for the running calls when an abort ends its stream. The loop folded the call records right after the stream. A failed call waited only until the other calls started.

## Decisions

- **The loop waits, not the failed call.** The adapter announces each call that starts, and one wait after the stream serves a failure of the host and an abort. This replaces the map of the undecided calls. A failed model request has no running call, because the SDK starts the calls only after a complete reply.
- **The abort comes before the wait.** A command, an `ask`, or a `wait` ends on the signal. Without the abort, a pause waits for the full time of such a call.
- **A stop has a limit of 5 seconds.** A tool that ignores the signal must not hold the stop of a person.
- **The abort names no cause.** Its reason is a plain `AbortError`. With the failure of the host as the reason, a call beside it rejected with that failure, and it read as a call that met the failure itself. A replay can give the `AbortError` first, thus the failure of the host replaces it. A cancel of the workflow replaces each other end.
- **A call that waits for its turn does not start after the cut.** Its step records `not_started`, thus a replay also reads it as not run.

- **The cut and the cause are two actions.** The body of a call cuts the reply at once. The cause comes only after the step of the call is stored. A failure to store the step fails the work, because a pause would lose the record of the call.
- **The rank and the order of the calls select the end.** A cancel of the workflow comes first, then a failure with no wait (also a refused access with no `suspend`), then a failure of the host that the work waits for, then an `AbortError`. Between two failures of the host, the first call of the reply gives the cause. The order in time is not stable: a replay gives the stored steps in another order.
- **A cancel of the workflow has its own signal.** The cut can come first, and an abort signal aborts only one time. The cancel ends the wait for the calls at once, because the recovery owns them.

## Risks

- A cancel of the workflow does not cut a call that runs in the body, for example the access check of `send_to_agent`. The wait ends after that one read of the host.
- After a stop of a person, a step that cannot be stored does not change the end: the turn ends as stopped. The call has no result, thus the model reads that nobody knows if it finished.
- A tool that ignores the signal delays the pause until its end. A round with no failure waits for the same call too.
