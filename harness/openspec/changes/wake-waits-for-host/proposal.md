## Why

A wake reads the credential of its thread from the host. When the service of the host does not answer, the harness reads that as "no credential". The thread then waits for a person, although time repairs an outage. Other work waits for the host and tries again by itself. The start hook of a turn and the start of a sub-agent child have the same defect: an outage refuses the turn and withdraws the message of the person, or it pauses the child until a person acts.

## What Changes

- A wake that meets an outage of the host (`HostOutage` from `credentialFor`) starts its turn. The thread gets no mark, and the item keeps its wake.
- The turn waits for the host before it does any work, and it tries again by itself. After the outage it goes on with the answer of the host: the credential, or the refusal of today.
- A turn of a person that a restart recovers during an outage waits in the same way. Today it pauses with the cause `credential`, and only a person ends that pause.
- A `HostOutage` from `onTurnStarted` makes the turn wait, and the harness calls the hook again. Each other throw refuses the turn as today.
- A sub-agent child that meets an outage at the read of its credential waits in the same way.
- A stop of a turn that waits ends it as `aborted`. The message of a person is withdrawn, and the items of a wake wait for the next turn of a person.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `thread-inbox`: a wake that meets an outage of the host.
- `chat-turn`: the start of a turn and of a sub-agent child waits for the credential function and for the start hook of the host.

## Impact

- `src/app/chat-turn-workflow.ts`, `src/loop/sub-agent.ts`, and `src/workflows/pause.ts` (an optional signal of `readWhenHostAnswers`).
- A host that throws `HostOutage` from `credentialFor` or from `onTurnStarted` gets a wait. The comments of the two contracts say so. Each other failure acts as today. No migration, no new setting.
