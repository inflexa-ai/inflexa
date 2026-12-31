/**
 * purgeAnalysis — the single place that knows what an analysis's persisted
 * Postgres footprint is.
 *
 * An `analysisId` identifies the rows and the workflow ids of the analysis.
 * The workflow ledger is part of the footprint, not a follow-on — the sandbox
 * transcripts and run-event streams live there and are the dominant share of an
 * analysis's stored bytes — and it is reached through the injected
 * `WorkflowPurger` seam so the durability engine stays out of the state layer.
 *
 * The workflow ledger and the app tables use separate transactions. Each stage
 * is idempotent, so a failed purge can run again.
 *
 * The transaction of the `cortex_*` rows first locks the row of the analysis, which
 * it makes when the analysis has none. Thus it does not run beside the transaction of
 * a launch. Then it locks the runs and reads them, and it fails before its first
 * delete when the collection of the workflow ids did not find a run. The rows stay,
 * thus the next purge finds that run. A writer that ends the steps of a run, or adds
 * more than one, also locks the run first, thus the two cannot wait for each other.
 *
 * The purge finds no other work that starts after the collection, for example a chat
 * turn. A workflow of such work can stay with no row that names it. Thus the host
 * stops the work of the analysis before it purges it. This module cannot see the work
 * of a host, thus it does not enforce that.
 *
 * What it does not reach, so that absent coverage is never read as delivered:
 * scheduled operational workflows (they belong to no analysis and accumulate independently
 * of any purge), `messages` rows whose thread row is already gone (nothing attributes them
 * to an analysis), the sandbox machines and the rows of their leases (the purge can run
 * with no sandbox backend, thus it only marks each lease of the analysis `released`, and
 * the sweep of the sandbox reconciler then removes the machine and after it the row), the
 * download ledger (`cortex_downloads`: a row belongs to the key of a file, and it names the
 * analysis that made it), the words that the profile of a drive wrote, the regions of files (`cortex_file_regions`: a row belongs to a
 * project and to the key of a file, thus it stays), the provenance facts (`cortex_prov_events`: its
 * rows are the only memory of the numbers and of the event ids that the permanent log has, thus a
 * delete would give a number two times. The purge empties the content of a gap. A fact that waits
 * keeps its content, and it goes to the permanent log), the id of the analysis
 * (`cortex_purged_analyses`: a fact that the log refuses after the purge finds it, and keeps no
 * content), the old bytes of a deleted or emptied row (no query reads them, and they stay on
 * the disk at least until `VACUUM`), and workspace files on disk (the embedder owns their disposal).
 */

import { ResultAsync, errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { runEndIdOf } from "../execution/run-launcher.js";
import type { WorkflowPurger } from "../execution/workflow-purger.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { tryMutation, tryQuery, withLimitedTransaction, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { waitForMessageIdBackfill } from "../memory/message-ids.js";
import type { MemoryPort } from "../memory/port.js";
import { purgeProvEvents } from "./prov-events.js";

/**
 * The workflow lookup uses id prefixes such as `dataprofile:{analysisId}:`.
 * Excluding colons keeps the prefix of one analysis from matching workflows of another.
 */
function isPurgeableAnalysisIdShape(analysisId: string): boolean {
    if (analysisId.length === 0) return false;
    return Array.from(analysisId).every((char) => (char >= "a" && char <= "z") || (char >= "0" && char <= "9") || char === "_" || char === "-");
}

const OF_THREADS = "(SELECT thread_id FROM cortex_analysis_threads WHERE analysis_id = $1)";

/** The tables that reach their analysis only through a thread. The call parts go before the calls that name them. */
const THREAD_KEYED_DELETES: readonly { readonly op: string; readonly sql: string }[] = [
    { op: "purgeAnalysis.inboxItems", sql: `DELETE FROM cortex_inbox_items WHERE thread_id IN ${OF_THREADS}` },
    { op: "purgeAnalysis.inboxItemIds", sql: `DELETE FROM cortex_inbox_item_ids WHERE thread_id IN ${OF_THREADS}` },
    { op: "purgeAnalysis.threadWakes", sql: `DELETE FROM cortex_thread_wakes WHERE thread_id IN ${OF_THREADS}` },
    { op: "purgeAnalysis.runSubscriptions", sql: `DELETE FROM cortex_run_subscriptions WHERE thread_id IN ${OF_THREADS}` },
    { op: "purgeAnalysis.stepWatches", sql: `DELETE FROM cortex_step_watches WHERE thread_id IN ${OF_THREADS}` },
    { op: "purgeAnalysis.agentDeadLetters", sql: `DELETE FROM cortex_agent_dead_letters WHERE thread_id IN ${OF_THREADS}` },
    {
        op: "purgeAnalysis.runDecisions",
        sql: `DELETE FROM cortex_run_decisions WHERE run_id IN (SELECT run_id FROM cortex_analysis_threads WHERE analysis_id = $1 AND thread_type = 'run')`,
    },
    {
        op: "purgeAnalysis.callParts",
        sql: `DELETE FROM cortex_call_parts WHERE call_id IN (SELECT call_id FROM cortex_background_calls WHERE thread_id IN ${OF_THREADS})`,
    },
    { op: "purgeAnalysis.backgroundCalls", sql: `DELETE FROM cortex_background_calls WHERE thread_id IN ${OF_THREADS}` },
];

/**
 * The analysis-keyed statements that follow the thread/message pair, in the order
 * they run. Each one deletes, but the one of the leases, which releases them.
 *
 * `cortex_plans` carries its own statement, immediately ahead of the
 * `cortex_analysis_state` row it hangs off. The foreign key between the two
 * cascades, so on a schema that has the key the statement is redundant — but the
 * table is provisioned with `CREATE TABLE IF NOT EXISTS`, which adds no
 * constraint to a table that already exists, so a database whose `cortex_plans`
 * predates the key never acquires one. Resting on the cascade alone would make
 * the completeness of a purge contingent on a constraint being present, and would
 * silently leave the plans behind wherever it is not. The statement removes the
 * rows either way; the cascade stays a backstop behind it.
 */
const ANALYSIS_KEYED_STATEMENTS: readonly { readonly op: string; readonly sql: string }[] = [
    // The outputs are locked before their words, which is the order of a record of stored files (`unlisted-keys.ts`).
    {
        op: "purgeAnalysis.holdOutputs",
        sql: "SELECT count(*) FROM (SELECT FROM cortex_outputs WHERE analysis_id = $1 ORDER BY path FOR UPDATE) AS held",
    },
    // The notes go first, thus the delete of the outputs has no note to cascade to. A note of the analysis on the key of
    // a file has no output to go with, and a note of a profile names no analysis. A profile of a drive can replace a
    // word on a key at the same time, thus those rows are locked in the order of the keys, as each writer locks them.
    {
        op: "purgeAnalysis.fileNotesOnKeys",
        sql: `WITH held AS (
                  SELECT file_key FROM cortex_file_notes WHERE analysis_id = $1 AND file_key IS NOT NULL
                  ORDER BY file_key COLLATE "C" FOR UPDATE)
              DELETE FROM cortex_file_notes n USING held h WHERE n.file_key = h.file_key`,
    },
    { op: "purgeAnalysis.fileNotes", sql: "DELETE FROM cortex_file_notes WHERE analysis_id = $1" },
    { op: "purgeAnalysis.groupNotes", sql: "DELETE FROM cortex_group_notes WHERE owner_id = $1 AND owner_kind = 'analysis'" },
    { op: "purgeAnalysis.outputs", sql: "DELETE FROM cortex_outputs WHERE analysis_id = $1" },
    { op: "purgeAnalysis.analysisProject", sql: "DELETE FROM cortex_analysis_projects WHERE analysis_id = $1" },
    { op: "purgeAnalysis.stepExecutions", sql: "DELETE FROM cortex_step_executions WHERE analysis_id = $1" },
    {
        op: "purgeAnalysis.sandboxLeases",
        sql: "UPDATE cortex_sandbox_leases SET state = 'released', machine = NULL, last_used_at = now() WHERE analysis_id = $1 AND state <> 'released'",
    },
    { op: "purgeAnalysis.runs", sql: "DELETE FROM cortex_runs WHERE analysis_id = $1" },
    { op: "purgeAnalysis.workingMemory", sql: "DELETE FROM cortex_working_memory WHERE analysis_id = $1" },
    { op: "purgeAnalysis.asks", sql: "DELETE FROM cortex_asks WHERE analysis_id = $1" },
    { op: "purgeAnalysis.askGrants", sql: "DELETE FROM cortex_ask_grants WHERE analysis_id = $1" },
    // By its own analysis id, not through the thread rows: a kept text of a run names no thread.
    { op: "purgeAnalysis.toolOutputs", sql: "DELETE FROM cortex_tool_outputs WHERE analysis_id = $1" },
    { op: "purgeAnalysis.editIntents", sql: "DELETE FROM cortex_edit_intents WHERE analysis_id = $1" },
    { op: "purgeAnalysis.appliedMemoryEdits", sql: "DELETE FROM cortex_applied_memory_edits WHERE analysis_id = $1" },
    { op: "purgeAnalysis.pausedWork", sql: "DELETE FROM cortex_paused_work WHERE analysis_id = $1" },
    { op: "purgeAnalysis.plans", sql: "DELETE FROM cortex_plans WHERE analysis_id = $1" },
    { op: "purgeAnalysis.reportVersions", sql: "DELETE FROM cortex_report_versions WHERE analysis_id = $1" },
    { op: "purgeAnalysis.reportSessionState", sql: "DELETE FROM cortex_report_session_state WHERE analysis_id = $1" },
    { op: "purgeAnalysis.memoryEmbeddings", sql: "DELETE FROM cortex_memory_embeddings WHERE analysis_id = $1" },
    { op: "purgeAnalysis.memoryLinks", sql: "DELETE FROM cortex_memory_links WHERE analysis_id = $1" },
    { op: "purgeAnalysis.memoryEntries", sql: "DELETE FROM cortex_memory_entries WHERE analysis_id = $1" },
    { op: "purgeAnalysis.memoryWrites", sql: "DELETE FROM cortex_memory_writes WHERE analysis_id = $1" },
    { op: "purgeAnalysis.workbenchStates", sql: "DELETE FROM cortex_workbench_states WHERE analysis_id = $1" },
    { op: "purgeAnalysis.analysisState", sql: "DELETE FROM cortex_analysis_state WHERE analysis_id = $1" },
    // After the last delete that removes a report session, also through the cascade of the row of the analysis. An open edit
    // holds the row of its session, thus that delete waits for the edit, and only a later statement sees the result that it stored.
    { op: "purgeAnalysis.authoringResults", sql: "DELETE FROM cortex_authoring_results WHERE analysis_id = $1" },
];

/**
 * What one invocation reclaimed. It is a report of this call, not a claim that the
 * analysis is now empty: a re-run still reclaims whatever a failed stage left
 * behind, and rows written under a workflow the purge already deleted, which trip
 * their foreign key.
 */
export type AnalysisPurgeOutcome = {
    readonly threads: number;
    readonly messages: number;
    /**
     * How many workflows the ledger delete targeted, counted immediately before it
     * and outside any transaction, because the engine owns the delete and reports no
     * count of its own. It is not a post-delete tally: a row arriving between the
     * count and the delete is deleted without being counted.
     */
    readonly workflows: number;
};

export type AnalysisPurgeDeps = {
    readonly pool: Pool;
    /** The workflow-ledger seam. Cancellation and deletion by id, engine-agnostic. */
    readonly workflows: WorkflowPurger;
    /** Optional memory port whose `purgeAnalysis` hook reclaims external adapter storage alongside Postgres rows. */
    readonly memory?: Pick<MemoryPort, "purgeAnalysis">;
    readonly logger?: Logger;
};

export type AnalysisPurge = {
    /**
     * Remove the persisted Postgres footprint of the analysis, except what the module
     * note excludes. Absence is a normal outcome: an unknown or already-purged analysis
     * succeeds with zeroes.
     * Every failure rides the error channel — the operation never reports a purge
     * it did not achieve. The caller quiesces the analysis first (module note).
     */
    purgeAnalysis(analysisId: string): ResultAsync<AnalysisPurgeOutcome, DbError>;
};

/**
 * A refusal raised before any stage runs, so nothing is cancelled, no workflow row
 * and no `cortex_*` row is gone, and a retry answers the same way at the same cost.
 * `op` names the check that raised it.
 */
function refuse(op: string, message: string): ResultAsync<AnalysisPurgeOutcome, DbError> {
    return errAsync({ type: "mutation_failed", op, cause: new Error(message) });
}

/**
 * Lock the row of the analysis against the transaction of a launch, then lock its runs and fail for a run whose workflow
 * the purge did not collect. The engine owns the workflow rows, thus this transaction cannot delete the workflow of such a
 * run. A writer that ends the steps of a run locks the run first, thus the purge takes the runs before it deletes a step.
 *
 * An analysis with only a chat has no row, and a lock of no row stops no launch. Thus one statement makes the row or locks
 * it, and the last delete of the purge removes it. The first launch then waits where it makes that row. The update of a
 * column that is in no key locks `FOR NO KEY UPDATE`, the same as the lock of the runs. `FOR UPDATE` also stops each insert
 * with a foreign key to the analysis or to a run, and such a transaction can hold a row that the purge deletes.
 *
 * `withLimitedTransaction` is `READ COMMITTED`, thus the read of the runs sees the launch that the lock waited for. A transaction of a dead
 * connection, or launches that overlap without a break, can hold a lock, thus its limit for a lock wait holds here too. A
 * seed or a start of a step waits for the locks of the purge, thus the server must end the session of a lost purge.
 */
function excludeLaunches(client: TransactionQuerier, analysisId: string, collected: string[]): ResultAsync<void, DbError> {
    return tryQuery("purgeAnalysis.analysisLock", async () => {
        await client.query({
            text: `INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at) VALUES ($1, 'active', $2, $2)
                   ON CONFLICT (analysis_id) DO UPDATE SET status = cortex_analysis_state.status`,
            values: [analysisId, new Date().toISOString()],
        });
        const { rows } = await client.query<{ run_id: string }>({
            text: "SELECT run_id FROM cortex_runs WHERE analysis_id = $1 ORDER BY run_id FOR NO KEY UPDATE",
            values: [analysisId],
        });
        const known = new Set(collected);
        return rows.find((row) => !known.has(row.run_id))?.run_id;
    }).andThen((lateRunId) =>
        lateRunId === undefined
            ? okAsync(undefined)
            : errAsync<undefined, DbError>({
                  type: "mutation_failed",
                  op: "purgeAnalysis.lateRun",
                  cause: new Error(`purge-analysis: run "${lateRunId}" started during the purge, purge the analysis again`),
              }),
    );
}

/** Run one statement on the transaction's client and report how many rows it changed. */
function runStatement(client: TransactionQuerier, op: string, text: string, analysisId: string): ResultAsync<number, DbError> {
    return tryMutation(op, async () => {
        const { rowCount } = await client.query({ text, values: [analysisId] });
        return rowCount ?? 0;
    });
}

export function createAnalysisPurge({ pool, workflows, memory, logger: injected }: AnalysisPurgeDeps): AnalysisPurge {
    const logger = (injected ?? createNoopLogger()).named("purge-analysis");

    /**
     * Every workflow id the analysis can still be traced to, read while the rows
     * that record them are all still on disk. `cortex_runs.run_id` IS the parent
     * workflow id, and those rows together with the `dataprofile:{analysisId}:` and the
     * `sandboxlease:{analysisId}:` id namespaces are the ONLY mapping from an analysis to its
     * workflows. The workflow that ends a paused run for its retry has an id from the run id. A method of a lease is no descendant of its consumer, thus only its namespace
     * reaches it. A delete
     * of `cortex_runs` that lands before this read completes strands the largest
     * part of the footprint permanently out of reach.
     */
    const collectWorkflowIds = (analysisId: string): ResultAsync<string[], DbError> =>
        tryQuery("purgeAnalysis.runWorkflowIds", async () => {
            const { rows } = await pool.query<{ run_id: string }>({
                text: "SELECT run_id FROM cortex_runs WHERE analysis_id = $1",
                values: [analysisId],
            });
            return rows.map((row) => row.run_id);
        }).andThen((runIds) =>
            workflows.findByIdPrefix(`dataprofile:${analysisId}:`).andThen((profileIds) =>
                workflows.findByIdPrefix(`sandboxlease:${analysisId}:`).map((leaseIds) => {
                    logger.debug("collected workflow identity", {
                        analysisId,
                        runs: runIds.length,
                        dataProfiles: profileIds.length,
                        sandboxLeases: leaseIds.length,
                    });
                    // The id sources cannot overlap, but collapsing duplicates keeps a
                    // repeated id out of the reclaimed count regardless.
                    return [...new Set([...runIds, ...runIds.map(runEndIdOf), ...profileIds, ...leaseIds])];
                }),
            ),
        );

    /**
     * One transaction for the whole `cortex_*` stage, so a mid-stage failure leaves
     * no half-deleted analysis behind.
     */
    const deleteCortexRows = (analysisId: string, collected: string[]): ResultAsync<{ readonly threads: number; readonly messages: number }, DbError> =>
        withLimitedTransaction(pool, "purgeAnalysis.cortexRows", (client) =>
            // `messages` has no `analysis_id` column and no foreign key: the only
            // route from an analysis to its messages is a join through its thread
            // rows. So the messages go first and the thread rows that name them go
            // second — reversed, the messages become unattributable and unreachable
            // by any later reclamation. No `deleted_at` filter on either: an archived
            // thread is still the analysis's, and a purge takes it too.
            excludeLaunches(client, analysisId, collected)
                .andThen(() => waitForMessageIdBackfill(client, "purgeAnalysis.cortexRows"))
                .andThen(() =>
                    runStatement(
                        client,
                        "purgeAnalysis.messages",
                        `DELETE FROM messages
                 WHERE thread_id IN (SELECT thread_id FROM cortex_analysis_threads WHERE analysis_id = $1)`,
                        analysisId,
                    ),
                )
                .andThen((messages) =>
                    runStatement(
                        client,
                        "purgeAnalysis.messageIds",
                        `DELETE FROM cortex_message_ids
                 WHERE thread_id IN (SELECT thread_id FROM cortex_analysis_threads WHERE analysis_id = $1)`,
                        analysisId,
                    ).map(() => messages),
                )
                .andThen((messages) =>
                    runStatement(
                        client,
                        "purgeAnalysis.turnRecords",
                        `DELETE FROM cortex_thread_turns
                 WHERE thread_id IN (SELECT thread_id FROM cortex_analysis_threads WHERE analysis_id = $1)`,
                        analysisId,
                    ).map(() => messages),
                )
                .andThen((messages) =>
                    THREAD_KEYED_DELETES.reduce<ResultAsync<void, DbError>>(
                        (stage, { op, sql }) => stage.andThen(() => runStatement(client, op, sql, analysisId).map(() => undefined)),
                        okAsync(undefined),
                    ).map(() => messages),
                )
                .andThen((messages) =>
                    runStatement(client, "purgeAnalysis.threads", "DELETE FROM cortex_analysis_threads WHERE analysis_id = $1", analysisId).map((threads) => ({
                        threads,
                        messages,
                    })),
                )
                // Folded so the first failure short-circuits the rest. Submitting them
                // together would not: the transaction is aborted the moment one raises,
                // every statement behind it comes back `25P02`, and the `op` naming the
                // delete that actually broke is buried under theirs.
                .andThen((counts) =>
                    ANALYSIS_KEYED_STATEMENTS.reduce<ResultAsync<void, DbError>>(
                        (stage, { op, sql }) => stage.andThen(() => runStatement(client, op, sql, analysisId).map(() => undefined)),
                        okAsync(undefined),
                    ).map(() => counts),
                )
                .andThen((counts) => purgeProvEvents(client, analysisId).map(() => counts)),
        );

    const purgeAnalysis = (analysisId: string): ResultAsync<AnalysisPurgeOutcome, DbError> => {
        if (!isPurgeableAnalysisIdShape(analysisId)) {
            return refuse("purgeAnalysis.analysisId", `purge-analysis: refusing unpurgeable analysis id "${analysisId}"`);
        }
        return (
            collectWorkflowIds(analysisId)
                // Cancel before delete. Removing the status row of a running workflow
                // does not stop the executor running it, and that executor goes on
                // writing rows behind the delete — re-materializing exactly the orphans
                // the purge exists to remove. A failed cancel leaves that risk in place,
                // so it ends the purge rather than being absorbed into a completeness
                // claim the operation can no longer make.
                .andThen((ids) => workflows.cancel(ids).map(() => ids))
                // Workflow rows go before the `cortex_*` ledger that names them: a failure
                // here leaves the id mapping on disk and a retry finds it, whereas the
                // reverse order turns one transient failure into a permanent orphan.
                // Descendants are included because a run's child step workflows carry the
                // sandbox transcripts and are reachable only through their parent.
                .andThen((ids) => workflows.deleteWorkflows(ids, true).map((workflowsTargeted) => ({ ids, workflowsTargeted })))
                .andThen(({ ids, workflowsTargeted }) => deleteCortexRows(analysisId, ids).map((counts) => ({ ...counts, workflows: workflowsTargeted })))
                .andThen((outcome) => {
                    if (memory?.purgeAnalysis === undefined) return okAsync(outcome);
                    return memory
                        .purgeAnalysis(analysisId)
                        .map(() => outcome)
                        .mapErr((fault): DbError =>
                            fault.type === "memory_access_denied"
                                ? { type: "mutation_failed", op: "purgeAnalysis.memoryAdapter", cause: new Error(fault.reason) }
                                : fault,
                        );
                })
                .map((outcome) => {
                    logger.info("purged analysis", { analysisId, ...outcome });
                    return outcome;
                })
        );
    };

    return { purgeAnalysis };
}
