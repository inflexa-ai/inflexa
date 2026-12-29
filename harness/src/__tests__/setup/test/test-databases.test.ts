/** The isolation of the databases of a run, and the removal of the databases of earlier runs. */

import { afterEach, expect, it, setDefaultTimeout } from "bun:test";
import type { Pool } from "pg";

import { getTestPool, withSchema, withSchemaBesideEngine, type TestSchema } from "../postgres.js";
import { lockKeyOf, onDatabase, PREFIX, removeEarlierRuns, RUN_LOCK } from "../test-databases.js";

setDefaultTimeout(60_000);

const opened: TestSchema[] = [];
const keep = async (schema: Promise<TestSchema>): Promise<Pool> => {
    opened.push(await schema);
    return (await schema).pool;
};

afterEach(async () => {
    for (const schema of opened.splice(0)) await schema.drop();
});

const databaseOf = async (pool: Pool): Promise<string> => (await pool.query<{ name: string }>("SELECT current_database() AS name")).rows[0]?.name ?? "";

const databasesNow = async (pool: Pool): Promise<string[]> =>
    (await pool.query<{ name: string }>("SELECT datname AS name FROM pg_database WHERE starts_with(datname, $1) ORDER BY 1", [PREFIX])).rows.map(
        ({ name }) => name,
    );

it("two tests see no row of each other, in the tables of the state and in the tables of the engine", async () => {
    const first = await keep(withSchema("first"));
    const second = await keep(withSchema("second"));
    const write = `INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at) VALUES ('an-1', 'active', '', '')`;
    const engine = `INSERT INTO dbos.workflow_status (workflow_uuid, status, name) VALUES ('wf-1', 'PENDING', 'w')`;

    for (const text of [write, engine]) {
        await first.query(text);
        // The same key passes in the second database, thus no row of the first one is there.
        await second.query(text);
    }

    expect(await databaseOf(first)).not.toBe(await databaseOf(second));
});

it("a schema beside the engine is in the database of the file, and a second one holds no row of the first one", async () => {
    const first = await keep(withSchemaBesideEngine("first"));
    const second = await keep(withSchemaBesideEngine("second"));
    await first.query("INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at) VALUES ('an-1', 'active', '', '')");

    expect((await second.query("SELECT 1 FROM cortex_analysis_state")).rowCount).toBe(0);
    const own = await databaseOf(await getTestPool());
    expect([await databaseOf(first), await databaseOf(second)]).toEqual([own, own]);
});

it("the drop of a schema removes its database", async () => {
    const schema = await withSchema("dropped");
    const name = await databaseOf(schema.pool);
    await schema.drop();

    expect(await databasesNow(await getTestPool())).not.toContain(name);
});

it("removes the databases of a run that ended, and keeps those of a run that lives", async () => {
    const own = await getTestPool();
    const current = (await databaseOf(own)).slice(PREFIX.length).split("_")[0] ?? "";
    const ended = `${PREFIX}e0de0${crypto.randomUUID().slice(0, 5)}_w1`;
    const live = `${PREFIX}11fe0${crypto.randomUUID().slice(0, 5)}_w1`;
    const session = await own.connect();
    try {
        for (const name of [ended, live]) await session.query(`CREATE DATABASE "${name}"`);
        await session.query("SELECT pg_advisory_lock_shared($1, $2)", [RUN_LOCK, lockKeyOf(live.slice(PREFIX.length))]);

        await removeEarlierRuns(own, current);

        const left = await databasesNow(own);
        expect(left).not.toContain(ended);
        expect(left).toContain(live);
        expect(left).toContain(await databaseOf(own));
    } finally {
        await session.query("SELECT pg_advisory_unlock_all()");
        for (const name of [ended, live]) await session.query(`DROP DATABASE IF EXISTS "${name}"`);
        session.release();
    }
});

it("keeps the user and the password of the server in the options of a pool on another database", () => {
    expect(onDatabase({ connectionString: "postgres://u:p@h:5433/base" }, "other", "-c x=1")).toEqual({
        connectionString: "postgres://u:p@h:5433/other",
        options: "-c x=1",
    });
    expect(onDatabase({ host: "h", port: 1, user: "u", password: "p", database: "base" }, "other")).toEqual({
        host: "h",
        port: 1,
        user: "u",
        password: "p",
        database: "other",
        options: undefined,
    });
});
