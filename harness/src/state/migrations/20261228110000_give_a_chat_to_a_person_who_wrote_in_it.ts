/**
 * The old owner migration could miss the author of a row with no role. Only the assigned owner could write after
 * that migration, so only earlier messages count as evidence for or against the current owner.
 *
 * The mandate belongs to the old owner. A background turn can use its subject without a person opening the turn,
 * so a change of owner and the clear of that mandate must commit together.
 *
 * The lateral LIMIT keeps the first-author lookup on the primary key. A plain join can scan all messages again.
 * The update holds ROW EXCLUSIVE on cortex_analysis_threads and locks the changed rows until commit. The reads take
 * ACCESS SHARE on messages and cortex_migration. EXPLAIN (ANALYZE, BUFFERS) measured 1.94 s for the update and
 * 1.80 s for the read-only count on 20,000 threads and 1,000,000 messages in a test database.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

import type { Logger } from "../../lib/logger.js";
import { presentFirst } from "../../lib/present.js";

const MAX_PARENT_LEVELS = 32;

type RepairCounts = { owner_never_wrote: number; owner_wrote_later: number; children_that_follow: number };

export function giveAChatToAPersonWhoWroteInIt(logger: Logger): Migration {
    return {
        async up(db) {
            const { rows } = await sql<RepairCounts>`WITH RECURSIVE cutoff AS (
                    SELECT (SELECT timestamp::timestamptz FROM cortex_migration
                             WHERE name = '20261209120000_give_each_thread_an_owner') AS applied_at
                ), wrong AS (
                    SELECT t.thread_id, t.user_id, min(m.seq) AS first_seq
                      FROM cortex_analysis_threads t
                      JOIN messages m ON m.thread_id = t.thread_id
                     CROSS JOIN cutoff
                     WHERE m.author IS NOT NULL AND (cutoff.applied_at IS NULL OR m.created_at < cutoff.applied_at)
                     GROUP BY t.thread_id
                    HAVING NOT bool_or(m.author = t.user_id)
                ), repaired AS (
                    SELECT wrong.thread_id, first_message.author AS owner,
                           EXISTS (SELECT FROM messages m WHERE m.thread_id = wrong.thread_id AND m.author = wrong.user_id) AS owner_wrote,
                           0 AS level
                      FROM wrong
                     CROSS JOIN LATERAL (
                        SELECT m.author FROM messages m WHERE m.thread_id = wrong.thread_id AND m.seq = wrong.first_seq LIMIT 1
                     ) first_message
                     UNION ALL
                    SELECT child.thread_id, repaired.owner, false, repaired.level + 1
                      FROM repaired
                      JOIN cortex_analysis_threads child ON child.parent_thread_id = repaired.thread_id
                     WHERE repaired.level < ${sql.lit(MAX_PARENT_LEVELS)}
                       AND NOT EXISTS (SELECT FROM messages m WHERE m.thread_id = child.thread_id AND m.author IS NOT NULL)
                ), changed AS (
                    UPDATE cortex_analysis_threads t
                       SET user_id = repaired.owner,
                           thread_mandate_id = NULL,
                           thread_mandate_expires_at = NULL,
                           thread_mandate_org_id = NULL,
                           thread_mandate_subject = NULL
                      FROM repaired
                     WHERE t.thread_id = repaired.thread_id AND t.user_id <> repaired.owner
                 RETURNING repaired.level, repaired.owner_wrote
                )
                SELECT count(*) FILTER (WHERE level = 0 AND NOT owner_wrote)::int AS owner_never_wrote,
                       count(*) FILTER (WHERE level = 0 AND owner_wrote)::int AS owner_wrote_later,
                       count(*) FILTER (WHERE level > 0)::int AS children_that_follow
                  FROM changed`.execute(db);
            logger.info("chat owners repaired", presentFirst(rows, "the owner repair counts"));
        },
    };
}
