/** The check that the pool of the harness is on the system database of DBOS (run-launch spec), on a real Postgres. */

import { describe, expect, it } from "bun:test";
import { Pool } from "pg";

import { poolConnectionEnv } from "../../__tests__/setup/dbos.js";
import { newDatabase } from "../../__tests__/setup/own-database.js";
import { getTestPool } from "../../__tests__/setup/postgres.js";
import { startSilentPostgres } from "../../lib/test/silent-server.js";
import { errorMessageOf } from "../../lib/thrown.js";
import { assertPoolOnDbosDatabase, type DbosConfig } from "../dbos.js";

function configOf(pool: Pool): DbosConfig {
    const { host, port, user, password, database } = poolConnectionEnv(pool);
    return {
        dbHost: host,
        dbPort: port,
        dbName: database,
        dbUser: user,
        dbPassword: password,
        dbSslMode: "disable",
        appName: "pool-database",
        executorId: "pool-database",
    };
}

describe("assertPoolOnDbosDatabase", () => {
    it("accepts a pool on the system database, also with a time zone of its own", async () => {
        const base = await getTestPool();
        const config = configOf(base);
        const elsewhere = new Pool({
            host: config.dbHost,
            port: Number(config.dbPort),
            user: config.dbUser,
            password: config.dbPassword,
            database: config.dbName,
            options: "-c TimeZone=Asia/Tokyo",
        });
        try {
            expect(await assertPoolOnDbosDatabase({ pool: elsewhere, config })).toBeUndefined();
        } finally {
            await elsewhere.end();
        }
    });

    it("refuses a pool on a different database of the same server, and names the two", async () => {
        const config = configOf(await getTestPool());
        const other = await newDatabase();
        try {
            const message = errorMessageOf(await assertPoolOnDbosDatabase({ pool: other.pool, config }).catch((cause: unknown) => cause));
            expect(message).toStartWith("The pool of the harness must connect to the system database of DBOS.");
            expect(message).toContain(`"${poolConnectionEnv(other.pool).database}"`);
            expect(message).toContain(`"${config.dbName}" on ${config.dbHost}:${config.dbPort}`);
        } finally {
            await other.drop();
        }
    });

    it("refuses a system database that does not answer, and keeps the password out of the message", async () => {
        const pool = await getTestPool();
        const config = { ...configOf(pool), dbName: "no_such_database", dbPassword: "a-secret-word" };
        const message = errorMessageOf(await assertPoolOnDbosDatabase({ pool, config }).catch((cause: unknown) => cause));
        expect(message).toContain('The system database "no_such_database"');
        expect(message).not.toContain("a-secret-word");
    });

    it("refuses a system database that cuts the connection during the check, and the process goes on", async () => {
        const pool = await getTestPool();
        const server = await startSilentPostgres("closes");
        try {
            const config = { ...configOf(pool), dbHost: "127.0.0.1", dbPort: String(server.port) };
            const message = errorMessageOf(await assertPoolOnDbosDatabase({ pool, config }).catch((cause: unknown) => cause));
            expect(message).toEndWith(`on 127.0.0.1:${String(server.port)} does not answer.`);
        } finally {
            await server.close();
        }
    });
});
