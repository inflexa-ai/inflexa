import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { env } from "../../lib/env.ts";
import { freshDb, resetDb } from "../../test_support/db.ts";
import { stringContaining } from "../../test_support/matchers.ts";
import { db } from "../primary.ts";
import { ensureDir, flushCommits } from "../util.ts";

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

        expect(names.map((name) => conn.query(`PRAGMA ${name}`).values()[0]?.[0])).toEqual([5000, "wal", 1, 1, -64_000, 1]);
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
