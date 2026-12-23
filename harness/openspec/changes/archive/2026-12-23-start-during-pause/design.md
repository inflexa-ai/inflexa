## Context

Three recorded steps read the project view under the run session before their work starts:

- `compose-step-seed:<step>` in the body of the run, at the dispatch of a step
- `read-view` in the body of a step
- `run-agent.seed` in a turn of the run agent

`resolveProjectViewOf` gives the rejection of the host as `{ kind: "port_failed", cause }`, and each step throws it. In the body of the run, the throw is a failure of the body: the run cancels its other steps, also the one that waits for the person.

`WorkPause.untilRenewed()` waits while a pause of the work holds the run credential suspended. `buildPausing` uses it for the build of an agent on a replay: refused, wait, build again.

## Goals / Non-Goals

**Goals:**
- Work that starts during a pause waits for the resume of that pause, and the resume completes the run.
- A person sees one pause and resumes one pause.

**Non-Goals:**
- A tool of an agent that reads the project during the pause. The tool gives an error to the model, and the next model request meets the credential.
- The mounts of a machine that starts during the pause. The acquire gives a failure to the agent, the same as each other failed start.
- The profile of an index root. No person resumes it, and no pause suspends its credential.

## Decisions

**1. One function holds the retry.** `throughSuspension(untilRenewed, attempt, first)` starts from the outcome of the first attempt. When the host refused the credential, it waits for the renewal and runs `attempt` again. It throws the refusal after two refusals with no suspended credential after each of them, the rule that `buildPausing` has today. With no `untilRenewed` it throws at the first refusal: an `after` turn of the run agent, a chat turn, and a profile of a source give none, because no pause suspends their credential. `buildPausing` calls it on a replay, and the three reads call it through `viewThroughSuspension` in their recorded step.

**2. The wait is inside the recorded step.** The step has no output until the view is there. A crash during the wait runs the step again, and it waits again. The body gets no new operation. `untilRenewed` calls no function of DBOS, thus it can run in a step.

Alternatives:
- Pause the body with a cause `credential`, as the build of an agent does. The work list then shows a second wait for the same reason, and the pause of the run body suspends the credential again.
- Hold the dispatch of each step while a pause of the run exists. Under a host that suspends nothing, a paused step would then hold the independent steps, and today they go on.

**3. The refusal is the direct cause of the failure.** `resolveProjectViewOf` gives the rejection of the port as `{ kind: "port_failed", cause }`. The read looks at the class of that cause, and never at the text of a message. Each other failure leaves as before.

**4. The map of the project in the seed of a step uses the view of the same read.** `gatherStepPackage` resolves the view two times, and the second read swallows its failure. A refusal between the two gives a recorded seed with no map. One read serves both.

## Risks / Trade-offs

- A dispatch that waits holds the scheduler of the run: the end of a different step is handled after the resume. → The credential serves the whole run, thus nothing that the scheduler starts can go on before.
- The steps `compose-step-seed` have retries. → The wait is inside one attempt, thus it uses none.
- A host that rejects the view with a different error keeps the defect. → The type `ResolveProjectView` names `CredentialRefused`, and the pull request names it.
