# Proposal

## Why

A person pins a finding for a project, and the agent of the next analysis does not know it. Thus it starts without what the team marked as important.

## What Changes

- A host can give the pinned findings of a project to the harness, with the new optional gate `listPinnedFindings`.
- Each turn of a conversation gets one context record with these findings, when the list changed.
- The memory gives findings by their ids, for many analyses in one query.

## Decisions

- **The host gives ids only.** The pins are data of the host, and the text and the state of a finding are data of the harness. A text of the host can be old.
- **The view of the session decides the rights.** A pin of an analysis that `resolveProjectView` does not give is dropped, as for each file of it.
- **The chat agent only.** It writes the brief of the planner and of a run. A step has one task, and the evidence of a report is frozen.
- **30 findings at most.** A project can have 200 pins, but each conversation carries the record.
- **A failure keeps the last list.** The list orients the agent, thus it never stops a turn.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `chat-turn`: the record `pinned-findings`.
- `host-hooks`: the gate `listPinnedFindings`.
- `memory-module`: the view `findings`.

## Impact

- `harness/src/workspace/pinned-findings.ts`, `harness/src/app/`, `harness/src/memory/`, `harness/src/runtime/assemble.ts`, `harness/src/prompts/conversation.ts`.
- Additive for an embedder: a host with no gate has no change. A custom `MemoryPort` must serve the view `findings` when its host binds the gate.
- No migration.
