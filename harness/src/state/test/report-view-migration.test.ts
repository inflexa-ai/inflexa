import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { upsertAnalysis } from "../analyses.js";
import { initCortexState } from "../init.js";
import { citedSnapshot, validDocument } from "./__fixtures__/report-docs.js";

const MIGRATION_NAME = "20261222120000_report_view";

const CHECKS = [
    { table: "cortex_report_session_state", name: "cortex_report_session_state_rendered_view_check" },
    { table: "cortex_report_session_state", name: "cortex_report_session_state_rendered_view_hash_check" },
    { table: "cortex_report_session_state", name: "cortex_report_session_state_seen_charts_check" },
    { table: "cortex_report_session_state", name: "cortex_report_session_state_seen_charts_strings_check" },
    { table: "cortex_report_versions", name: "cortex_report_versions_view_check" },
];

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("report-view-migration"));
    (await upsertAnalysis(pool, "a1", null))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

async function replay(): Promise<void> {
    // The migrator refuses a history in which a recorded migration sorts after an unrecorded one, thus each later record goes too.
    await pool.query("DELETE FROM cortex_migration WHERE name >= $1", [MIGRATION_NAME]);
    await initCortexState(pool);
}

async function insertVersion(threadId: string): Promise<void> {
    await pool.query({
        text: `INSERT INTO cortex_report_versions (version_id, analysis_id, thread_id, document, snapshot)
               VALUES ($1, 'a1', $2, $3::jsonb, $4::jsonb)`,
        values: [`v-${threadId}`, threadId, JSON.stringify(validDocument), JSON.stringify(citedSnapshot)],
    });
}

async function insertState(threadId: string, hash: string | null): Promise<void> {
    await pool.query({
        text: `INSERT INTO cortex_report_session_state (thread_id, analysis_id, snapshot, rendered_document_hash)
               VALUES ($1, 'a1', $2::jsonb, $3)`,
        values: [threadId, JSON.stringify(citedSnapshot), hash],
    });
}

async function reportViewChecks(): Promise<{ table: string; name: string; convalidated: boolean }[]> {
    const { rows } = await pool.query<{ table: string; name: string; convalidated: boolean }>({
        text: `SELECT c.relname AS table, k.conname AS name, k.convalidated
                 FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
                WHERE k.connamespace = current_schema()::regnamespace AND k.contype = 'c'
                  AND c.relname IN ('cortex_report_session_state', 'cortex_report_versions')
                ORDER BY k.conname COLLATE "C"`,
    });
    return rows;
}

describe("the migration that stores the view of a report", () => {
    it("adds the columns and each check to a database of the earlier release, and keeps its rows", async () => {
        await pool.query("ALTER TABLE cortex_report_versions DROP COLUMN view");
        await pool.query("ALTER TABLE cortex_report_session_state DROP COLUMN rendered_view, DROP COLUMN seen_charts, ADD COLUMN seen_document_hash TEXT");
        await insertVersion("t1");
        await insertState("t1", "hash-1");
        expect(await reportViewChecks()).toEqual([]);

        await replay();

        expect(await reportViewChecks()).toEqual(CHECKS.map((check) => ({ ...check, convalidated: false })));
        const versions = await pool.query("SELECT thread_id, view FROM cortex_report_versions");
        expect(versions.rows).toEqual([{ thread_id: "t1", view: null }]);
        const states = await pool.query("SELECT * FROM cortex_report_session_state");
        expect(states.rows).toMatchObject([{ thread_id: "t1", rendered_document_hash: "hash-1", rendered_view: null, seen_charts: null }]);
        expect(states.rows[0]).not.toHaveProperty("seen_document_hash");
    });

    it("keeps one copy of each check on a second run", async () => {
        await replay();
        await replay();

        expect(await reportViewChecks()).toEqual(CHECKS.map((check) => ({ ...check, convalidated: false })));
    });

    it("adds each check past a stored row that breaks it", async () => {
        for (const { table, name } of CHECKS) await pool.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name}`);
        await insertVersion("t1");
        await pool.query("UPDATE cortex_report_versions SET view = '[]'::json");
        for (const threadId of ["t-view", "t-hash", "t-seen", "t-strings"]) await insertState(threadId, null);
        await pool.query("UPDATE cortex_report_session_state SET rendered_document_hash = 'h', rendered_view = '[]'::json WHERE thread_id = 't-view'");
        await pool.query("UPDATE cortex_report_session_state SET rendered_view = '{}'::json WHERE thread_id = 't-hash'");
        await pool.query("UPDATE cortex_report_session_state SET seen_charts = '[]'::jsonb WHERE thread_id = 't-seen'");
        await pool.query(`UPDATE cortex_report_session_state SET seen_charts = '{"c1":1}'::jsonb WHERE thread_id = 't-strings'`);

        await replay();

        expect(await reportViewChecks()).toEqual(CHECKS.map((check) => ({ ...check, convalidated: false })));
        const { rows } = await pool.query("SELECT thread_id, rendered_view, seen_charts FROM cortex_report_session_state ORDER BY thread_id");
        expect(rows).toEqual([
            { thread_id: "t-hash", rendered_view: {}, seen_charts: null },
            { thread_id: "t-seen", rendered_view: null, seen_charts: [] },
            { thread_id: "t-strings", rendered_view: null, seen_charts: { c1: 1 } },
            { thread_id: "t-view", rendered_view: [], seen_charts: null },
        ]);
    });
});
