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

        await sql`CREATE TABLE IF NOT EXISTS cortex_memory_links (
            id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            analysis_id TEXT NOT NULL,
            source_id TEXT NOT NULL,
            relation TEXT NOT NULL CHECK (relation IN ('supports', 'supersedes', 'refutes', 'answers', 'serves_goal', 'refines', 'drops', 'duplicates', 'from_run', 'quote_turn')),
            target TEXT NOT NULL,
            FOREIGN KEY (analysis_id, source_id) REFERENCES cortex_memory_entries (analysis_id, id) ON DELETE CASCADE
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_memory_links_analysis_source ON cortex_memory_links (analysis_id, source_id)`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_memory_links_analysis_target ON cortex_memory_links (analysis_id, target)`.execute(db);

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
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_memory_writes_analysis ON cortex_memory_writes (analysis_id) WHERE analysis_id IS NOT NULL`.execute(db);
    },
};
