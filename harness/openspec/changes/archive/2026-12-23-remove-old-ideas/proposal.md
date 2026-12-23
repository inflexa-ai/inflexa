# Proposal

## Why

A person cannot delete a conversation: a conversation is a part of its analysis. No product calls the code that archives, restores, or purges one thread. The text for the agents still names ideas that are gone. The conversation prompt tells a person to add data "as an input", and the skills send an agent to a "reference inventory" that no tool gives.

## What Changes

- **BREAKING** `ThreadStore` loses `archiveThread`, `unarchiveThread`, and `purgeThread`, and `listThreads` loses `includeArchived`. A listing gives live threads only.
- The index of the kept tool outputs on `thread_id` goes, because only the thread purge used it.
- An archived row from before stays hidden. Each read that treats it as absent stays, and `Thread` keeps `deletedAt`.
- The local server loses the query value `includeArchived` and the field `archivedAt` of a thread.
- The prompts of the conversation agent and of the planner speak of the files of the project, not of inputs.
- The skills name reference data by its content. They name no inventory, no default install, and no opt-in download.
- **BREAKING** The search types `input`, `input-group`, and `input-dimension` become `project-file`, `project-file-group`, and `dimension`.
- The refusal of a write into `data/inputs/` stays, because an analysis from an earlier version can still hold its old inputs there.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `harness-thread-store`: no archive, no restore, no purge of one thread, and a listing of live threads.
- `harness-thread-history`: the deletes that wait for the backfill.
- `postgres-storage-backend`: the tool output table has no index on the thread.
- `workspace-layout`: the tree of a new analysis has no staged inputs, and who removes the pages of a report session.
- `report-session-spawn`: the thread and its seed land together, as the code does it.
- `project-downloads`: how the prompts and the skills name data.
- `data-profile-init`: the names of the search types.

## Impact

- Harness: `memory/thread-store.ts`, one migration, `prompts/conversation.ts`, `prompts/planner.ts`, `state/file-search.ts`, `tools/workspace/workspace-search.ts`, and `skills/`.
- Local server and TUI: the thread list route, its client, and its types. The API version goes up by one.
- A cloud host: its product code calls none of the removed functions. Its tests archive a thread through the store, and they must set `deleted_at` in their fixture.
- The web clients read neither `archivedAt` of a thread nor the three search types as a rule. One gallery fixture shows `input-dimension`.
