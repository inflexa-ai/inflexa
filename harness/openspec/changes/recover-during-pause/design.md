## Context

`buildPausing` (`src/workflows/pause.ts`) runs the build live on each replay, because an agent holds functions and cannot come from a checkpoint. Then it reads the recorded check `agent.credential`. On a replay after a pause, the check is `null` (the build passed), but the build throws `CredentialRefused`, because the pause suspended the credential. The code then throws the refusal, and the workflow ends in `ERROR`. It never reaches the recorded `DBOS.recv` of its pause.

The probe is the test "a recovery during a pause fails no step of the run" in `run-pause.test.ts`. Before the change, the step that waits and its sibling both end in `ERROR` with the refusal of the host.

A resume (`src/app/work.ts`) renews the credential first, and then it sends one message to the topic of each row of the work. The key of the send is the topic, thus the `message_uuid` of a resume is `<topic>::<workflow id>`. A hold uses the key `<topic>:hold`. `DBOS.recv` keeps the row of a consumed message. The body deletes the row of the pause after its wait.

## Goals / Non-Goals

**Goals:**
- A recovery during a pause fails no workflow of the run, and a resume completes the run.
- No new recorded operation, no migration, and no new method of a port.

**Non-Goals:**
- Work that starts during the pause under the suspended credential, for example a new turn of the run agent whose seed reads the project view. It fails with no restart too, thus it is a different defect.
- The turn of a chat. A pause does not suspend its credential.
- The profile of an index root. It has no wait for a person.

## Decisions

**1. The run credential of a work is suspended while the work has a pause that no resume reached.** `readRunCredentialState(pool, { workflowId, workId })` in `state/paused-work.ts` gives `suspended`. It is true when a row of `cortex_paused_work` exists with this `work_id` for which each of these is true:
- the state is `paused`, and the row holds a run session
- the workflow of the row is live in `dbos.workflow_status`
- `dbos.notifications` holds no resume message for the topic of the row

It asks for the work and not for the workflow, because one credential serves each workflow of a run. A sibling step has no row, and the host refuses it too. The live test keeps a row that an operator left behind from holding the other steps for ever, and the same statement gives `live`, the state of the waiting workflow itself.

Alternatives:
- Wait at the start of each body for the row of the own workflow. It needs no refusal of the host, but the sibling still fails.
- Wait at the start of each body for each row of the work. A host that suspends nothing, for example the local one, would then hold the siblings of a paused step after a restart. Today they go on.
- Build again on a timer until the host accepts. The host gets a refused request for each step in each interval, for days. One network error in that time fails the step.
- Mark the row in `resume`. It needs a column and a migration for a fact that the message already holds.

**2. `buildPausing` waits only after a refusal that contradicts the recorded check.** `WorkPause` gets `untilRenewed()`. It gives `false` at once when the credential is not suspended, else it polls and gives `true` at the end of the suspension. After it, `buildPausing` builds again. A resume can arrive between a refusal and the read, and a new pause can start between the read and the next build. Thus the build fails only after two refusals with no pause after each of them. A caller that gives no `untilRenewed` fails at the first refusal.

A cancel ends the wait with the cancellation error of DBOS, and the agent does not build again. The wait looks at its own workflow, because a step can be canceled while a sibling still holds the credential suspended. It takes no abort signal: only a chat turn has one that aborts, and a pause suspends no credential of a chat turn.

**3. The wait is a plain poll of 2 s with one statement by keys and by the index of `work_id`.** Each DBOS call takes a function id and breaks the replay. A failed read is logged one time for each outage and polled again. This includes an SQL error that does not go away by itself, because it shows a broken deployment: the run waits for the repair, and a failure loses the run. The timer does not keep the process alive.

**4. The run agent passes its `WorkPause`.** `RunAgentDeps.pauseOf` gives the whole `WorkPause`, and the wake turn gives `untilRenewed` to `buildPausing`. A message turn comes after the end of its run, thus no pause of the run is left, and it gives none.

## Risks / Trade-offs

- The read depends on the key format of `DBOS.send`. → One test sends a real resume through `work.resume` and expects the end of the wait. An SDK update that changes the format fails it.
- A host that does not reject with `CredentialRefused` keeps the defect. → The text of `CredentialRefused` names the suspended credential, and the pull request names it as the action of a host.
- A step recovers up to 2 s after the resume. → A person does not see it beside the restart of a model request.
