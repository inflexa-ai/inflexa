-- Read only. Counts what 20261228110000_give_a_chat_to_a_person_who_wrote_in_it changes. Run it before that migration,
-- with the search_path on the schema of the Cortex state tables.
WITH RECURSIVE cutoff AS (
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
     WHERE repaired.level < 32
       AND NOT EXISTS (SELECT FROM messages m WHERE m.thread_id = child.thread_id AND m.author IS NOT NULL)
)
SELECT (SELECT count(*)::int FROM cortex_analysis_threads) AS threads,
       count(*) FILTER (WHERE level = 0 AND NOT owner_wrote)::int AS owner_never_wrote,
       count(*) FILTER (WHERE level = 0 AND owner_wrote)::int AS owner_wrote_later,
       count(*) FILTER (WHERE level > 0)::int AS children_that_follow
  FROM repaired JOIN cortex_analysis_threads t USING (thread_id)
 WHERE t.user_id <> repaired.owner;
