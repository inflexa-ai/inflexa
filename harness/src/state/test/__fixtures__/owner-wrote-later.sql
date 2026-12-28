-- Run before 20261228110000_give_a_chat_to_a_person_who_wrote_in_it, with search_path on the Cortex state schema.
WITH cutoff AS (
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
)
SELECT wrong.thread_id, wrong.user_id AS owner_now, first_message.author AS owner_after,
       owner_message.created_at AS owner_now_first_message_at, first_message.created_at AS owner_after_first_message_at,
       cutoff.applied_at AS old_migration_at
  FROM wrong
 CROSS JOIN LATERAL (
    SELECT m.author, m.created_at FROM messages m WHERE m.thread_id = wrong.thread_id AND m.seq = wrong.first_seq LIMIT 1
 ) first_message
 CROSS JOIN LATERAL (
    SELECT m.created_at
      FROM messages m
     WHERE m.thread_id = wrong.thread_id AND m.author = wrong.user_id
     ORDER BY m.created_at
     LIMIT 1
 ) owner_message
 CROSS JOIN cutoff
 ORDER BY wrong.thread_id;
