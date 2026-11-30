/**
 * Add the inbox of each thread, the record of the wake turns, the background calls with their parts, and the signals
 * across processes. The tables carry no analysis column: each row reaches its analysis through its thread, and the
 * purge of an analysis removes the rows of its threads.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const addTheThreadInboxAndTheBackgroundCalls: Migration = {
    async up(db) {
        await sql`CREATE TABLE IF NOT EXISTS cortex_inbox_items (
            item_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            seq BIGSERIAL NOT NULL,
            kind TEXT NOT NULL,
            source TEXT NOT NULL,
            wake BOOLEAN NOT NULL,
            priority INTEGER NOT NULL,
            coalesce_key TEXT,
            payload JSONB NOT NULL,
            payload_ref TEXT,
            count INTEGER NOT NULL DEFAULT 1,
            state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'taken', 'withdrawn')),
            taken_by_turn TEXT,
            taken_at_step TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            taken_at TIMESTAMPTZ,
            stored_at TIMESTAMPTZ
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_inbox_items_new ON cortex_inbox_items(thread_id, seq) WHERE state = 'new'`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_inbox_items_taken ON cortex_inbox_items(taken_by_turn, taken_at_step) WHERE state = 'taken'`.execute(
            db,
        );
        // One untaken item for each coalesce key of a thread. A later put with the key adds to its count.
        await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_cortex_inbox_items_coalesce ON cortex_inbox_items(thread_id, coalesce_key)
            WHERE state = 'new' AND coalesce_key IS NOT NULL`.execute(db);
        // Each id that a put used, also the id of an item that merged into a coalesced item.
        await sql`CREATE TABLE IF NOT EXISTS cortex_inbox_item_ids (
            item_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_inbox_item_ids_thread ON cortex_inbox_item_ids(thread_id)`.execute(db);
        await sql`CREATE TABLE IF NOT EXISTS cortex_thread_wakes (
            thread_id TEXT NOT NULL,
            turn_id TEXT NOT NULL,
            claimed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (thread_id, turn_id)
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_thread_wakes_recent ON cortex_thread_wakes(thread_id, claimed_at)`.execute(db);
        await sql`ALTER TABLE cortex_analysis_threads ADD COLUMN IF NOT EXISTS waits_for_person_since TIMESTAMPTZ`.execute(db);
        await sql`ALTER TABLE cortex_analysis_threads ADD COLUMN IF NOT EXISTS active_turn_claimed_at TIMESTAMPTZ`.execute(db);

        await sql`CREATE TABLE IF NOT EXISTS cortex_background_calls (
            call_id TEXT PRIMARY KEY,
            short_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            turn_id TEXT NOT NULL,
            tool_call_id TEXT NOT NULL,
            tool TEXT NOT NULL,
            class TEXT NOT NULL CHECK (class IN ('memory', 'child')),
            state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed', 'canceled', 'interrupted')),
            executor_id TEXT NOT NULL,
            incarnation TEXT NOT NULL,
            lease_expires_at TIMESTAMPTZ NOT NULL,
            deadline_at TIMESTAMPTZ,
            child_workflow_id TEXT,
            ended_reason TEXT,
            usage JSONB,
            started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            ended_at TIMESTAMPTZ
        )`.execute(db);
        // Only a live call is in these indexes. A terminal call leaves them, thus the sweep and the list read no history.
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_background_calls_live ON cortex_background_calls(executor_id, lease_expires_at)
            WHERE state = 'running'`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_background_calls_live_thread ON cortex_background_calls(thread_id) WHERE state = 'running'`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_background_calls_thread ON cortex_background_calls(thread_id)`.execute(db);
        await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_cortex_background_calls_short ON cortex_background_calls(thread_id, short_id)`.execute(db);
        await sql`CREATE TABLE IF NOT EXISTS cortex_call_parts (
            call_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            frame JSONB NOT NULL,
            durable BOOLEAN NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (call_id, seq)
        )`.execute(db);

        await sql`CREATE TABLE IF NOT EXISTS cortex_signals (
            seq BIGSERIAL PRIMARY KEY,
            target TEXT NOT NULL,
            kind TEXT NOT NULL,
            payload JSONB,
            created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_signals_target ON cortex_signals(target, seq)`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_signals_created ON cortex_signals(created_at)`.execute(db);
    },
};
