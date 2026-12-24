## Context

Each workflow that waits writes a row in `cortex_paused_work` with `user_id`. For a turn and its sub-agents, it is the user of the turn. For a run, a step, a lease, and the synthesis, it is the `identity.user` of the run session.

## Goals / Non-Goals

**Goals:** one rule for the resume of each kind of work.

**Non-Goals:** the person of a hold or of a stop does not change.

## Decisions

- The resume compares the user id of each row with the user of the session. It reads no thread and no run session, because each writer sets the same user there. One comparison replaces the branch for a run.
- Each row must match, and not only the first one. Thus a work with one row of another person is refused.
- A row with no user id is refused, as it was for a run.
- The check comes before the renewal of the run credential and before the credential of the thread changes.

## Risks / Trade-offs

- A colleague can no longer continue the paused chat of a person who is away. They can still stop it.
