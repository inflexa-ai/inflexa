## Context

Three ends come from outside the body of a run: a stop, the end of a dead run at a launch, and the end of a paused run that a retry continues. Each one puts `run.failed` into the subscribed threads and wakes them. A stop comes from a host request. The launch tool of a chat runs its work outside its step. Only the end of a retried run runs in a step.

## Decisions

**The end gives the threads, and the workflow body wakes them.** The start of a workflow is then no part of a step, and a step that runs again starts nothing. A wake takes its turn id from its item, thus a second wake of the body after a crash starts no second turn.

**The other ends wake through `runOutside`,** as each other wake of the harness does. The canceler cannot know if its caller is a step.

## Risks / Trade-offs

- [A crash after the item and before the record of the step loses the list of the threads] → The next start of a host wakes each thread with an item that waits.
