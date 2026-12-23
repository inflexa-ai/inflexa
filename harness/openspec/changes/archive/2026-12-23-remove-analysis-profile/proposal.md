# Proposal

## Why

The harness has two data profiles. One belongs to an analysis and covers the files that a host copied into `data/inputs/`. The other belongs to an index root and covers the files that the host lists. An analysis reads its files from the index roots of its project, thus the first profile has no new input. No embedder of this release starts it. It still costs a ledger with claims and compensations, a second branch in each reader, a stop, a pause for a person, an inbox item, and an activity stream.

## What Changes

- **BREAKING** The profile of an analysis goes: its workflow, its trigger, its retry, its stop, its reconcile, and its ledger columns on `cortex_analysis_state`. The profile of an index root is the only data profile.
- **BREAKING** Each reader (the planner, the seed of a step, the run agent, `inspect_data_profile`) reads the profiles of the index roots of the view, and nothing else.
- **BREAKING** `CoreRuntime.work` holds turns, runs, and background calls. An index root profile belongs to no analysis, and no person stops or resumes it.
- **BREAKING** The inbox kind `profile.ended`, the notice `notifyDataProfileSettled`, and the count of the seeded files of an analysis go with it.
- The activity stream of a profile goes. Its only reader followed the profile of an analysis. The pause parts and the lease parts of the workflow stay.
- The rules that both profiles share (the absorb, the accounting, the input signature) move to the specs of the profile that stays.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `data-profile-rerun`, `data-profile-observation`: removed. The rules that stay true move to `index-root-data-profile`.
- `data-profile-init`: the body, the submission, and the stored form stay. The trigger, the gate, the stop, and the person of the analysis profile go.
- `index-root-data-profile`: the only profile, with the absorb, the accounting, and the signature.
- `work-pause`: the work surface has no profile.
- `run-events`: no item for the end of a profile.
- `run-event-stream`: the profile reports no activity.
- `run-observation-seam`: no settle notice.
- `cortex-state-layer`: the columns of the analysis row.

## Impact

- Harness: `tasks/data-profile.ts`, `tasks/data-profile-activity.ts`, `state/data-profile.ts`, `app/session-profiles.ts`, `app/work.ts`, `state/active-work.ts`, the planner, `inspect_data_profile`, the assembly, one migration.
- Evals: the cases of the profiler profile an index root.
- CLI: the readers of the profile of an analysis go (a change of its own in `cli/openspec`).
- A managed host, in the same release: its routes and its reconcile for the profile of an analysis, its staging into `data/inputs/`, and the profile fields of its answers.
- A stored profile of an analysis is lost. The profile of the index root replaces it.
