# Proposal

## Why

A person writes in a chat, and the agent of the chat sends its own words to the run agent of a run. The other people of the analysis see that the run got a message, and they do not see that a person was behind it. The text of the person must stay in the chat of the person.

## What Changes

- The item of a message to a run agent carries the mark of the message of the person that the chat turn took last: the id of the message, the id of the person, and the time. The harness copies the mark. No model writes it, and no model sees it.
- `CoreRuntime.runs.personMessagesOf(runId)` gives the marks of a run in the order of time, at most the newest 500.
- The spec states that the text of a person never goes to the shared work through this path, and it names the two texts that go there on purpose.

## Capabilities

### Modified Capabilities

- `run-agent`: a message to a run carries the mark of its person, and a host reads the marks of a run.

## Impact

- `harness/src/agents/instances.ts`, a new module in `harness/src/state/`, and `harness/src/runtime/assemble.ts`. No migration.
- Additive for a host. A message from before the change has no mark.
- The local server gives the same list in its read of a run. The change `person-messages-of-a-run` of the CLI holds that part.
