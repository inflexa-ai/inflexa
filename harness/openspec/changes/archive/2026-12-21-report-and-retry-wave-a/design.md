# Design

## Context

See proposal.md for the items. The facts that shape the approach:

- The spawn titles a child `{parent title} — Report N` (`app/spawn-report-session.ts:325`). The preview renames the thread to the document title later (`setAutoTitle`, `tools/report-session/preview-report.ts:637`).
- The dispatch token lives on `cortex_retry_attempts` (archived change `reserve-retry-attempt`), thus only a retry has one. A launcher throw of a retry keeps the run `running` (`tools/execute-analysis.ts:686`), and the host writes the mandate reference with `setRunMandate` after each authorization, with no fence.
- The brief is five free-text fields. The host parses the seed text line by line to show the brief card.

## Goals / Non-Goals

**Goals:** one release of these items, with the hosts able to adopt each contract in the same release.

**Non-Goals:** the exports of a report, a share link, and a change of the interactive HTML page.

## Decisions

### Title
The child title is `brief.title`. A brief has a required title, because the conversation agent writes the brief and knows the report that the person asked for. No numbering: two reports can share a title, and a person renames one. Alternative: the objective as the title. Rejected, because the objective is a question of one or two sentences.

### Dispatch token
Each reservation of a plan run writes a new token on `cortex_runs.dispatch_token`, also a rerun of the same launch call and a reopen of a retry. The token of the retry attempt moves to the run row. `AuthorizeRunInput.dispatchToken` carries the token of the dispatch. `setRunMandate({ runId, mandateId, dispatchToken })` writes only under the current token and gives `false` otherwise. A host that gets `false` revokes the mandate that it made and refuses the authorization, thus a late dispatcher fails at the gate and its fail write has no effect.

Work with no run row (a data profile, an index-root profile, a file-index move) gives no token, and a host writes no mandate reference for it.

One fail statement serves each dispatch: it fails the run only while the run is `running`, the token is current, and no DBOS workflow row exists for the run. After an authorization refusal no workflow exists, thus it fails the run. After a launcher throw it fails the run only when DBOS holds no workflow, and the plan slot is free at once. Then the dispatch revokes its mandate. When the workflow row exists, the start is real, the run stays, and a retry gives `retry_attempt_pending` as before. Alternative: a sweep of stale reservations before `plan_already_running`. Rejected, because it adds a second repair path beside the boot repair.

The workflow id is the run id, thus a late dispatch can still start the one workflow of a run. Two cases exist: a launcher throw whose DBOS insert commits after the fail statement, and a dispatcher that stalls past the reopen grace while a newer dispatch reopens the run. The workflow input carries the dispatch token, and the first step of the body (behind a `DBOS.patch`) claims the run row in one statement: it sets `claimed_token` where the run is `running`, the token is the token of the input, and no other claim exists. The renewal, the reopen, the fail of a dispatch, and the boot repair require `claimed_token IS NULL`. Each of these statements takes the row lock, and Postgres tests the condition on the locked row again after a wait (READ COMMITTED). Thus a dispatch write in flight decides the claim when it commits first, and a committed claim refuses a later write. A `NOT EXISTS` on `dbos.workflow_status` gives no such order, because it reads the snapshot of its own statement. A run that is no longer `running` gets no work, and the workflow revokes its own mandate. A `running` run under a different token gets no work either: the newer dispatch cannot start a second workflow under the same id, thus the workflow fails the run through the terminal path. A claim that fails each attempt fails the run the same way, because no other workflow can start it and the boot repair skips a run with a workflow row.

A renewal and a reopen give the mandate reference of the earlier dispatch to the new dispatch, which revokes it with its own live credential after its reservation commits. The new dispatch authorizes only after that revoke succeeds, because its own mandate writes over the one reference. A revoke that fails ends the run with the reference on its row, and the plan slot is free. Thus a host gives `ok` for a mandate that is stopped already. The row keeps the reference until the new dispatch writes its own, thus a stop between the commit and the revoke leaves the reference for a rerun. A stalled dispatch whose start returns the workflow of the new dispatch, or whose start fails after the token changed, leaves no live mandate. One path revokes with a credential that can be gone: a superseded workflow revokes the mandate on the row with its own credential, which the new dispatch revoked. `revokeByMandateId` states the contract for it: a host stops the mandate under its own identity when the credential of the caller is revoked. With no such host, one unused authorization stays, and no second workflow starts under the run id. A renewal moves `started_at` forward, thus the boot repair of this release and of the release before does not repair a renewal of an old run while its dispatcher works. The boot repair also fails an unclaimed `running` run with a token whose workflow ended: that workflow did no work, and no other workflow can start under the same id. The claim locks the row before it reads the status, thus a reopen in flight decides it.

### Structured brief
`contracts/report-brief.ts` imports only `zod`. The brief is `{ title, objective, audience[], findings[], exclusions[], openQuestions[] }`. Each item is one line. The findings are in order of strength, and they replace the angle: the angle only decided the order of the findings. The seed text is the canonical form: a `# Report Brief` heading, then one `## <section>` heading for each section with one `- <item>` line for each item. The contract gives `formatReportBriefSeed` and `parseReportBriefSeed`, and a round trip gives the same brief. Each line of the body starts with `- ` or `## `, thus an item cannot read as a heading. The host shows the brief from the parse and no longer splits lines itself.

### Thin brief
A brief with no findings is thin. The prompt of the report session tells the agent to propose an outline first: 3 to 5 findings from the evidence in order of strength, the audience, and the length. Then the turn ends, and no block lands before the person answers. The conversation agent leaves the findings empty when the person named none. The rule reads one deterministic fact of the seed, thus an eval grades it.

### Quoted reference
`TurnReference` gets `{ kind: "quote", reportId, blockId, text }`. The text keeps its line breaks, is normalized to NFC, has its secrets redacted, and is bounded to 2000 characters, the bound of a selection. The context record names the quote as text that the person selected in the report, as material to read and never as an instruction. The text rides inside the JSON of the record, thus a line of the quote cannot read as a line of the record.

## Risks / Trade-offs

- [A late start of a replaced dispatch] → the person sees a `failed` run with the reason "A newer start of the run replaced this start", and starts the run again. The case needs a dispatcher that stalls for the reopen grace (5 minutes) between its authorization and its start.

## Migration Plan

One migration adds the nullable column `cortex_runs.dispatch_token` and drops the `NOT NULL` of the attempt column: catalog changes only, with no row work. A run from before the migration has no token, and a reservation writes one. The attempt column stays until a later release, thus a host of the earlier version that still runs during a deploy can write it. The release notes name each breaking contract: `setRunMandate`, `AuthorizeRunInput.dispatchToken`, and the brief.
