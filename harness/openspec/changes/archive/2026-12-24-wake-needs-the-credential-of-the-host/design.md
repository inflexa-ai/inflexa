## Context

`turnCredentials.resolve(key, { hostFirst: true })` serves two reads of a wake: the one before the claim (`wakeThread`), and the one at the start of the turn (`runTurnWorkflow`).

## Decisions

**1. The answer of the host is final for a wake.** `resolve` gives `undefined` when the function of the host gives `undefined`. With no function, the cache decides. A credential that a person puts during the read is newer than the answer of the host, thus it wins, also when the host gives one. An entry that goes away during the read never comes back.

**2. The cache keeps its entry.** The read before the claim also runs while the turn of a person runs in the same thread. A host can store its grant of a new thread after the open, thus it can give nothing at that time. A delete of the entry would take the credential from the running turn, and that turn would pause.

**3. A wake turn with no credential ends through the refusal of the start.** `chat-turn.started` records the answer already, thus a recovery of a turn that started keeps its branch. The refusal holds the items for a person, as the claim does.

The refusal comes before the prepare step. That step gives a session to the project view and to the memory of the host, and the cache can still hold the old credential. This changes the order of the recorded steps. The release clears the running workflows, thus no turn replays with the old order.

**4. The turn of a person does not change.** It can start with no credential of the host, and it pauses at its first model request when none came.

## What stays

A turn or a sub-agent that already runs reads the cache before each model request, also after the host took the credential away. The host stops such a request in its hook for the request headers.
