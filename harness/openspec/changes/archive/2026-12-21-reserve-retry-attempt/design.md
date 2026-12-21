## Context

The run ledger reserves the active slot before authorization and dispatch. DBOS uses the run ID as its workflow ID, thus a dispatch of the same run starts one workflow. A run row can exist before DBOS sees it, and an active slot becomes free when its run ends. The boot repair fails a `running` run with no workflow after `ORPHANED_RUN_GRACE_MS`.

## Decisions

- Store the attempt ID with the organization, the project, the source run, and the requested thread, in the reservation transaction of its run. The run row holds the analysis and the user. A replay compares all of them, including the omission of a thread. The saved source run keeps the binding when the run lineage changes.
- A workflow row of the run, a recorded start, or a run status other than `running` or `failed` is a start. A matching replay returns that run and writes nothing. It checks no live thread, because the binding already matched the caller and the request. It moves no file index, because the project of an old request can be older than a later move.
- A reserved run with no workflow that is `running` inside the repair grace has a live dispatcher. A matching replay returns `retry_attempt_pending` before any preflight work. The claim is the `started_at` of the run, thus the boot repair needs no change and uses the same bound.
- A reserved run with no workflow that is `failed`, or `running` past the grace, is not started. A matching replay reopens it under the plan lock, authorizes the current request, and dispatches it with the same workflow ID. The reopen keeps the saved thread and subscription when the thread still has the analysis and the user of the run, also when it is archived. Otherwise the reopen removes the thread from the run and deletes its subscription, because a purged thread ID can name a thread of another user.
- Each reservation and each reopen writes a new dispatch token. A dispatcher fails its run after an authorization refusal only while it holds the current token. Thus a dispatcher past the grace cannot fail a run that a reopen gave to a newer dispatch.
- The launcher can throw after DBOS committed the workflow. A retry then keeps its run and its mandate, and returns `retry_attempt_pending`. A replay resolves the start by the workflow ID, or reopens the run after the grace.
- An authorization refusal fails the run, and no refusal is stored. Thus an unknown authorization outcome never becomes permanent.
- Hold no lock and no connection across host calls.

## Risks / Trade-offs

- A dispatcher that stops after its reservation, or whose start is ambiguous, blocks a replay for up to the repair grace. The replay gets `retry_attempt_pending`.
- A dispatcher slower than the repair grace can overlap with a reopen. The workflow ID still gives one workflow and one charge, and the token stops its failure write. The host writes the mandate reference of the run after each authorization, thus the reference can name the unused mandate.
- An ambiguous start whose workflow did not start keeps an unused mandate until its replay or its expiry.
- A reopen locks the run, then the thread. An analysis purge deletes threads before runs. Postgres detects such a deadlock and aborts one transaction, and a replay recovers.
- A client keeps the attempt ID until it gets a final result. The host checks execute access before every replay.
- The active-plan constraint still applies between distinct attempts. A replay of a started attempt returns its run even when another run holds the slot.

## Migration Plan

Add the attempt table with no backfill. The foreign key takes `SHARE ROW EXCLUSIVE` on `cortex_runs` until the migrator commits. With 6 concurrent writers, the migration took 13 to 159 ms, and the insert p99 was 10.3 ms. An open writer transaction can hold the migration up to the 5 s lock timeout of the migrator. Ship the Harness before the HTTP host adopts its required input.
