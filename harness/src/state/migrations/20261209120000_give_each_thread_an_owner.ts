/**
 * Give each thread its owner, then make the owner required. Only the owner of a thread writes into it, thus a thread
 * with no owner is a state that the harness no longer has.
 *
 * The owner of a thread that has none comes from the first source that names a person:
 *
 * 1. the author of its first message with an author, which only a message that a person sent holds
 * 2. the owner of its parent thread, level by level
 * 3. the person of its active turn
 * 4. the person of the newest run of its analysis
 * 5. the person of the data profile of its analysis
 *
 * A host with one person (the CLI) gives that person as the owner of a thread that no source names, for example a
 * session that the person opened and never wrote in. Without it, such a thread stops the migration with its id,
 * because no owner is correct for it.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

/** The most levels of parent threads that the backfill walks. A chain of threads is never deeper. */
const MAX_PARENT_LEVELS = 32;

/** The most thread ids that the failure names. */
const MAX_NAMED_THREADS = 50;

export function giveEachThreadAnOwner(ownerOfOwnerlessThreads?: string): Migration {
    return {
        async up(db) {
            await sql`UPDATE cortex_analysis_threads t SET user_id = m.author
            FROM (SELECT DISTINCT ON (thread_id) thread_id, author FROM messages
                   WHERE author IS NOT NULL ORDER BY thread_id, seq) m
           WHERE t.user_id IS NULL AND m.thread_id = t.thread_id`.execute(db);
            for (let level = 0; level < MAX_PARENT_LEVELS; level += 1) {
                const filled = await sql`UPDATE cortex_analysis_threads child SET user_id = parent.user_id
                FROM cortex_analysis_threads parent
               WHERE child.user_id IS NULL AND child.parent_thread_id = parent.thread_id AND parent.user_id IS NOT NULL`.execute(db);
                if ((filled.numAffectedRows ?? 0n) === 0n) break;
            }
            await sql`UPDATE cortex_analysis_threads SET user_id = active_turn_user_id
           WHERE user_id IS NULL AND active_turn_user_id IS NOT NULL`.execute(db);
            await sql`UPDATE cortex_analysis_threads t SET user_id = r.user_id
            FROM (SELECT DISTINCT ON (analysis_id) analysis_id, user_id FROM cortex_runs
                   WHERE user_id IS NOT NULL ORDER BY analysis_id, started_at DESC) r
           WHERE t.user_id IS NULL AND r.analysis_id = t.analysis_id`.execute(db);
            await sql`UPDATE cortex_analysis_threads t SET user_id = s.data_profile_user_id
            FROM cortex_analysis_state s
           WHERE t.user_id IS NULL AND s.analysis_id = t.analysis_id AND s.data_profile_user_id IS NOT NULL`.execute(db);
            if (ownerOfOwnerlessThreads !== undefined) {
                await sql`UPDATE cortex_analysis_threads SET user_id = ${ownerOfOwnerlessThreads} WHERE user_id IS NULL`.execute(db);
            }
            const ownerless = await sql<{ thread_id: string; total: string }>`SELECT thread_id, count(*) OVER () AS total
            FROM cortex_analysis_threads WHERE user_id IS NULL ORDER BY thread_id LIMIT ${MAX_NAMED_THREADS}`.execute(db);
            const first = ownerless.rows[0];
            if (first !== undefined) {
                const ids = ownerless.rows.map((row) => row.thread_id).join(", ");
                throw new Error(
                    `${first.total} threads have no source that names an owner: ${ids}. Give each of them a user_id, then run the migration again.`,
                );
            }
            await sql`ALTER TABLE cortex_analysis_threads ALTER COLUMN user_id SET NOT NULL`.execute(db);
        },
    };
}
