import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ok } from "neverthrow";

import { env } from "../../lib/env.ts";
import { ownProcessIdentity } from "../../lib/lock.ts";
import { resetDb } from "../../test_support/db.ts";
import { databaseBytes, NEWEST_VERSION, placeDatabase, recordVersion } from "../../test_support/schema_version.ts";
import { runStackChild, srcPath } from "../../test_support/stack_child.ts";
import { until } from "../../test_support/until.ts";
import type { DbError } from "../errors.ts";
import { db } from "../primary.ts";
import { tryMutation, tryQuery, withTransaction } from "../util.ts";

beforeEach(resetDb);
afterEach(resetDb);

function storedVersion(conn: Database): number | undefined {
    return conn.query<{ v: number }, []>("SELECT MAX(version) AS v FROM _migrations").get()?.v;
}

function expectRefusal(error: DbError): void {
    expect(error.type).toBe("schema_too_new");
    const message = error.type === "schema_too_new" ? error.message : "";
    for (const part of [`version ${NEWEST_VERSION + 1},`, `version ${NEWEST_VERSION}.`, "`inflexa upgrade`"]) expect(message).toContain(part);
}

describe("db() refuses a database of a newer CLI", () => {
    test("a WAL of a crash: no byte changes, also at a second call (scenario: A newer database with a WAL of a crash)", () => {
        placeDatabase(env.dbPath, NEWEST_VERSION + 1);
        const before = databaseBytes(env.dbPath);

        expectRefusal(db()._unsafeUnwrapErr());
        expectRefusal(db()._unsafeUnwrapErr());

        expect(databaseBytes(env.dbPath)).toEqual(before);
    });

    test("the journal mode DELETE: the mode and each byte stay (scenario: A newer database in a different journal mode)", () => {
        placeDatabase(env.dbPath, NEWEST_VERSION + 1, "DELETE");
        const before = databaseBytes(env.dbPath);

        expectRefusal(db()._unsafeUnwrapErr());

        expect(databaseBytes(env.dbPath)).toEqual(before);
    });

    test("a newer CLI that migrates during the lock wait and then crashes: no byte changes after the exit of the refused process (scenario: A refusal after the wait for the lock)", async () => {
        const dataHome = mkdtempSync(join(tmpdir(), "inflexa-late-refusal-"));
        try {
            const root = join(dataHome, "inflexa");
            const dbPath = join(root, "agent.dev.db");
            placeDatabase(dbPath, NEWEST_VERSION - 1);
            // This process holds the lock of the migration, thus the older process waits.
            const lockPath = join(root, "locks", "db-migrate.lock");
            mkdirSync(dirname(lockPath), { recursive: true });
            writeFileSync(lockPath, JSON.stringify(ownProcessIdentity()));
            const older = runStackChild(
                `
                await import(${JSON.stringify(srcPath("extensions/index.ts"))});
                const { db } = await import(${JSON.stringify(srcPath("db/primary.ts"))});
                console.log(db().match(() => "opened", (e) => e.type));
                `,
                { vars: { XDG_DATA_HOME: dataHome, LOCALAPPDATA: dataHome }, killAfterMs: 25_000 },
            );
            // `placeDatabase` leaves no `-shm` file: the first read of the older process makes it.
            await until(() => existsSync(`${dbPath}-shm`), 10_000);
            // The kill leaves the commit in the WAL.
            await runStackChild(
                `
                const { Database } = await import("bun:sqlite");
                new Database(${JSON.stringify(dbPath)}).run("INSERT INTO _migrations (version, applied_at) VALUES (${NEWEST_VERSION + 1}, 1)");
                process.kill(process.pid, "SIGKILL");
                `,
                { vars: {} },
            );
            const before = databaseBytes(dbPath);
            rmSync(lockPath);

            expect((await older).stdout.trim()).toBe("schema_too_new");
            expect(before.wal?.length).toBeGreaterThan(0);
            expect(databaseBytes(dbPath)).toEqual(before);
        } finally {
            rmSync(dataHome, { recursive: true, force: true });
        }
    }, 30_000);
});

describe("db() cannot read the schema version", () => {
    test("a WAL of a crash: no byte changes after the exit of the process (scenario: The read of the schema version fails)", async () => {
        const dataHome = mkdtempSync(join(tmpdir(), "inflexa-failed-read-"));
        try {
            const dbPath = join(dataHome, "inflexa", "agent.dev.db");
            placeDatabase(dbPath, NEWEST_VERSION);
            // The kill leaves the commit in the WAL.
            await runStackChild(
                `
                const { Database } = await import("bun:sqlite");
                new Database(${JSON.stringify(dbPath)}).run("ALTER TABLE _migrations RENAME COLUMN version TO other");
                process.kill(process.pid, "SIGKILL");
                `,
                { vars: {} },
            );
            const before = databaseBytes(dbPath);

            const child = await runStackChild(
                `
                await import(${JSON.stringify(srcPath("extensions/index.ts"))});
                const { db } = await import(${JSON.stringify(srcPath("db/primary.ts"))});
                console.log(db().match(() => "opened", (e) => e.type + ": " + e.cause.message));
                `,
                { vars: { XDG_DATA_HOME: dataHome, LOCALAPPDATA: dataHome }, killAfterMs: 25_000 },
            );

            expect(child.stdout.trim()).toBe("connection_failed: no such column: version");
            expect(before.wal?.length).toBeGreaterThan(0);
            expect(databaseBytes(dbPath)).toEqual(before);
        } finally {
            rmSync(dataHome, { recursive: true, force: true });
        }
    }, 30_000);
});

describe("an open connection refuses a database that a newer CLI migrated (scenario: A newer CLI migrates under an open connection)", () => {
    test("a read, a write, and a transaction each give the error, and no row is written", () => {
        const conn = db()._unsafeUnwrap();
        const insert = "INSERT INTO projects (id, created_at, updated_at, name) VALUES ('p1', 1, 1, 'P1')";
        const newer = new Database(env.dbPath);
        recordVersion(newer, NEWEST_VERSION + 1);
        newer.close();

        expectRefusal(tryQuery("read", (c) => c.query("SELECT 1").get())._unsafeUnwrapErr());
        expectRefusal(tryMutation("write", (c) => c.run(insert))._unsafeUnwrapErr());
        expectRefusal(withTransaction("transaction", () => ok(conn.run(insert)))._unsafeUnwrapErr());

        expect(conn.query("SELECT 1 FROM projects WHERE id = 'p1'").get()).toBeNull();
    });
});

describe("db() opens each supported database", () => {
    test("a database at the newest version opens, in the WAL mode", () => {
        placeDatabase(env.dbPath, NEWEST_VERSION, "DELETE");
        const conn = db()._unsafeUnwrap();
        expect(storedVersion(conn)).toBe(NEWEST_VERSION);
        expect(conn.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    });

    test("an older database migrates to the newest version", () => {
        placeDatabase(env.dbPath, NEWEST_VERSION - 1);
        expect(storedVersion(db()._unsafeUnwrap())).toBe(NEWEST_VERSION);
    });
});
