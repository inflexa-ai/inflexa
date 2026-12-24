## Context

Two places read the credential for a wake. `wakeThread` reads it before the claim, outside each workflow. `runTurnWorkflow` reads it again at the top of the body, in a read that no step records. Both catch each error, and go on with no credential. The claim then marks the thread, or the turn refuses itself and holds the items.

The id of a wake turn is the hash of its item. Thus a turn that ended cannot start again for the same item.

The body also calls the hook `onTurnStarted`, and each throw refuses the turn. A sub-agent child reads the credential of its thread at its start, and it drops each error.

## Goals / Non-Goals

**Goals:**
- An outage never sends a thread to a person.
- A wake does no work with the credential of the cache during an outage.

**Non-Goals:**
- A failure of `credentialFor` that is not `HostOutage`.
- A sub-agent that is registered with no pause. It cannot wait, thus it acts as today.

## Decisions

**1. The turn waits, and not the wake.** On an outage the claim goes on, and the turn that it starts waits. The turn must wait in each case, because the host can fail between the claim and the start, and an ended turn cannot start again. Thus one wait serves both places. The alternative is a timer in the process for each thread. It is a second wait, a restart loses it, and no list shows it.

**2. The wait is the wait in place.** `readWhenHostAnswers` calls no function of DBOS. The read is not a step, thus each recovery reads again, and a recorded pause would add operations that a replay does not have. The wait shows in the list of the work after about 1 minute. A person can try again, hold, and stop.

**3. A stop ends the wait.** `readWhenHostAnswers` gets the signal of the turn. A turn that waits before its open then ends through the path of a refused turn, with the outcome `aborted`. A recovered turn is open already, thus it ends through the cancel path of each open turn, which gives its other items to the next wake. The message of a person is withdrawn with the cause `stop`, as each stop before the first take does. All items of a wake wait for the next turn of a person: with the usual cancel, the next item would start the next waiting turn against the wish of the person. A stop from a different process cancels the workflow. It holds the items of a wake turn that waits before its open, and it does so before the cancel, because a wake can claim the thread of a canceled turn. When the hold fails, the stop fails, and the turn waits on. A message that a person sends during the stop comes after the hold, thus it opens the next turn.

**4. A turn of a person uses the same read.** It asks the host only when the process holds no credential, for example after a restart.

The whole wait is one read of the credential. Thus a credential that a person puts in that time, for example with a resume, wins at the next attempt, also when the host still does not answer.

**5. The start hook waits in the same way.** A recovery calls the hook again and ignores its answer, because a step holds the answer of the first call. An outage there makes the recovery wait too, and the model request of the turn would meet the same outage.

**6. The child uses its own pause.** The read moves after the pause of the child and into its guarded body. Thus a cancel in the wait ends the child on the usual path, and its parent gets the end.

## Risks / Trade-offs

- A wake turn that waits holds its thread. A message that a person sends in that time joins the turn, and gets its answer after the outage. → The host cannot check a person during such an outage either, and a stop frees the thread.
- When the host gives no credential after the outage, the message that joined the turn waits with the items of the wake, and the thread shows that it waits for a person. → That is the end of each message that joins a refused turn. The message is not lost, and the next turn takes it.
- The turn that waits counts in the wake cap of the hour. → It counts one time, because the item gives the same turn.
