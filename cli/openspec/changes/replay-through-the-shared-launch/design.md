## Decisions

### D1. The runtime binds the launch

`CoreRuntime.launchPlanRun` runs over the same deps as `approvePlan` and `execute_analysis`. The command gives the session, the plan id, and nothing else. A bag of launch deps on the CLI runtime would be a second binding.

### D2. No list of known divergences

The list had one entry, and its cause is gone. An empty list with its matching rules is code with no use, and it invites a new exception. A trial passes, or the suite fails.
