/**
 * The mandate of a thread: the credential reference of a managed host for the turns of a thread, with its expiry, its
 * organization, and its subject. The harness stores it for the host, and no code of the harness acts on it.
 * oss-core-managed-ok: thread-mandate ledger
 * (nullable; OSS leaves null)
 */

import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import type { Querier } from "./db.js";

// oss-core-managed-ok: thread-mandate ledger (nullable; OSS leaves null)
export type ThreadMandate = { readonly mandateId: string; readonly expiresAt: Date; readonly orgId: string; readonly subject: string };

const ThreadMandateRowSchema = z.object({
    thread_mandate_id: z.string().nullable(), // oss-core-managed-ok: thread-mandate ledger
    thread_mandate_expires_at: z.date().nullable(),
    thread_mandate_org_id: z.string().nullable(),
    thread_mandate_subject: z.string().nullable(),
});

/** Set the mandate of a thread. A thread with no row changes nothing. */
export function setThreadMandate(pool: Querier, threadId: string, mandate: ThreadMandate): ResultAsync<void, DbError> {
    // oss-core-managed-ok: thread-mandate ledger op label
    return tryMutation("threads.setThreadMandate", () =>
        pool.query(
            `UPDATE cortex_analysis_threads
                SET thread_mandate_id = $2, thread_mandate_expires_at = $3, thread_mandate_org_id = $4, thread_mandate_subject = $5
              WHERE thread_id = $1`, // oss-core-managed-ok: thread-mandate ledger
            [threadId, mandate.mandateId, mandate.expiresAt, mandate.orgId, mandate.subject],
        ),
    ).map(() => undefined);
}

/** The mandate of a thread. `null` for a thread with no row or with no complete mandate. */
export function readThreadMandate(pool: Querier, threadId: string): ResultAsync<ThreadMandate | null, DbError> {
    // oss-core-managed-ok: thread-mandate ledger op label
    return tryQuery("threads.readThreadMandate", async () => {
        const { rows } = await pool.query(
            `SELECT thread_mandate_id, thread_mandate_expires_at, thread_mandate_org_id, thread_mandate_subject
               FROM cortex_analysis_threads WHERE thread_id = $1`, // oss-core-managed-ok: thread-mandate ledger
            [threadId],
        );
        if (rows[0] === undefined) return null;
        const row = ThreadMandateRowSchema.parse(rows[0]);
        if (
            row.thread_mandate_id === null ||
            row.thread_mandate_expires_at === null ||
            row.thread_mandate_org_id === null ||
            row.thread_mandate_subject === null
        ) {
            return null;
        }
        return {
            mandateId: row.thread_mandate_id,
            expiresAt: row.thread_mandate_expires_at,
            orgId: row.thread_mandate_org_id,
            subject: row.thread_mandate_subject,
        };
    });
}
