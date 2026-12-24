## Why

A plan that no run names is the draft of a chat, and a chat belongs to one person. Today each person of the analysis can read, show, and start that draft by its id. A hidden revision also blocks an approved plan: another person cannot run it again, and the refusal names the draft.

## What Changes

- A plan is a draft of its chat until a run names it. Before that, only the person of the chat sees it. Each other person gets the answer of an unknown plan.
- `read_plan`, `show_plan`, `execute_analysis`, the launch, the approval, and the retry read a plan as their person sees it.
- `supersededBy` of such a read counts only a revision that the person sees. Thus a hidden draft does not replace an approved plan.
- An ad hoc plan stores its chat, and it is never a waiting plan.
- A plan with no stored chat stays visible to each person of the analysis.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `plan-reads`: who sees a plan, and the waiting plans without the ad hoc plans.
- `plan-approval`: a hidden plan is unknown, and a hidden revision replaces nothing.

## Impact

- `src/state/plans.ts`, the plan route of the CLI, one migration (a column of `cortex_plans`), `src/app/approve-plan.ts`, `src/tools/execute-analysis.ts`, `src/memory/card-builders.ts`, `src/tools/workspace/read-plan.ts`, and `src/tools/workspace/show-plan.ts`.
- Contract: `loadPlan` and `loadPlanRecord` take a necessary `viewer`: a person, or `"system"`. A host that serves a plan by its id gives the person. This breaks each caller.
