import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { migrations, runMigrations } from "../primary_migrations.ts";

// Each test seeds a database at version 15 as an installed user has it, then applies migration 16. The connection
// enforces foreign keys while it migrates, as `db()` does.

const TO_V16 = migrations.filter((m) => m.version <= 16);

function v15Db(): Database {
    const db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    runMigrations(
        db,
        migrations.filter((m) => m.version <= 15),
    )._unsafeUnwrap();
    return db;
}

/** A project with one source, a live folder item with the consent and a state, a live file item, and a tombstone. */
function seed(db: Database): void {
    db.run("INSERT INTO projects (id, created_at, updated_at, name, description, tags) VALUES ('p1', 1, 1, 'P1', NULL, '')");
    db.run("INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES ('s1', 1, 1, 'local', 'p1')");
    const item = db.query(
        "INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, removed_at, copy_allowed, source_id) VALUES (?, 2, 3, ?, ?, ?, ?, ?, ?, 's1')",
    );
    item.run("i-dir", "/a/dir", "dir", "dir/", 1, null, 1);
    item.run("i-file", "/a/x.csv", "a/x.csv", "a/x.csv/", 0, null, 0);
    item.run("i-gone", "/a/gone.csv", "a/gone.csv", "a/gone.csv/", 0, 9, 0);
    db.run("INSERT INTO source_item_states (state, staged_files, staged_bytes, skipped_files, refused_files, item_id) VALUES ('staged', 3, 90, 1, 2, 'i-dir')");
}

function migrated(): Database {
    const db = v15Db();
    seed(db);
    runMigrations(db, TO_V16)._unsafeUnwrap();
    return db;
}

const ITEM_COLUMNS = "id, created_at, updated_at, path, entry, entry_key, is_dir, removed_at, copy_allowed, source_id";

describe("migration 16 — the standing item, the download folder, and the copy answer", () => {
    test("each item gets standing 0, each project gets no folder and no answer, and the other columns do not change", () => {
        const db = v15Db();
        seed(db);
        const items = (): unknown[] => db.query(`SELECT ${ITEM_COLUMNS} FROM source_items ORDER BY id`).all();
        const before = items();
        expect(before).toHaveLength(3);

        runMigrations(db, TO_V16)._unsafeUnwrap();

        expect(items()).toEqual(before);
        expect(db.query("SELECT id, standing FROM source_items ORDER BY id").all()).toEqual([
            { id: "i-dir", standing: 0 },
            { id: "i-file", standing: 0 },
            { id: "i-gone", standing: 0 },
        ]);
        expect(db.query("SELECT download_dir, copy_answer FROM projects").all()).toEqual([{ download_dir: null, copy_answer: null }]);
        expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM source_item_states").get()?.n).toBe(1);
        expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(db.query<{ version: number }, []>("SELECT MAX(version) AS version FROM _migrations").get()?.version).toBe(16);
    });

    test("the migration adds one index and keeps each other index and trigger", () => {
        const db = v15Db();
        seed(db);
        const names = (): string[] =>
            db
                .query<{ name: string }, []>(
                    "SELECT name FROM sqlite_schema WHERE tbl_name IN ('source_items', 'projects') AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name",
                )
                .all()
                .map((row) => row.name);
        const before = names();

        runMigrations(db, TO_V16)._unsafeUnwrap();

        expect(names()).toEqual([...before, "uq_source_items_standing"].sort());
    });

    test("a source takes one live standing item, and a tombstone does not count", () => {
        const db = migrated();
        db.run("UPDATE source_items SET standing = 1 WHERE id = 'i-dir'");

        expect(() => db.run("UPDATE source_items SET standing = 1 WHERE id = 'i-file'")).toThrow("UNIQUE constraint failed: source_items.source_id");
        db.run("UPDATE source_items SET removed_at = 10 WHERE id = 'i-dir'");
        expect(() => db.run("UPDATE source_items SET standing = 1 WHERE id = 'i-file'")).not.toThrow();
    });

    test("the CHECKs refuse a value outside each set", () => {
        const db = migrated();

        expect(() => db.run("UPDATE source_items SET standing = 2 WHERE id = 'i-file'")).toThrow("CHECK constraint failed");
        expect(() => db.run("UPDATE projects SET download_dir = ''")).toThrow("CHECK constraint failed");
        expect(() => db.run("UPDATE projects SET copy_answer = 2")).toThrow("CHECK constraint failed");
        for (const answer of [0, 1, null]) expect(() => db.query("UPDATE projects SET copy_answer = ?").run(answer)).not.toThrow();
        expect(() => db.run("UPDATE projects SET download_dir = '/a/downloads'")).not.toThrow();
    });

    test("an insert of an older build, which names no new column, takes the defaults", () => {
        const db = migrated();

        db.run("INSERT INTO projects (id, created_at, updated_at, name, description, tags) VALUES ('p2', 1, 1, 'P2', NULL, '')");
        db.run(
            "INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, source_id) VALUES ('i-new', 1, 1, '/b/y.csv', 'b/y.csv', 'b/y.csv/', 0, 's1')",
        );

        expect(db.query<{ standing: number }, []>("SELECT standing FROM source_items WHERE id = 'i-new'").get()?.standing).toBe(0);
        expect(db.query("SELECT download_dir, copy_answer FROM projects WHERE id = 'p2'").all()).toEqual([{ download_dir: null, copy_answer: null }]);
    });
});
