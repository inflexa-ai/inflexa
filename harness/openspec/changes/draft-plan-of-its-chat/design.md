## Context

`cortex_plans.thread_id` holds the chat of a plan of a planner. The reads by id compare only the analysis. Refer to `proposal.md` for the reason.

## Goals / Non-Goals

**Goals:** one rule in one place for each read of a plan for a person.

**Non-Goals:** the page of the plans of an analysis (`queryPlanPage`), which a host filters. The reads of the plan of a run, which each person of the analysis sees.

## Decisions

1. **The rule is one SQL condition.** A person sees a plan when it has no chat, when the chat belongs to the person, or when a run of the analysis names it. The same text filters the plan row and the rows of its revisions. A check in each tool was rejected: it needs a second read, and one tool can miss it.
2. **Each read names its viewer.** `viewer` is a person or `"system"`, and it has no default. An optional parameter was rejected: a caller that forgets it reads each draft. The system reads the plan of a run (the methods of a run, the pin of a report, the run card, and the titles of the runs) and the ad hoc plan of its own call.
3. **A hidden plan is an unknown plan.** The answer does not say that the plan exists. No new refusal is necessary.
4. **A run approves a plan.** The row of a run commits with the start of its workflow. A launch that fails leaves no run, thus the plan stays a draft.
5. **A column marks an ad hoc plan.** It has a chat now, and no person approves it, thus the waiting plans leave it out. A mark in the document was rejected: the read of the waiting plans reads a document only for its page.
6. **A planner has no gap.** It revises only the plan of its own last report, thus no caller names a plan of another chat. It gives its person, as each read does.
7. **An archived chat keeps its person.** The archive ends the wait, and it gives the draft to nobody.

## Risks / Trade-offs

- [A plan from before the chat column has no chat] → It stays visible, as today.
- [A person revises a visible plan of another person] → The revision is the draft of the own chat, thus it hides from the other person until it runs.

## Migration Plan

The column has a constant default, thus the migration changes only the catalog. Each stored plan with a chat came from a planner, thus the default is correct for it.
