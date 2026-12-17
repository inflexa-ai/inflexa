import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const addTheMemoryModuleTables: Migration = {
    async up(db) {
        await sql`CREATE TABLE IF NOT EXISTS cortex_memory_entries (
            id TEXT PRIMARY KEY,
            seq BIGINT GENERATED ALWAYS AS IDENTITY NOT NULL UNIQUE,
            analysis_id TEXT NOT NULL,
            type TEXT NOT NULL CHECK (type IN ('goal', 'decision', 'constraint', 'hypothesis', 'question', 'finding', 'caveat', 'deliverable')),
            title TEXT,
            text TEXT NOT NULL,
            verdict TEXT CONSTRAINT cortex_memory_entries_verdict_check
                CHECK (verdict IS NULL OR (type = 'finding' AND verdict IN ('supported', 'not_supported'))),
            confidence TEXT NOT NULL CHECK (confidence IN ('high', 'medium', 'low')),
            origin TEXT NOT NULL CHECK (origin IN ('chat', 'synthesis', 'observer')),
            author_kind TEXT NOT NULL CHECK (author_kind IN ('person', 'agent')),
            author_id TEXT NOT NULL,
            author_chat_id TEXT,
            author_run_id TEXT,
            author_step_id TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            UNIQUE (analysis_id, id)
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_memory_entries_analysis_seq ON cortex_memory_entries (analysis_id, seq)`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_memory_entries_context_seq ON cortex_memory_entries (analysis_id, seq DESC)
            WHERE type IN ('goal', 'constraint', 'decision')`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_memory_entries_other_seq ON cortex_memory_entries (analysis_id, seq DESC)
            WHERE type NOT IN ('goal', 'constraint', 'decision')`.execute(db);

        await sql`CREATE TABLE IF NOT EXISTS cortex_memory_links (
            id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            analysis_id TEXT NOT NULL,
            source_id TEXT NOT NULL,
            relation TEXT NOT NULL CHECK (relation IN ('supports', 'supersedes', 'refutes', 'answers', 'serves_goal', 'refines', 'drops', 'duplicates', 'from_run', 'quote_turn', 'file', 'deliverable', 'cites')),
            target TEXT NOT NULL CHECK (octet_length(btrim(target)) > 0),
            target_entry_id TEXT,
            CONSTRAINT cortex_memory_links_external_target_length_check
                CHECK (relation NOT IN ('file', 'deliverable', 'cites') OR octet_length(btrim(target)) <= 512),
            CHECK (
                (relation IN ('from_run', 'quote_turn', 'file', 'deliverable', 'cites') AND target_entry_id IS NULL)
                OR (relation NOT IN ('from_run', 'quote_turn', 'file', 'deliverable', 'cites') AND target_entry_id IS NOT NULL AND target_entry_id = target)
            ),
            UNIQUE (analysis_id, source_id, relation, target),
            FOREIGN KEY (analysis_id, source_id) REFERENCES cortex_memory_entries (analysis_id, id) ON DELETE CASCADE,
            FOREIGN KEY (analysis_id, target_entry_id) REFERENCES cortex_memory_entries (analysis_id, id) ON DELETE CASCADE
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_memory_links_analysis_target_entry ON cortex_memory_links (analysis_id, target_entry_id)
            WHERE target_entry_id IS NOT NULL`.execute(db);

        await sql`CREATE TABLE IF NOT EXISTS cortex_memory_embeddings (
            entry_id TEXT PRIMARY KEY,
            analysis_id TEXT NOT NULL,
            embedding vector NOT NULL,
            FOREIGN KEY (analysis_id, entry_id) REFERENCES cortex_memory_entries (analysis_id, id) ON DELETE CASCADE
        ) WITH (toast_tuple_target = 8160)`.execute(db);
        await sql`ALTER TABLE cortex_memory_embeddings ALTER COLUMN embedding SET STORAGE MAIN`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_memory_embeddings_analysis ON cortex_memory_embeddings (analysis_id)`.execute(db);

        await sql`CREATE TABLE IF NOT EXISTS cortex_user_memory (
            id TEXT PRIMARY KEY,
            seq BIGINT GENERATED ALWAYS AS IDENTITY NOT NULL UNIQUE,
            org_id TEXT NOT NULL CHECK (octet_length(btrim(org_id)) > 0),
            user_id TEXT NOT NULL CHECK (octet_length(btrim(user_id)) > 0),
            text TEXT NOT NULL CHECK (octet_length(btrim(text)) > 0),
            source TEXT NOT NULL CHECK (source IN ('stated', 'observed')),
            author_kind TEXT NOT NULL CHECK (author_kind IN ('person', 'agent')),
            author_id TEXT NOT NULL,
            author_chat_id TEXT,
            supersedes_id TEXT,
            drops_id TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            UNIQUE (org_id, user_id, id),
            FOREIGN KEY (org_id, user_id, supersedes_id) REFERENCES cortex_user_memory (org_id, user_id, id),
            FOREIGN KEY (org_id, user_id, drops_id) REFERENCES cortex_user_memory (org_id, user_id, id)
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_user_memory_org_user_seq ON cortex_user_memory (org_id, user_id, seq)`.execute(db);

        await sql`CREATE TABLE IF NOT EXISTS cortex_memory_writes (
            call_key TEXT PRIMARY KEY,
            analysis_id TEXT,
            org_id TEXT,
            user_id TEXT,
            entry_ids TEXT[] NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            CHECK (
                (analysis_id IS NOT NULL AND org_id IS NULL AND user_id IS NULL)
                OR (analysis_id IS NULL AND org_id IS NOT NULL AND user_id IS NOT NULL)
            )
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_memory_writes_analysis ON cortex_memory_writes (analysis_id) WHERE analysis_id IS NOT NULL`.execute(db);

        await sql`WITH legacy_lists AS (
            SELECT w.analysis_id, list.type, list.items, list.run_id
            FROM cortex_working_memory w
            CROSS JOIN LATERAL (
                SELECT 'constraint' AS type, w.data->'constraints' AS items, NULL::text AS run_id
                UNION ALL
                SELECT 'hypothesis', w.data->'hypotheses', NULL::text
                UNION ALL
                SELECT 'finding', f.items, f.run_id
                FROM jsonb_each(CASE WHEN jsonb_typeof(w.data->'findings') = 'object'
                                    THEN w.data->'findings' ELSE '{}'::jsonb END) AS f(run_id, items)
            ) AS list
        ), legacy_entries AS (
            SELECT 'wm_goal_' || analysis_id AS id, analysis_id, 'hypothesis' AS type,
                   'Legacy goal (pending adoption)' AS title, data->>'goal' AS text,
                   'medium' AS confidence, 'chat' AS origin, 'agent' AS author_kind, NULL::text AS run_id, 0 AS position
            FROM cortex_working_memory
            UNION ALL
            SELECT concat('wm_', l.type, '_', l.analysis_id, '_', l.run_id || '_', COALESCE(NULLIF(item.elem->>'id', ''), item.position::text)),
                   l.analysis_id, l.type, NULL::text, item.elem->>'text',
                   CASE WHEN l.type = 'constraint' THEN 'high' ELSE 'medium' END,
                   CASE WHEN l.type = 'finding' THEN 'synthesis' ELSE 'chat' END,
                   CASE WHEN l.type = 'constraint' AND item.elem->>'origin' = 'user' THEN 'person' ELSE 'agent' END,
                   l.run_id, item.position
            FROM legacy_lists l
            CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(l.items) = 'array'
                                                        THEN l.items ELSE '[]'::jsonb END) WITH ORDINALITY AS item(elem, position)
        ), inserted AS (
            INSERT INTO cortex_memory_entries (id, analysis_id, type, title, text, confidence, origin, author_kind, author_id, author_run_id)
            SELECT e.id, e.analysis_id, e.type, e.title, e.text, e.confidence, e.origin, e.author_kind, 'legacy-working-memory', e.run_id
            FROM legacy_entries e
            WHERE NULLIF(btrim(e.text), '') IS NOT NULL
              AND NOT EXISTS (SELECT FROM cortex_memory_entries existing WHERE existing.id = e.id)
            ORDER BY e.analysis_id, e.type, e.run_id, e.position
            ON CONFLICT DO NOTHING
            RETURNING id, analysis_id, author_run_id
        )
        INSERT INTO cortex_memory_links (analysis_id, source_id, relation, target, target_entry_id)
        SELECT analysis_id, id, 'from_run', author_run_id, NULL FROM inserted WHERE octet_length(btrim(author_run_id)) > 0
        ON CONFLICT DO NOTHING`.execute(db);
    },
};
