import { setTimeout as sleep } from "node:timers/promises";

import { expect, it } from "bun:test";
import { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { upsertChunks, type ChunkRow } from "../regulatory-corpus.js";
import { awaitOk } from "./result-assert.js";

const GATE_KEY = 918_274;

function documentVersion(version: string): ChunkRow {
    return {
        source: "FDA-CDER",
        doc_id: "guidance-1",
        doc_title: "Regulatory guidance",
        doc_url: "https://example.org/guidance-1",
        metadata: { version },
        chunks: Array.from({ length: 50 }, (_, index) => ({
            section: null,
            index,
            text: `${version}-chunk-${index}`,
            embedding: Array.from({ length: 1536 }, (_, dimension) => (dimension === index ? 1 : 0)),
        })),
    };
}

async function waitForWriters(pool: Pool, pid: number): Promise<void> {
    const deadline = Date.now() + 3_000;
    for (;;) {
        // A writer that serializes replacements can wait behind the other writer before it reaches the trigger.
        const { rows } = await pool.query<{ count: number }>(
            `WITH RECURSIVE chain(pid) AS (
                 SELECT $1::int
                 UNION
                 SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid))
             )
             SELECT count(*)::int - 1 AS count FROM chain`,
            [pid],
        );
        const waiting = rows[0]?.count ?? 0;
        if (waiting === 2) return;
        if (Date.now() > deadline) throw new Error(`Expected 2 writers behind the delete gate, found ${waiting}`);
        await sleep(10);
    }
}

it.each(["read committed", "repeatable read"])(
    "keeps one complete version of an empty regulatory document under default %s",
    async (isolation) => {
        const { pool, schemaName, drop } = await withSchema("regulatory_corpus_replace");
        const writers = new Pool({
            ...pool.options,
            password: pool.options.password,
            options: `-c search_path=${schemaName},public -c default_transaction_isolation=${isolation.replace(" ", "\\ ")}`,
        });
        try {
            const { rows: settings } = await writers.query("SHOW default_transaction_isolation");
            expect(settings).toEqual([{ default_transaction_isolation: isolation }]);

            const first = documentVersion("v1");
            const second = documentVersion("v2");

            await pool.query(
                `CREATE FUNCTION wait_at_gate() RETURNS trigger LANGUAGE plpgsql AS
             $$ BEGIN PERFORM pg_advisory_xact_lock_shared(${GATE_KEY}); RETURN NULL; END $$`,
            );
            // A statement trigger fires even when the empty document has no rows to delete.
            await pool.query("CREATE TRIGGER gate AFTER DELETE ON cortex_regulatory_chunks FOR EACH STATEMENT EXECUTE FUNCTION wait_at_gate()");

            const gate = await pool.connect();
            try {
                const { rows } = await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid, pg_advisory_lock($1)", [GATE_KEY]);
                const pid = rows[0]?.pid;
                if (pid === undefined) throw new Error("Missing backend PID for the delete gate");

                const writes = Promise.allSettled([awaitOk(upsertChunks(writers, first)), awaitOk(upsertChunks(writers, second))]);
                try {
                    await waitForWriters(pool, pid);
                } finally {
                    await gate.query("SELECT pg_advisory_unlock($1)", [GATE_KEY]);
                }
                for (const result of await writes) {
                    if (result.status === "rejected") throw result.reason;
                }
            } finally {
                gate.release(true);
            }

            const { rows } = await pool.query<{ chunk_index: number; chunk_text: string }>(
                `SELECT chunk_index, chunk_text
             FROM cortex_regulatory_chunks
             WHERE source = $1 AND doc_id = $2
             ORDER BY chunk_index`,
                [first.source, first.doc_id],
            );

            const versions = [first, second].map((row) => row.chunks.map((chunk) => ({ chunk_index: chunk.index, chunk_text: chunk.text })));
            expect(rows).toHaveLength(50);
            expect(versions).toContainEqual(rows);
        } finally {
            await writers.end();
            await drop();
        }
    },
    30_000,
);
