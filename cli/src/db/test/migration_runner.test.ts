import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { env } from "../../lib/env.ts";
import { instanceLockHolder, instanceLockPath } from "../../lib/lock.ts";
import { present } from "../../lib/present.ts";
import { parsedJson } from "../../test_support/json.ts";
import { captureLog } from "../../test_support/log_capture.ts";
import { stringContaining } from "../../test_support/matchers.ts";
import { DEFAULT_MIGRATE_OPTS, migrations, runMigrations, type MigrateOpts } from "../primary_migrations.ts";

const MIGRATE_LOCK_KEY = "db-migrate";

let dir: string;
let dbPath: string;
let open: Database[];

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inflexa-runner-"));
    dbPath = join(dir, "agent.db");
    open = [];
});

afterEach(() => {
    for (const conn of open) conn.close();
    rmSync(instanceLockPath(MIGRATE_LOCK_KEY), { force: true });
    rmSync(dir, { recursive: true, force: true });
});

/** A connection to the database file of the test, set up as `db()` sets up the shared one. */
/** The migrations up to 14, the ones that this file tests. A later migration has its own file. */
const through14 = migrations.filter((m) => m.version <= 14);

function connect(): Database {
    const conn = new Database(dbPath);
    conn.run("PRAGMA journal_mode = WAL");
    conn.run("PRAGMA busy_timeout = 5000");
    conn.run("PRAGMA foreign_keys = ON");
    open.push(conn);
    return conn;
}

/** The database file of the test at version 13, with one analysis and one input. */
function v13Db(): Database {
    const conn = connect();
    runMigrations(
        conn,
        migrations.filter((m) => m.version <= 13),
    )._unsafeUnwrap();
    conn.run("INSERT INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES ('anc', 1, 1, '/data/trial', 1, 1)");
    conn.run("INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id) VALUES ('a1', 1, 1, 'A1', 'a1', 'anc')");
    conn.run("INSERT INTO analysis_inputs (path, is_dir, analysis_id, anchor_id) VALUES ('counts.csv', 0, 'a1', 'anc')");
    return conn;
}

function versionOf(conn: Database): number {
    return conn.query<{ v: number | null }, []>("SELECT MAX(version) AS v FROM _migrations").get()?.v ?? 0;
}

/** The version and the tables of a database file, read in a read-only connection. */
function readFile(path: string): { version: number; tables: string[] } {
    const conn = new Database(path, { readonly: true });
    try {
        const tables = conn
            .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .all()
            .map((r) => r.name);
        return { version: versionOf(conn), tables };
    } finally {
        conn.close();
    }
}

function partialFiles(): string[] {
    return readdirSync(dir).filter((name) => name.endsWith(".partial"));
}

/** Writes a lock file of `db-migrate` that names the parent process: a live holder that is not this process. */
function seedForeignHolder(): number {
    mkdirSync(env.locksDir, { recursive: true });
    writeFileSync(instanceLockPath(MIGRATE_LOCK_KEY), `${process.ppid}\n`);
    return process.ppid;
}

/** Options with a clock that only the waits of the runner move, so a wait of 20 s takes no time. */
function fakeClockOpts(onSleep: (call: number) => void = () => undefined): MigrateOpts & { sleeps: () => number; waitedMs: () => number } {
    let now = 1_000_000;
    let sleeps = 0;
    return {
        ...DEFAULT_MIGRATE_OPTS,
        now: () => now,
        sleepSync: (ms) => {
            sleeps += 1;
            now += ms;
            onSleep(sleeps);
        },
        sleeps: () => sleeps,
        waitedMs: () => now - 1_000_000,
    };
}

describe("a migration can run a code step in its transaction", () => {
    test("a failed code step rolls back the SQL, records no version, and gives migration_failed", () => {
        const conn = v13Db();
        const failing = [
            ...migrations.filter((m) => m.version <= 13),
            {
                version: 14,
                up: "ALTER TABLE projects ADD COLUMN probe TEXT;",
                run: (): void => {
                    throw new Error("the code step failed");
                },
            },
        ];

        const result = runMigrations(conn, failing);

        expect(result._unsafeUnwrapErr()).toMatchObject({
            type: "migration_failed",
            message: "migration 14 failed, and the database stays at its last version",
        });
        const columns = conn
            .query<{ name: string }, []>("PRAGMA table_info(projects)")
            .all()
            .map((c) => c.name);
        expect(columns).not.toContain("probe");
        expect(versionOf(conn)).toBe(13);
        expect(instanceLockHolder(MIGRATE_LOCK_KEY)).toBeNull();
    });
});

describe("migration 14 keeps a copy of the database", () => {
    test("the copy is the rollback: agent.db.pre-14 is at version 13 with analysis_inputs, and no partial file stays", () => {
        const conn = v13Db();

        runMigrations(conn, through14)._unsafeUnwrap();

        const copy = readFile(join(dir, "agent.db.pre-14"));
        expect(copy.version).toBe(13);
        expect(copy.tables).toContain("analysis_inputs");
        expect(partialFiles()).toEqual([]);
        expect(versionOf(conn)).toBe(14);
        expect(instanceLockHolder(MIGRATE_LOCK_KEY)).toBeNull();
    });

    test("a stale copy is replaced by the database as it was at this start", () => {
        const conn = v13Db();
        const stale = new Database(join(dir, "agent.db.pre-14"));
        stale.run("CREATE TABLE stale_marker (x)");
        stale.close();

        runMigrations(conn, through14)._unsafeUnwrap();

        const copy = readFile(join(dir, "agent.db.pre-14"));
        expect(copy.tables).not.toContain("stale_marker");
        expect(copy.version).toBe(13);
        expect(copy.tables).toContain("analysis_inputs");
    });

    test("a partial file of a crash is deleted and logged at warn, and the copy is at version 13", async () => {
        const conn = v13Db();
        const stalePartial = join(dir, "agent.db.pre-14.019b2a6e-0000-7000-8000-000000000000.partial");
        writeFileSync(stalePartial, Buffer.alloc(4096, 1));
        const log = captureLog();

        runMigrations(conn, through14)._unsafeUnwrap();
        await log.stop();

        expect(existsSync(stalePartial)).toBe(false);
        const lines = log.lines.map((line) => parsedJson(line, z.object({ level: z.number(), path: z.string().optional(), bytes: z.number().optional() })));
        expect(lines).toContainEqual({ level: 40, path: stalePartial, bytes: 4096 });
        expect(readFile(join(dir, "agent.db.pre-14")).version).toBe(13);
        expect(partialFiles()).toEqual([]);
    });

    test("a lock that failed open deletes no partial file", () => {
        const conn = v13Db();
        const otherPartial = join(dir, "agent.db.pre-14.019b2a6e-1111-7000-8000-000000000000.partial");
        writeFileSync(otherPartial, "the copy of another process");
        // A file at the path of the lock folder makes each lock write fail with ENOTDIR, the fail-open path
        // of the lock, also for a root user that a mode bit would not stop.
        const aside = `${env.locksDir}.aside-${process.pid}`;
        const hadLocks = existsSync(env.locksDir);
        if (hadLocks) renameSync(env.locksDir, aside);
        writeFileSync(env.locksDir, "not a folder");
        try {
            runMigrations(conn, through14)._unsafeUnwrap();
        } finally {
            rmSync(env.locksDir, { force: true });
            if (hadLocks) renameSync(aside, env.locksDir);
        }

        expect(existsSync(otherPartial)).toBe(true);
        expect(readFile(join(dir, "agent.db.pre-14")).version).toBe(13);
        expect(versionOf(conn)).toBe(14);
    });

    test("a copy at version 14 is not kept: the partial file goes, the earlier copy stays, and migration 14 applies once", () => {
        const conn = v13Db();
        const earlier = new Database(join(dir, "agent.db.pre-14"));
        earlier.run("CREATE TABLE _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
        earlier.run("INSERT INTO _migrations VALUES (13, 1)");
        earlier.run("CREATE TABLE earlier_marker (x)");
        earlier.close();
        const migration14 = present(migrations.find((m) => m.version === 14));
        // The picture of a lock that failed open: another process commits migration 14 after this runner read
        // version 13 under its lock, and before its copy.
        const opts: MigrateOpts = {
            ...DEFAULT_MIGRATE_OPTS,
            copyDatabase: (db, target) => {
                const other = connect();
                other
                    .transaction(() => {
                        other.run(migration14.up);
                        migration14.run?.(other);
                        other.query("INSERT INTO _migrations (version, applied_at) VALUES (14, ?)").run(Date.now());
                    })
                    .immediate();
                DEFAULT_MIGRATE_OPTS.copyDatabase(db, target);
            },
        };

        runMigrations(conn, through14, opts)._unsafeUnwrap();

        expect(partialFiles()).toEqual([]);
        const copy = readFile(join(dir, "agent.db.pre-14"));
        expect(copy.version).toBe(13);
        expect(copy.tables).toContain("earlier_marker");
        expect(conn.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM _migrations WHERE version = 14").get()?.n).toBe(1);
        expect(versionOf(conn)).toBe(14);
    });

    test("a new database gets no copy", () => {
        const conn = connect();

        runMigrations(conn, through14)._unsafeUnwrap();

        expect(existsSync(join(dir, "agent.db.pre-14"))).toBe(false);
        expect(versionOf(conn)).toBe(14);
    });

    // A root user opens a folder with no read bit, thus the mode cannot refuse an open of the folder.
    test.skipIf(process.getuid?.() === 0)("on Windows the runner does no sync of the folder, and migration 14 applies", () => {
        const conn = v13Db();
        const platform = present(Object.getOwnPropertyDescriptor(process, "platform"));
        // With no read bit on the folder, an open of the folder for its sync fails, thus only a skipped sync lets the
        // migration pass. The platform reads win32 from the copy on, so that the lock of the runner is not changed.
        const opts: MigrateOpts = {
            ...DEFAULT_MIGRATE_OPTS,
            copyDatabase: (db, target) => {
                DEFAULT_MIGRATE_OPTS.copyDatabase(db, target);
                chmodSync(dir, 0o300);
                Object.defineProperty(process, "platform", { ...platform, value: "win32" });
            },
        };

        try {
            runMigrations(conn, through14, opts)._unsafeUnwrap();
        } finally {
            Object.defineProperty(process, "platform", platform);
            chmodSync(dir, 0o700);
        }

        expect(readFile(join(dir, "agent.db.pre-14")).version).toBe(13);
        expect(partialFiles()).toEqual([]);
        expect(versionOf(conn)).toBe(14);
    });
});

describe("a failed copy refuses the migration", () => {
    test("a copy whose content does not sync gives migration_failed, gets no name, and applies nothing", () => {
        const conn = v13Db();
        const cause = new Error("EIO: i/o error, fsync");
        const sync = spyOn(nodeFs, "fsyncSync").mockImplementation(() => {
            throw cause;
        });
        try {
            expect(runMigrations(conn, through14, DEFAULT_MIGRATE_OPTS)._unsafeUnwrapErr()).toMatchObject({
                type: "migration_failed",
                message: stringContaining("failed, and no migration ran (EIO: i/o error, fsync). "),
                cause,
            });
        } finally {
            sync.mockRestore();
        }
        expect(readdirSync(dir).filter((name) => name.includes("pre-14"))).toEqual([]);
        expect(versionOf(conn)).toBe(13);
    });

    test("a copy that fails with SQLITE_FULL gives migration_failed with the size, leaves no partial file, and applies nothing", () => {
        const conn = v13Db();
        const bound = statSync(dbPath).size + (existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0);
        const opts: MigrateOpts = {
            ...DEFAULT_MIGRATE_OPTS,
            copyDatabase: (_db, target) => {
                writeFileSync(target, Buffer.alloc(1024));
                throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
            },
        };

        const error = runMigrations(conn, through14, opts)._unsafeUnwrapErr();

        expect(error.type).toBe("migration_failed");
        if (error.type === "migration_failed") expect(error.message).toContain(`${bound} bytes of free space`);
        expect(partialFiles()).toEqual([]);
        expect(existsSync(join(dir, "agent.db.pre-14"))).toBe(false);
        expect(versionOf(conn)).toBe(13);
        expect(readFile(dbPath).tables).toContain("analysis_inputs");
        expect(instanceLockHolder(MIGRATE_LOCK_KEY)).toBeNull();
    });

    // A root user opens a folder with no read bit, thus the mode cannot refuse the sync.
    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "a folder that does not sync after the rename of the copy gives migration_failed with the path of the copy, keeps the copy, and applies nothing",
        () => {
            const conn = v13Db();
            // With no read bit on the folder, the rename of the copy passes and the open of the folder for its sync fails.
            const opts: MigrateOpts = {
                ...DEFAULT_MIGRATE_OPTS,
                copyDatabase: (db, target) => {
                    DEFAULT_MIGRATE_OPTS.copyDatabase(db, target);
                    chmodSync(dir, 0o300);
                },
            };

            let result: ReturnType<typeof runMigrations>;
            try {
                result = runMigrations(conn, through14, opts);
            } finally {
                chmodSync(dir, 0o700);
            }

            const copyPath = join(dir, "agent.db.pre-14");
            expect(result._unsafeUnwrapErr()).toMatchObject({
                type: "migration_failed",
                message:
                    `the copy of ${dbPath} is written at ${copyPath}, but the folder ${dir} did not sync, and no migration ran ` +
                    `(EACCES: permission denied, open '${dir}'). Start inflexa again`,
                cause: { code: "EACCES", syscall: "open", path: dir },
            });
            expect(readFile(copyPath).version).toBe(13);
            expect(partialFiles()).toEqual([]);
            expect(versionOf(conn)).toBe(13);
            expect(readFile(dbPath).tables).toContain("analysis_inputs");
            expect(instanceLockHolder(MIGRATE_LOCK_KEY)).toBeNull();
        },
    );
});

describe("two processes apply a migration once", () => {
    test("a second process waits, finds version 14 under the lock, writes no copy, applies nothing, and gives ok", () => {
        const second = v13Db();
        seedForeignHolder();
        let copies = 0;
        // The first process: at the first wait of the second, it applies migration 14 and ends, which frees the lock.
        const opts = fakeClockOpts((call) => {
            if (call !== 1) return;
            rmSync(instanceLockPath(MIGRATE_LOCK_KEY), { force: true });
            runMigrations(connect(), through14)._unsafeUnwrap();
        });
        const counting: MigrateOpts = {
            ...opts,
            copyDatabase: (db, target) => {
                copies += 1;
                DEFAULT_MIGRATE_OPTS.copyDatabase(db, target);
            },
        };

        const result = runMigrations(second, through14, counting);

        expect(result.isOk()).toBe(true);
        expect(opts.sleeps()).toBe(1);
        expect(copies).toBe(0);
        expect(second.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM _migrations WHERE version = 14").get()?.n).toBe(1);
        expect(readFile(join(dir, "agent.db.pre-14")).version).toBe(13);
    });

    test("a current database takes no lock and gives ok at once, while a live process holds the lock", () => {
        const conn = connect();
        runMigrations(conn, through14)._unsafeUnwrap();
        const holder = seedForeignHolder();
        const opts = fakeClockOpts();

        expect(runMigrations(conn, through14, opts).isOk()).toBe(true);

        expect(opts.sleeps()).toBe(0);
        expect(instanceLockHolder(MIGRATE_LOCK_KEY)).toBe(holder);
    });

    test("a newer process migrates above the newest version during the wait: this process applies nothing and gives the error (scenario: A database becomes newer during the wait)", () => {
        const conn = v13Db();
        const newer = connect();
        seedForeignHolder();
        const opts = fakeClockOpts(() => {
            newer.run("INSERT INTO _migrations (version, applied_at) VALUES (15, 1)");
            rmSync(instanceLockPath(MIGRATE_LOCK_KEY));
        });

        const error = runMigrations(conn, through14, opts)._unsafeUnwrapErr();

        expect(error.type).toBe("schema_too_new");
        const message = error.type === "schema_too_new" ? error.message : "";
        for (const part of ["version 15,", "version 14.", "`inflexa upgrade`"]) expect(message).toContain(part);
        expect(readFile(dbPath).tables).toContain("analysis_inputs");
        expect(conn.query("SELECT 1 FROM _migrations WHERE version = 14").get()).toBeNull();
    });

    test("a database above the newest version at the start of the runner gives the error, takes no lock, and does not change (scenario: A newer database is refused)", () => {
        const conn = v13Db();
        runMigrations(conn, migrations)._unsafeUnwrap();
        seedForeignHolder();
        const opts = fakeClockOpts();
        const before = conn.query("SELECT * FROM _migrations").all();

        expect(runMigrations(conn, through14, opts)._unsafeUnwrapErr().type).toBe("schema_too_new");

        expect(opts.sleeps()).toBe(0);
        expect(conn.query("SELECT * FROM _migrations").all()).toEqual(before);
    });

    test("a newer process that migrates and keeps the lock to the deadline gives the refusal, not the timeout (scenario: The lock times out on a newer database)", () => {
        const conn = v13Db();
        const newer = connect();
        seedForeignHolder();
        const opts = fakeClockOpts((call) => {
            if (call === 1) newer.run("INSERT INTO _migrations (version, applied_at) VALUES (15, 1)");
        });

        expect(runMigrations(conn, through14, opts)._unsafeUnwrapErr().type).toBe("schema_too_new");
    });

    test("a held lock times out after 20 s with a message that names the holder, and the database stays at version 13", () => {
        const conn = v13Db();
        const holder = seedForeignHolder();
        const opts = fakeClockOpts();

        const error = runMigrations(conn, through14, opts)._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "migration_failed", message: `process ${holder} migrates agent.db; start inflexa again after it ends` });
        expect(opts.waitedMs()).toBe(20_000);
        expect(opts.sleeps()).toBe(200);
        expect(versionOf(conn)).toBe(13);
        expect(existsSync(join(dir, "agent.db.pre-14"))).toBe(false);
        expect(instanceLockHolder(MIGRATE_LOCK_KEY)).toBe(holder);
    });
});
