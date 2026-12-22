import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { migrations, runMigrations } from "../primary_migrations.ts";

// Each test seeds a database at the version before the migration of `staged_files`, then applies it. The connection
// enforces foreign keys while it migrates, as `db()` does. The test finds the migration by its statement, thus it holds
// no version number.

const STAGED_FILES = migrations.find((m) => m.up.includes("CREATE TABLE staged_files"))?.version ?? Number.NaN;
const BEFORE = migrations.filter((m) => m.version < STAGED_FILES);
const THROUGH = migrations.filter((m) => m.version <= STAGED_FILES);

/** A database with a project, its source, and one live item with a state, then the migration. */
function migrated(): Database {
    const db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    runMigrations(db, BEFORE)._unsafeUnwrap();
    db.run("INSERT INTO projects (id, created_at, updated_at, name, description, tags) VALUES ('p1', 1, 1, 'P1', NULL, '')");
    db.run("INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES ('s1', 1, 1, 'local', 'p1')");
    db.run(
        "INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, source_id) VALUES ('i1', 1, 1, '/a/x.csv', 'x.csv', 'x.csv/', 0, 's1')",
    );
    db.run("INSERT INTO source_item_states (state, staged_files, staged_bytes, skipped_files, refused_files, item_id) VALUES ('staged', 1, 9, 0, 0, 'i1')");
    runMigrations(db, THROUGH)._unsafeUnwrap();
    return db;
}

type SqlValue = string | number | null;
type Row = Partial<Record<"path" | "versionTag" | "sizeBytes" | "sha256" | "stagedAt" | "sourceId", SqlValue>>;

/** Inserts one record with the given values over a valid one. */
function insert(db: Database, row: Row = {}): void {
    const values: Record<keyof Row, SqlValue> = {
        path: "a.csv",
        versionTag: "1:1:1",
        sizeBytes: 1,
        sha256: "a".repeat(64),
        stagedAt: 1,
        sourceId: "s1",
        ...row,
    };
    db.query("INSERT INTO staged_files (path, version_tag, size_bytes, sha256, staged_at, source_id) VALUES (?, ?, ?, ?, ?, ?)").run(...Object.values(values));
}

describe("the migration of staged_files", () => {
    test("makes an empty table, and changes no row of an earlier table", () => {
        const db = migrated();

        expect(db.query("SELECT COUNT(*) AS n FROM staged_files").all()).toEqual([{ n: 0 }]);
        expect(db.query("SELECT id FROM source_items").all()).toEqual([{ id: "i1" }]);
        expect(db.query("SELECT item_id FROM source_item_states").all()).toEqual([{ item_id: "i1" }]);
        expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(db.query("SELECT MAX(version) AS v FROM _migrations").all()).toEqual([{ v: STAGED_FILES }]);
    });

    test("holds its columns in the house order, with the key on the source and the path", () => {
        const db = migrated();

        expect(db.query("SELECT name, pk FROM pragma_table_info('staged_files') ORDER BY cid").all()).toEqual([
            { name: "path", pk: 2 },
            { name: "version_tag", pk: 0 },
            { name: "size_bytes", pk: 0 },
            { name: "sha256", pk: 0 },
            { name: "staged_at", pk: 0 },
            { name: "source_id", pk: 1 },
        ]);
        insert(db);
        expect(() => insert(db)).toThrow("UNIQUE constraint failed: staged_files.source_id, staged_files.path");
    });

    test.each<[string, Row]>([
        ["an empty path", { path: "" }],
        ["an empty version tag", { versionTag: "" }],
        ["a negative size", { sizeBytes: -1 }],
        ["a size that is no number", { sizeBytes: "large" }],
        ["a short hash", { sha256: "a".repeat(63) }],
        ["a long hash", { sha256: "a".repeat(65) }],
        ["an upper-case hash", { sha256: "A".repeat(64) }],
        ["a hash with no staged time", { stagedAt: null }],
        ["a staged time with no hash", { sha256: null }],
    ])("refuses %s", (_, row) => {
        expect(() => insert(migrated(), row)).toThrow("CHECK constraint failed");
    });

    test.each<[string, Row]>([
        ["a NULL path", { path: null }],
        ["a NULL version tag", { versionTag: null }],
        ["a NULL size", { sizeBytes: null }],
        ["a NULL source", { sourceId: null }],
    ])("refuses %s", (_, row) => {
        expect(() => insert(migrated(), row)).toThrow("NOT NULL constraint failed");
    });

    test("takes a size of 0, and a record with no hash and no staged time", () => {
        const db = migrated();

        insert(db, { path: "empty", sizeBytes: 0 });
        insert(db, { path: "cleared", sha256: null, stagedAt: null });

        expect(db.query("SELECT COUNT(*) AS n FROM staged_files").all()).toEqual([{ n: 2 }]);
    });

    test("the delete of a source deletes its records, and a record of no source fails", () => {
        const db = migrated();
        insert(db);

        expect(() => insert(db, { sourceId: "s-none" })).toThrow("FOREIGN KEY constraint failed");
        db.run("DELETE FROM sources WHERE id = 's1'");

        expect(db.query("SELECT COUNT(*) AS n FROM staged_files").all()).toEqual([{ n: 0 }]);
    });
});
