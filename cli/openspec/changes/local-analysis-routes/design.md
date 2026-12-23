# Design

## Decisions

**The wire types are the types of the harness.** `api/evidence.ts` and `api/timeline.ts` name them with type-only imports, as `api/runs.ts` does for `RunDecision`. A second form would need a map for each field and gives nothing.

**The retry answers as the approval of a plan answers.** The two share the refusals of a launch, thus they share the function that maps them. The refusals that only a retry has are 409 `conflict` with a `details.reason`, as in the managed host.

**The retry holds the project lock, and it does not wait for the chat turn.** The lock keeps the project of the analysis the same from its read to the start of the run. The approval refuses while a turn runs, because it writes a record into the thread. A retry writes nothing into the thread.

**The path is `run/:runId/retry`.** The spec of the server fixes `run/:runId` for one run.

**No route for the goal or for the state of the runs.** The digest carries the goal, and `GET /api/v1/analyses` carries the latest run of each analysis.

## Risks

- The evidence read has no total bound for goals, constraints, and decisions. The size follows what the agent wrote into the log. The bound belongs to the memory of the harness.
