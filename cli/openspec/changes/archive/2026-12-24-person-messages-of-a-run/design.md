## Context

The harness gives `CoreRuntime.runs.personMessagesOf(runId)`. The route of a run already reads the run, its steps, and its plan.

## Decisions

1. **A field of the run, not a route.** The page that shows the marks already reads the run, and the list is short.
2. **A failed read fails the route.** An empty list says "no person sent a message", which would be false. The read of the steps has the same rule.
