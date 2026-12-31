import { afterEach, beforeEach, describe, expect, onTestFinished, setSystemTime, spyOn, test } from "bun:test";

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, statfsSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ok } from "neverthrow";
import { z } from "zod";

import { env } from "../../lib/env.ts";
import { present } from "../../lib/present.ts";
import { freshDb, resetDb } from "../../test_support/db.ts";
import { parsedJson } from "../../test_support/json.ts";
import { captureLog } from "../../test_support/log_capture.ts";
import { stringContaining } from "../../test_support/matchers.ts";
import { db } from "../primary.ts";
import { ensureDir, flushCommits, tryMutation, wipeDeletedText, withTransaction } from "../util.ts";

let root: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "inflexa-ensure-dir-"));
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

describe("ensureDir", () => {
    test("makes the parent folders of a path two folders deep, and not the path itself", () => {
        const path = join(root, "a", "b", "primary.db");

        ensureDir(path);

        expect(statSync(join(root, "a", "b")).isDirectory()).toBe(true);
        expect(existsSync(path)).toBe(false);
    });

    test("an existing folder is not an error", () => {
        const path = join(root, "a", "b", "primary.db");
        ensureDir(path);

        expect(() => ensureDir(path)).not.toThrow();
        expect(statSync(join(root, "a", "b")).isDirectory()).toBe(true);
    });

    test("makes the folders in the process, because win32 has no mkdir program", () => {
        const spawn = spyOn(Bun, "spawnSync");
        try {
            ensureDir(join(root, "a", "b", "primary.db"));
            expect(spawn.mock.calls.length).toBe(0);
        } finally {
            spawn.mockRestore();
        }
    });

    test("a parent that cannot be made is not an error: the open of the database reports it", () => {
        const blocker = join(root, "file");
        writeFileSync(blocker, "x");

        expect(() => ensureDir(join(blocker, "sub", "primary.db"))).not.toThrow();
    });
});

describe("db", () => {
    afterEach(resetDb);

    test("scenario: PRAGMAs applied on fresh connection", () => {
        const conn = freshDb();
        const names = ["busy_timeout", "journal_mode", "synchronous", "checkpoint_fullfsync", "cache_size", "foreign_keys"];

        expect(names.map((name) => conn.query(`PRAGMA ${name}`).values()[0]?.[0])).toEqual([60_000, "wal", 1, 1, -64_000, 1]);
    });
});

describe("flushCommits", () => {
    let conn: Database;
    beforeEach(() => {
        conn = freshDb();
    });
    afterEach(resetDb);

    const addProject = (id: string): void => {
        conn.query("INSERT INTO projects (id, created_at, updated_at, name) VALUES (?1, 1, 1, ?1)").run(id);
    };

    test("scenario: A flush of the last commits", () => {
        addProject("p1");
        flushCommits("flush")._unsafeUnwrap();

        // Windows and a POSIX system both refuse the flush of a file that only opens for reads.
        chmodSync(`${env.dbPath}-wal`, 0o400);
        expect(flushCommits("flush")._unsafeUnwrapErr()).toMatchObject({ type: "mutation_failed", op: "flush" });
        chmodSync(`${env.dbPath}-wal`, 0o600);
        flushCommits("flush")._unsafeUnwrap();
    });

    test("scenario: A database with no WAL", () => {
        conn.run("PRAGMA journal_mode = DELETE");
        addProject("p1");
        // A file that an earlier run left there proves nothing.
        writeFileSync(`${env.dbPath}-wal`, "");

        const failed = flushCommits("flush")._unsafeUnwrapErr();

        expect(failed).toMatchObject({ type: "mutation_failed", op: "flush", cause: { message: stringContaining("has the journal mode delete and no WAL") } });
    });

    // Windows lets only an administrator or a developer mode make a link.
    test.skipIf(process.platform === "win32")("scenario: A database file that is a link", () => {
        resetDb();
        const target = join(root, "agent.db");
        writeFileSync(target, "");
        symlinkSync(target, env.dbPath);
        conn = db()._unsafeUnwrap();
        addProject("p1");
        expect(existsSync(`${env.dbPath}-wal`)).toBe(false);

        flushCommits("flush")._unsafeUnwrap();
    });
});

describe("a write that waits for the write lock", () => {
    const ADD_PROJECT = "INSERT INTO projects (id, created_at, updated_at, name) VALUES ('p1', 1, 1, 'P1')";
    let conn: Database;
    beforeEach(() => {
        conn = freshDb();
        setSystemTime(new Date(1_000));
    });
    afterEach(() => {
        setSystemTime();
        resetDb();
    });

    /** Lets `ms` go by, as a wait for the lock does. */
    const pass = (ms: number): void => {
        setSystemTime(new Date(Date.now() + ms));
    };
    /** The lines of `write` in the log. */
    const linesOf = async (write: () => unknown): Promise<unknown[]> => {
        const log = captureLog();
        write();
        await log.stop();
        return log.lines.map((line) =>
            parsedJson(line, z.object({ level: z.number(), module: z.string(), op: z.string(), durationMs: z.number(), msg: z.string() })),
        );
    };
    const lineOf = (op: string, durationMs: number): unknown => ({
        level: 40,
        module: "db",
        op,
        durationMs,
        msg: stringContaining("Another Inflexa process (the server that removes deleted text, `inflexa setup`, or `inflexa store`) or another program"),
    });

    test("of more than 10 s has one line that says who can hold the lock, and a shorter one has none", async () => {
        const write = (ms: number) => () => tryMutation("write", () => pass(ms))._unsafeUnwrap();

        expect(await linesOf(write(10_000))).toEqual([]);
        expect(await linesOf(write(10_001))).toEqual([lineOf("write", 10_001)]);
    });

    test("has the line also when it fails", async () => {
        conn.run(ADD_PROJECT);
        const lines = await linesOf(() => {
            const failed = tryMutation("write", () => {
                pass(60_000);
                conn.run(ADD_PROJECT);
            })._unsafeUnwrapErr();
            expect(failed).toMatchObject({ type: "constraint_violation", constraint: "unique" });
        });

        expect(lines).toEqual([lineOf("write", 60_000)]);
    });

    test("has one line for a transaction, and none for a write in it", async () => {
        const lines = await linesOf(() =>
            withTransaction("transaction", () =>
                tryMutation("write", () => pass(11_000)).andThen(() => withTransaction("inner", () => ok(pass(11_000)))),
            )._unsafeUnwrap(),
        );

        expect(lines).toEqual([lineOf("transaction", 22_000)]);
    });

    test("has no line for a cleanup, which is long by itself", async () => {
        const disk = spyOn(fs, "statfsSync").mockImplementation(() => {
            pass(11_000);
            throw new Error("no answer");
        });
        onTestFinished(() => disk.mockRestore());

        expect(await linesOf(() => wipeDeletedText("wipe")._unsafeUnwrap())).toEqual([]);
        expect(disk).toHaveBeenCalledTimes(1);
    });
});

// The test of the bytes is beside the tests of the provenance log, because it needs a log.
describe("wipeDeletedText", () => {
    const BUSY = "another connection reads or writes the database and holds the `-wal` file";
    afterEach(resetDb);

    test.each([
        ["reads", "BEGIN"],
        ["writes", "BEGIN IMMEDIATE"],
    ])("is an error while another connection %s, and the next call is good", (_does, begin) => {
        const conn = freshDb();
        conn.run("PRAGMA busy_timeout = 0");
        conn.run("INSERT INTO projects (id, created_at, updated_at, name) VALUES ('p1', 1, 1, 'P1')");
        const other = new Database(env.dbPath);
        other.run(begin);
        other.query("SELECT id FROM projects").all();

        const failed = wipeDeletedText("wipe")._unsafeUnwrapErr();
        other.run("ROLLBACK");
        other.close();

        expect(failed).toMatchObject({ type: "mutation_failed", op: "wipe", cause: { message: BUSY } });
        wipeDeletedText("wipe")._unsafeUnwrap();
        expect(statSync(`${env.dbPath}-wal`).size).toBe(0);
    });

    test("the failed tries during one long read add one copy of the database to the `-wal` file at most, and the next call after it is good", () => {
        const conn = freshDb();
        conn.run("PRAGMA busy_timeout = 0");
        conn.run("PRAGMA wal_checkpoint(TRUNCATE)");
        const walSize = (): number => statSync(`${env.dbPath}-wal`).size;
        const other = new Database(env.dbPath);
        other.run("BEGIN");
        other.query("SELECT id FROM projects").all();

        // A read that starts on an empty `-wal` file passes the look before the first `VACUUM`.
        const tries = [1, 2, 3, 4].map(() => ({ error: wipeDeletedText("wipe")._unsafeUnwrapErr(), size: walSize() }));
        other.run("ROLLBACK");
        other.close();

        const copy = present(tries[0]).size;
        expect(copy).toBeGreaterThan(0);
        expect(tries.map(({ size }) => size)).toEqual([copy, copy, copy, copy]);
        for (const { error } of tries) expect(error).toMatchObject({ type: "mutation_failed", op: "wipe", cause: { message: BUSY } });
        wipeDeletedText("wipe")._unsafeUnwrap();
        expect(walSize()).toBe(0);
    });

    test("the cleanup waits 5 s at most, and then the connection waits as before, also after an error", () => {
        const conn = freshDb();
        const space = statfsSync(root);
        const waits: unknown[] = [];
        const readWait = (): unknown => waits.push(conn.query("PRAGMA busy_timeout").values()[0]?.[0]);
        const disk = spyOn(fs, "statfsSync").mockImplementation(() => {
            readWait();
            throw new Error("no answer");
        });
        onTestFinished(() => disk.mockRestore());

        wipeDeletedText("wipe")._unsafeUnwrap();
        readWait();
        conn.run("PRAGMA busy_timeout = 7");
        wipeDeletedText("wipe")._unsafeUnwrap();
        readWait();
        conn.run("PRAGMA busy_timeout = 60000");
        disk.mockReturnValue(Object.assign(space, { bavail: 0 }));
        wipeDeletedText("wipe")._unsafeUnwrapErr();
        readWait();

        expect(waits).toEqual([5000, 60_000, 7, 7, 60_000]);
    });

    describe("the look at the free space", () => {
        let disk: ReturnType<typeof spyOn<typeof fs, "statfsSync">>;
        beforeEach(() => {
            disk = spyOn(fs, "statfsSync");
        });
        afterEach(() => {
            disk.mockRestore();
        });

        /** Gives `free` bytes for each disk, in blocks of 2 bytes. */
        const diskHas = (free: number): unknown => disk.mockReturnValue(Object.assign(statfsSync(root), { bavail: free / 2, bsize: 2 }));

        test("after a large delete, a disk needs 2 times the pages in use, and less is an error before the `VACUUM`", () => {
            const conn = freshDb();
            wipeDeletedText("wipe")._unsafeUnwrap();
            // The file has no free page now.
            const used = statSync(env.dbPath).size;
            conn.run("CREATE TABLE filler (text BLOB)");
            conn.run("INSERT INTO filler (text) VALUES (zeroblob(2000000))");
            conn.run("PRAGMA wal_checkpoint(TRUNCATE)");
            conn.run("DROP TABLE filler");
            expect(statSync(`${env.dbPath}-wal`).size).toBeGreaterThan(0);
            const freePages = (): unknown => conn.query("PRAGMA freelist_count").values()[0]?.[0];
            const free = freePages();
            expect(free).toBeGreaterThan(0);
            const needed = 2 * used + 24 * (used / 4096);
            expect(needed).toBeLessThan(statSync(env.dbPath).size);
            // The path of SQLite, because `env.dbPath` can have a link or a short name of Windows in it.
            const { file } = present(conn.query<{ file: string }, []>("SELECT file FROM pragma_database_list WHERE name = 'main'").get());

            diskHas(needed - 2);
            expect(wipeDeletedText("wipe")._unsafeUnwrapErr()).toMatchObject({
                type: "mutation_failed",
                op: "wipe",
                cause: {
                    message: stringContaining(`needs ${needed} bytes of free space in ${dirname(file)}, and it has ${needed - 2} bytes`),
                },
            });
            // The look counts the bytes that the cut of the `-wal` file gives back, and no `VACUUM` ran.
            expect([statSync(`${env.dbPath}-wal`).size, freePages()]).toEqual([0, free]);

            diskHas(needed);
            wipeDeletedText("wipe")._unsafeUnwrap();
            expect(statSync(`${env.dbPath}-wal`).size).toBe(0);
        });

        test("a disk that does not tell its free space gives no error", () => {
            freshDb();
            disk.mockImplementation(() => {
                throw new Error("no answer");
            });

            wipeDeletedText("wipe")._unsafeUnwrap();

            expect(disk).toHaveBeenCalledTimes(1);
        });

        // Windows lets only an administrator or a developer mode make a link.
        test.skipIf(process.platform === "win32")("the disk is the one of the target when the database file is a link", () => {
            resetDb();
            writeFileSync(join(root, "agent.db"), "");
            symlinkSync(join(root, "agent.db"), env.dbPath);
            db()._unsafeUnwrap();

            wipeDeletedText("wipe")._unsafeUnwrap();

            expect(disk.mock.calls.map(([path]) => path)).toEqual([realpathSync(root)]);
        });
    });
});
