import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { migrations, runMigrations } from "../primary_migrations.ts";

// Each test seeds a database at version 17 as an installed user has it, then applies migration 18. The connection
// enforces foreign keys while it migrates, as `db()` does.

const TO_V18 = migrations.filter((m) => m.version <= 18);

const COLUMNS = "id, created_at, updated_at, name, slug, anchor_id, project_id, last_activity_at";

/** A database with analyses, one with the neutral name that a person gave and one with a seen mark, then the migration. */
function migrated(): { db: Database; before: unknown[] } {
    const db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    runMigrations(
        db,
        migrations.filter((m) => m.version <= 17),
    )._unsafeUnwrap();
    db.run("INSERT INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES ('n1', 1, 1, '/a', 1, 1)");
    db.run("INSERT INTO projects (id, created_at, updated_at, name, description, tags) VALUES ('p1', 1, 1, 'P1', NULL, '')");
    db.run(
        "INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id, project_id, last_activity_at) VALUES ('a1', 1, 2, 'Untitled analysis', 'untitled', 'n1', 'p1', 3), ('a2', 4, 5, 'QC', 'qc', 'n1', 'p1', 6)",
    );
    db.run("INSERT INTO run_seen_marks (run_id, seen_at, analysis_id) VALUES ('r1', 7, 'a1')");
    const before = db.query(`SELECT ${COLUMNS} FROM analyses ORDER BY id`).all();
    runMigrations(db, TO_V18)._unsafeUnwrap();
    return { db, before };
}

describe("migration 18 — the name that waits for a goal", () => {
    test("each analysis of a database at version 17 gets name_pending 0, and no other column or row changes", () => {
        const { db, before } = migrated();

        expect(db.query("SELECT id, name_pending FROM analyses ORDER BY id").all()).toEqual([
            { id: "a1", name_pending: 0 },
            { id: "a2", name_pending: 0 },
        ]);
        expect(db.query(`SELECT ${COLUMNS} FROM analyses ORDER BY id`).all()).toEqual(before);
        expect(db.query("SELECT run_id FROM run_seen_marks").all()).toEqual([{ run_id: "r1" }]);
        expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(db.query("SELECT MAX(version) AS v FROM _migrations").all()).toEqual([{ v: 18 }]);
    });

    test("an insert with no name_pending gets 0, and the column refuses a value that is not 0 or 1", () => {
        const { db } = migrated();

        db.run("INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id, project_id) VALUES ('a3', 1, 1, 'DE', 'de', 'n1', 'p1')");

        expect(db.query("SELECT name_pending FROM analyses WHERE id = 'a3'").all()).toEqual([{ name_pending: 0 }]);
        expect(() => db.run("UPDATE analyses SET name_pending = 2 WHERE id = 'a3'")).toThrow("CHECK constraint failed");
        expect(() => db.run("UPDATE analyses SET name_pending = NULL WHERE id = 'a3'")).toThrow("NOT NULL constraint failed");
    });
});
