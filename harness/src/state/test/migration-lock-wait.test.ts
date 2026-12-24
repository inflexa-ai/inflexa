import { describe, expect, it } from "bun:test";
import { Pool, type QueryConfig } from "pg";

import { loseAnswer } from "../../__tests__/setup/lost-answer.js";
import { newDatabase } from "../../__tests__/setup/own-database.js";
import { ensureVectorInPublic, withSchema } from "../../__tests__/setup/postgres.js";
import { errorMessageOf } from "../../lib/thrown.js";
import { initCortexState } from "../init.js";

const QUERY_TIMEOUT_MS = 1_000;

/** The advisory lock of the Kysely migrator (`postgres-adapter.js`). */
const MIGRATOR_LOCK = "3853314791062309107";

/** An index of a migration after the baseline. */
const LATER_INDEX = "idx_cortex_runs_analysis_started";

type Send = (config: QueryConfig) => Promise<unknown>;

/** Give each statement of the migrator to `handle`, which sends it, or another one with the same time limit. */
function onStatement(pool: Pool, handle: (config: QueryConfig, send: Send) => Promise<unknown>): void {
    pool.on("connect", (client) => {
        const query = client.query.bind(client);
        const send: Send = async (config) => query(config);
        Object.assign(client, {
            query: (statement: string | QueryConfig, ...rest: unknown[]): unknown =>
                typeof statement === "string" ? Reflect.apply(query, client, [statement, ...rest]) : handle(statement, send),
        });
    });
}

describe("the connection of the migrations", () => {
    it("waits for the migration of another replica for longer than the time limit of the pool", async () => {
        const own = await newDatabase();
        const limited = new Pool({ ...own.pool.options, password: own.pool.options.password, query_timeout: QUERY_TIMEOUT_MS });
        const blocker = await own.pool.connect();
        try {
            await ensureVectorInPublic(own.pool);
            await blocker.query("SELECT pg_advisory_lock($1)", [MIGRATOR_LOCK]);

            let outcome: unknown = "runs";
            const migrated = initCortexState(limited).then(
                () => (outcome = "migrated"),
                (cause: unknown) => (outcome = cause),
            );
            const waits =
                "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())";
            const deadline = Date.now() + 10_000;
            while (outcome === "runs" && (await own.pool.query(waits)).rows.length === 0) {
                if (Date.now() > deadline) throw new Error("the migrator does not wait for its lock");
                await Bun.sleep(20);
            }
            expect(outcome).toBe("runs");
            await Bun.sleep(QUERY_TIMEOUT_MS * 1.5);
            await blocker.query("SELECT pg_advisory_unlock($1)", [MIGRATOR_LOCK]);

            expect(await migrated).toBe("migrated");
            const { rows } = await own.pool.query<{ applied: number }>("SELECT count(*)::int AS applied FROM cortex_migration");
            expect(rows[0]?.applied).toBeGreaterThan(0);
        } finally {
            blocker.release(true);
            await limited.end();
            await own.drop();
        }
    }, 30_000);

    it("leaves the pool when a statement of the migrator fails", async () => {
        const { pool, drop } = await withSchema("migration-connection");
        const single = new Pool({ ...pool.options, password: pool.options.password, max: 1 });
        loseAnswer(single, "pg_advisory_unlock", "did not run");
        try {
            const failure: unknown = await initCortexState(single).catch((cause: unknown) => cause);

            expect(failure).toHaveProperty("message", "Query read timeout");
            expect(single.totalCount).toBe(0);
        } finally {
            await single.end();
            await drop();
        }
    });

    it.each([
        ["inside the transaction", (text: string) => text.includes(LATER_INDEX)],
        ["at the lock", (text: string) => text.includes("pg_advisory_lock")],
        ["nowhere", () => false],
    ])(
        "bounds the cleanup after a statement that failed %s",
        async (_name, fails) => {
            const own = await newDatabase();
            const single = new Pool({ ...own.pool.options, password: own.pool.options.password, max: 1, query_timeout: QUERY_TIMEOUT_MS });
            const cleanup: string[] = [];
            onStatement(single, async (config, send) => {
                if (fails(config.text)) return send({ ...config, text: "SELECT 1 / 0", values: [] });
                if (config.text !== "rollback" && !config.text.includes("pg_advisory_unlock")) return send(config);
                cleanup.push(config.text);
                // The server rejects a sleep in a failed transaction at once, thus the real statement runs first.
                await send(config);
                return send({ ...config, text: "SELECT pg_sleep(60)", values: [] });
            });
            try {
                await ensureVectorInPublic(own.pool);
                const failed = initCortexState(single).then(
                    () => "migrated",
                    (cause: unknown) => errorMessageOf(cause),
                );

                expect(await Promise.race([failed, Bun.sleep(QUERY_TIMEOUT_MS * 8).then(() => "waits")])).toBe("Query read timeout");
                expect(cleanup.length).toBeGreaterThan(0);
                expect(single.totalCount).toBe(0);
            } finally {
                await own.pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()");
                await single.end();
                await own.drop();
            }
        },
        30_000,
    );

    it("gives a migration its time after an optional index failed", async () => {
        const own = await newDatabase();
        const limited = new Pool({ ...own.pool.options, password: own.pool.options.password, query_timeout: QUERY_TIMEOUT_MS });
        const seen: string[] = [];
        onStatement(limited, async (config, send) => {
            if (config.text.includes("USING hnsw")) {
                seen.push("the optional index fails");
                return send({ ...config, text: "SELECT 1 / 0", values: [] });
            }
            if (config.text.includes(LATER_INDEX)) {
                seen.push("a later index is slow");
                await send({ ...config, text: `SELECT pg_sleep(${(QUERY_TIMEOUT_MS * 1.5) / 1000})`, values: [] });
            }
            return send(config);
        });
        try {
            await ensureVectorInPublic(own.pool);
            await initCortexState(limited);

            expect(seen).toEqual(["the optional index fails", "a later index is slow"]);
            const { rows } = await own.pool.query<{ name: string }>("SELECT indexname AS name FROM pg_indexes WHERE indexname IN ($1, $2)", [
                LATER_INDEX,
                "idx_cortex_regulatory_chunks_embedding",
            ]);
            expect(rows).toEqual([{ name: LATER_INDEX }]);
        } finally {
            await limited.end();
            await own.drop();
        }
    }, 30_000);
});
