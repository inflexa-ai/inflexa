## Context

`pauseCauseOf` (`workflows/pause.ts`) gives a cause for a retryable `provider` error (`outage`), for a `suspend` and an `auth` error, and for `CredentialRefused`. Each other failure fails the work. `GateFailure.transient` exists, and `headersRefusalError` drops it.

A failure of the host reaches the work at three kinds of places:

- **In the loop.** A model request, or a tool call. The loop pauses on the failure and runs the series again.
- **At a build in a workflow body.** `buildPausing` records the outcome of the check in the step `agent.credential`, and pauses.
- **Where nothing can be recorded.** A replay whose recorded check passed, and the recorded steps that read the host before work starts (`compose-step-seed`, `read-view`, `run-agent.seed`). `WorkPause.untilRenewed` waits there for the renewal of a suspended credential.

## Goals / Non-Goals

**Goals:**
- Durable work waits out an outage of the host at each of these places.
- A refused credential of the person pauses at once and asks the person, as today.
- A retry never sends a request again that the model answered, and never runs a completed tool call again.

**Non-Goals:**
- A limit of the timer.
- A gate other than the request headers hook. `RunCharge.open`, the label gate, and `ArtifactRegistry.register` with `transient: true` stay a failure.
- The reads of the project view inside a tool and in the scan of a data profile.
- One source of a tool that asks many sources (`gene_disease_evidence`, `drug_gene_interactions`). The tool marks the source as unavailable, and it gives the answers of the others.

## Decisions

**1. The hook refusal is a retryable `provider` error.** `headersRefusalError` copies `transient` into `retryable`. The classifier then names it `outage` with no new branch. The retry envelope of the provider still does not retry a refusal: the hook is not the model wire, and the timer of the pause owns the wait.

**2. A typed error, and not a flag.** `HostOutage` stands beside `CredentialRefused` in `catalog/sign-in.ts`, because a catalog and an `AuthProvider` speak exceptions. `hostFailureOf` recognizes the two by the class or by the name of the error. A DBOS replay gives a recorded error as a plain `Error` that keeps `name` and loses the class, thus `instanceof` misses it. That is why a pause at a tool call does not survive a restart today.

**3. One wait for the places that record nothing.** `untilRenewed()` becomes `waitOut(failure, signal)`. For a refused credential it does what it does today. For an outage it waits before the next attempt: each 5 s in the first minute, and then longer, to at most 1 minute, with a random part. During the wait it reads each 2 s that the workflow is live, thus a stop ends it soon. The caller then tries again. The wait calls no function of DBOS, because a replay can take no new function id. The delays are not the 1, 5, 15, and 30 minutes of a pause, for two reasons. No person can end this wait early. And an attempt is a cheap read of the host, not a model request that costs money. The random part keeps the workflows of a restart from one common attempt.

**4. The pause goes whole to each build.** `buildPausing` takes the `WorkPause` and not one function of it, thus each build has `waitOut`. A sub-agent gets the pause of its work through `SubAgentCall`.

**5. A tool in a script.** `run_script` gives the error of a nested call to the script, and the script can catch it. An outage of the host is no result of the script. Thus the tool throws the first `HostOutage` of its nested calls after the script ended. The model then writes the script again, and its nested calls run again: the script tools read, or they write into the scratch directory of the conversation. A nested `CredentialRefused` stays an error of the script, as today.

**6. The attempt counts the retries of the timer.** `buildPausing` counts each pass today. It now counts as the loop does: a retry adds one, and a resume starts again. Thus an outage after a pause for a person starts with the first delay.

**7. A stop during a build closes the turn from outside its body.** The stop aborts the signal of the turn, and the build throws. The body of the turn cannot close the turn then, because a replay can record no new operation. Thus the failed build runs, outside the workflow, the close that `stop` uses for a turn of no process: it cancels the workflow, withdraws the message, closes the record, and releases the thread. Without it, the thread stays with a turn that ended, and the next message waits in its inbox.

## No request is billed two times

- The hook runs before each attempt, and the provider does not send an attempt that the hook refused. Thus nothing was billed for it.
- A model step that completed is a DBOS step. The series after the pause starts after it.
- A tool call that completed is a DBOS step too, and the loop never runs it again. `token()` runs before the request to the MCP server, thus a call that met the outage did not reach the server.

## The sandbox during the wait

A pause holds no exec. The idle removal of the lease reads the last exec, and each retry of a build or of a request makes none. Thus a lease of waiting work loses its machine after the same idle period as each other lease.

## Risks / Trade-offs

- A wait that records nothing is not in the list of the paused work. A person sees the work as active, and not why it waits. → A stop ends it in about 2 s, because the wait reads the state of its workflow. The wait tries again after at most 1 minute. One error record names it for an operator.
- A host that throws `HostOutage` for a failure that never ends keeps the work in `retrying`. → A person sees the pause and can stop it. The timer has no end by decision.
