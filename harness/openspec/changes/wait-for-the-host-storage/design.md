## Context

`sandbox-step.ts` waits after `register` only for a refusal with `suspend`. `pauseCauseOf` gives `outage` for `HostOutage`, and `forCause` selects the timer from the kind of the cause. The registry already gives `notCounted`, and the harness only logs it.

## Decisions

- **The failure selects the timer, not the cause.** The cause `host` now has two forms: an outage, which time repairs, and a refusal, which a person repairs. One function gives the cause of a failure and if time repairs it. The state of the pause tells the two forms apart for an app.
- **`HostOutage` carries the code.** Each place that makes the error again from a record keeps it: the recorded tool call, the recorded build check, and the error that DBOS gives back by its name. The default is `service_unavailable`.
- **A refused request header with `transient` is an outage of the host.** The request never reached the model. The provider error carries the code, thus the pause can tell it from an outage of the model.
- **The registration uses `afterFailure` with a `HostOutage`,** as the start of a machine does. No second timer exists. `attempt` grows after a retry, and starts at 0 after a resume.
- **A step of the body records how the registration ended.** The registration itself was a bare call, thus a replay called the host again and could get a different answer. The step records one of three forms: `registered` with the files that the host did not store, `suspended` with the code of the host, or `outage` with its code. A final failure is the error of the step. The body branches on the record only, and a replay calls no host. The files of the step are not recorded, because they can be many and a replay reads them from the disk. The reason of an outage goes to the log and not into the record.
- **The texts of the host are cleaned one time,** in `registerStepArtifacts` for the files and in one function for the code. The readers after it trust them.
- **The list goes onto the row of the step.** The result of the child workflow does not reach a run that reuses the step, and the row does. `cortex_items` holds one row for each file or dataset, thus a file inside a dataset, or a sentence about the count of the others, has no place there.
- **The write is part of the update to `completed`.** No new step of the body is necessary.
- **One section of the briefing holds the files of all dependencies.** The blocks of the dependencies are limited in number, and a file must not get lost behind that limit. The section names at most 100 files.
- **The submit item of such a step does not coalesce.** A later submit replaces an earlier one with the same key, and the files would be lost. The item does not wake the run agent, because the step completed. The run agent reads it at its next turn, at the latest at the end of the steps.
- **No `DBOS.patch`.** The release clears the workflows that run.

## Risks

- An app that shows each `host` cause as a wait for a person is wrong for `retrying`. The state tells it, and the pull request names it.
- A registry can still give a file that nothing references in `notCounted`. The agents then read a note for it. The contract of `notCounted` now excludes such a file.
