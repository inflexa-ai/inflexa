# Spec Delta

## ADDED Requirements

### Requirement: A hard stop in the launch window does not lose the run

A plan replay MUST reserve its run with a dispatch token, and it MUST pass that token to the authorization, to the workflow input, and to the launch. Thus the harness keeps a launch intent until the workflow exists, and the next boot of the runtime starts the run under its original id.

#### Scenario: The process stops between the authorization and the workflow start

- **GIVEN** a plan replay whose process stops with `SIGKILL` after the launch intent and before the workflow row
- **WHEN** the runtime boots again
- **THEN** the run reaches `completed` under its original run id, with the provenance document of an uninterrupted run

## MODIFIED Requirements

### Requirement: Trigger semantics match the harness's own plan-execution flow

The launch MUST obey the same sequence that the harness's `executePlan` tool does. It MUST use the harness's exported state functions and its run launcher.

The sequence has these steps:

1. Look for an active run of the same plan, to dedup against it. The partial-unique index is the race backstop, and a dedup collision resolves to the winner's run.
2. Reserve the run row with a new dispatch token, before the authorization.
3. Authorize through the local run authorizer.
4. Build the workflow input from the plan. This is the per-step plan-step data, plus the agent, resource, and timeout maps, plus the plan summary from the title or the narrative. The harness composes each step's seed at dispatch, so the cli passes the step data and never a rendered prompt.
5. Launch, with the workflow id equal to the run id.

If the authorization fails, the command MUST mark the reserved row failed. If the launch fails, the command MUST mark the row failed only while the run holds the dispatch token of this launch and has no workflow, and then it MUST revoke the authorization. If the launcher refuses the launch, the run is not of this launch any more, thus the command changes no row and MUST revoke the authorization. In each other case the workflow can exist, thus the command MUST keep the authorization. Thus a retry can run again, and a run that started keeps its credential.

#### Scenario: Active run dedups instead of double-launching

- **WHEN** a launch is requested while a run for the same analysis and plan id is active
- **THEN** the command reports the existing run (id and status) and does not authorize or launch a second workflow

#### Scenario: Launch failure releases the dedup slot

- **WHEN** the workflow dispatch fails after the run row was reserved
- **THEN** the row is marked failed and a subsequent invocation can launch fresh

#### Scenario: The start throws and the run cannot be failed

- **WHEN** the workflow start throws and the run is not failed, because its workflow exists or because the ledger does not answer
- **THEN** the command reports the failed launch and revokes nothing

#### Scenario: The launcher refuses the launch

- **WHEN** the launcher refuses the launch, because the run is not `running` or holds a different dispatch token
- **THEN** the command reports the failed launch and revokes the authorization
