# Proposal

## Why

A plan that waits for an approval shows only in its chat. No read gives the waiting plans of a person, because a stored plan does not name its chat. The timeline of an analysis does not say when a person approved a plan, when a run stopped and waited for a person, or which file a chat wrote. The approval is only in a chat message, and the row of a pause goes away when the pause ends.

## What Changes

- A stored plan names its chat. The planner writes the thread that asked for the plan.
- A read gives the waiting plans of one person for a list of analyses, in pages with a cursor, in one statement. A plan waits when it has no run, no newer plan replaced it, its chat is live and belongs to the person, and the chat had a message in the last 14 days.
- The row of a run keeps the time at which a person approved its plan.
- A run that starts to wait for a person leaves a record that stays after the pause. Steps that pause together leave one record.
- The item of a file that a session wrote keeps the thread of its first write, next to the time of that write.
- The timeline gets the kinds `planApproved`, `runPaused`, and `fileWritten`. **BREAKING** for a client that closes the list of the kinds and asks for each kind.

A plan, an approval, a pause, and a file of a chat from before the change stay as they are: no migration fills their new values.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `plan-reads`: a stored plan names its chat, and a read gives the waiting plans.
- `plan-approval`: the row of the run keeps the time of the approval.
- `work-pause`: a run that starts to wait for a person leaves a record.
- `session-file-sync`: the item of a session file keeps the thread of its first write.
- `analysis-timeline`: three new kinds.
- `analysis-purge`: the purge removes the records of the pauses, with the rows of their runs.

## Impact

- **Database:** one migration adds `cortex_plans.thread_id`, `cortex_runs.approved_at`, `cortex_items.first_thread_id`, and the table `cortex_run_pauses`. It changes no stored row.
- **Code:** `state/plans.ts`, `state/runs.ts`, `state/paused-work.ts`, `state/items.ts`, `state/timeline.ts`, `tools/research/generate-plan.ts`, `tools/execute-analysis.ts`, and `index.ts`.
- **Embedders:** the local API of the CLI gives the new kinds, thus its version rises. This is the change `timeline-kinds` of the CLI.
