import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { migrations, runMigrations } from "../primary_migrations.ts";

// Each test seeds a database at version 14 as an installed user has it, then applies migration 15. The connection
// enforces foreign keys while it migrates, as `db()` does.

const TO_V15 = migrations.filter((m) => m.version <= 15);

function v14Db(): Database {
    const db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    runMigrations(
        db,
        migrations.filter((m) => m.version <= 14),
    )._unsafeUnwrap();
    return db;
}

/** A project with one source, a live file item with a state, a live folder item with a refusal, a tombstone with a state, and an item with no pass. */
function seed(db: Database): void {
    db.run("INSERT INTO projects (id, created_at, updated_at, name, description, tags) VALUES ('p1', 1, 1, 'P1', NULL, '')");
    db.run("INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES ('s1', 1, 1, 'local', 'p1')");
    const item = db.query(
        "INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, removed_at, source_id) VALUES (?, 2, 3, ?, ?, ?, ?, ?, 's1')",
    );
    item.run("i-file", "/a/x.csv", "a/x.csv", "a/x.csv/", 0, null);
    item.run("i-dir", "/a/dir", "dir", "dir/", 1, null);
    item.run("i-gone", "/a/gone.csv", "a/gone.csv", "a/gone.csv/", 0, 9);
    item.run("i-fresh", "/a/fresh.csv", "a/fresh.csv", "a/fresh.csv/", 0, null);
    const state = db.query(
        "INSERT INTO source_item_states (state, rule, reason, staged_files, staged_bytes, skipped_files, refused_files, item_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    state.run("staged", null, null, 3, 90, 1, 2, "i-file");
    state.run("refused", "dot_segment", null, 0, 0, 0, 0, "i-dir");
    state.run("unreachable", null, "absent", 5, 50, 0, 1, "i-gone");
}

function items(db: Database, columns: string): unknown[] {
    return db.query(`SELECT ${columns} FROM source_items ORDER BY id`).all();
}

function states(db: Database, columns: string): unknown[] {
    return db.query(`SELECT ${columns} FROM source_item_states ORDER BY item_id`).all();
}

/** The upsert of the item states of version 14: it names neither `uncopied_files` nor `copy_allowed`. */
const UPSERT_ITEM_STATES_V14_SQL = `INSERT INTO source_item_states (state, rule, reason, staged_files, staged_bytes, skipped_files, refused_files, item_id)
 SELECT j.value ->> 'state', j.value ->> 'rule', j.value ->> 'reason', j.value ->> 'stagedFiles', j.value ->> 'stagedBytes',
        j.value ->> 'skippedFiles', j.value ->> 'refusedFiles', i.id
 FROM json_each($states) j CROSS JOIN source_items i
      ON i.id = j.value ->> 'itemId' AND i.source_id = $sourceId AND i.removed_at IS NULL
 WHERE true
 ON CONFLICT (item_id) DO UPDATE SET state = excluded.state, rule = excluded.rule, reason = excluded.reason,
     staged_files = excluded.staged_files, staged_bytes = excluded.staged_bytes,
     skipped_files = excluded.skipped_files, refused_files = excluded.refused_files
 WHERE (state, rule, reason, staged_files, staged_bytes, skipped_files, refused_files) IS NOT
       (excluded.state, excluded.rule, excluded.reason, excluded.staged_files, excluded.staged_bytes,
        excluded.skipped_files, excluded.refused_files)`;

const ITEM_COLUMNS = "id, created_at, updated_at, path, entry, entry_key, is_dir, removed_at, source_id";
const STATE_COLUMNS = "state, rule, reason, staged_files, staged_bytes, skipped_files, refused_files, item_id";

describe("migration 15 — the consent to a copy", () => {
    test("each item of a database at version 14 gets no consent, and each state gets no uncopied file, and the other columns do not change", () => {
        const db = v14Db();
        seed(db);
        const itemsBefore = items(db, ITEM_COLUMNS);
        const statesBefore = states(db, STATE_COLUMNS);
        expect(itemsBefore).toHaveLength(4);
        expect(statesBefore).toHaveLength(3);

        runMigrations(db, TO_V15)._unsafeUnwrap();

        expect(items(db, ITEM_COLUMNS)).toEqual(itemsBefore);
        expect(states(db, STATE_COLUMNS)).toEqual(statesBefore);
        expect(db.query("SELECT id, copy_allowed FROM source_items ORDER BY id").all()).toEqual([
            { id: "i-dir", copy_allowed: 0 },
            { id: "i-file", copy_allowed: 0 },
            { id: "i-fresh", copy_allowed: 0 },
            { id: "i-gone", copy_allowed: 0 },
        ]);
        expect(db.query("SELECT item_id, uncopied_files FROM source_item_states ORDER BY item_id").all()).toEqual([
            { item_id: "i-dir", uncopied_files: 0 },
            { item_id: "i-file", uncopied_files: 0 },
            { item_id: "i-gone", uncopied_files: 0 },
        ]);
        expect(db.query<{ version: number }, []>("SELECT MAX(version) AS version FROM _migrations").get()?.version).toBe(15);
    });

    test("the migration keeps each index, trigger, and constraint of the two tables, and the rows keep their children", () => {
        const db = v14Db();
        seed(db);
        const schema = (): { type: string; name: string; sql: string }[] =>
            db
                .query<{ type: string; name: string; sql: string }, []>(
                    "SELECT type, name, sql FROM sqlite_schema WHERE tbl_name IN ('source_items', 'source_item_states') AND type IN ('index', 'trigger') ORDER BY name",
                )
                .all();
        const before = schema();

        runMigrations(db, TO_V15)._unsafeUnwrap();

        expect(schema()).toEqual(before);
        const names = before.map((entry) => entry.name);
        for (const name of [
            "uq_source_items_entry",
            "uq_source_items_path",
            "idx_source_items_walk",
            "idx_source_items_tombstones",
            "idx_source_items_removed_path",
            "idx_source_items_live",
            "trg_source_items_entry_update",
            "trg_source_items_tombstone",
            "trg_source_items_entry_insert",
        ])
            expect(names).toContain(name);
        expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM source_item_states").get()?.n).toBe(3);
        expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(db.query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name = 'source_items'").get()?.sql).toContain(
            "copy_allowed INTEGER NOT NULL DEFAULT 0 CHECK (copy_allowed IN (0, 1))",
        );
        expect(db.query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name = 'source_item_states'").get()?.sql).toContain(
            "uncopied_files INTEGER NOT NULL DEFAULT 0 CHECK (typeof(uncopied_files) = 'integer' AND uncopied_files >= 0)",
        );
    });

    test("after the migration a row takes the default, the CHECK holds, and the old constraints still refuse", () => {
        const db = v14Db();
        seed(db);
        runMigrations(db, TO_V15)._unsafeUnwrap();

        db.run(
            "INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, source_id) VALUES ('i-new', 1, 1, '/b/y.csv', 'b/y.csv', 'b/y.csv/', 0, 's1')",
        );
        expect(db.query<{ copy_allowed: number }, []>("SELECT copy_allowed FROM source_items WHERE id = 'i-new'").get()?.copy_allowed).toBe(0);
        expect(() => db.run("UPDATE source_items SET copy_allowed = 2 WHERE id = 'i-new'")).toThrow("CHECK constraint failed");
        expect(() => db.run("UPDATE source_item_states SET uncopied_files = -1 WHERE item_id = 'i-file'")).toThrow("CHECK constraint failed");
        for (const value of ["'invalid'", "1.5"])
            expect(() => db.run(`UPDATE source_item_states SET uncopied_files = ${value} WHERE item_id = 'i-file'`)).toThrow("CHECK constraint failed");
        expect(() => db.run("UPDATE source_item_states SET uncopied_files = 1 WHERE item_id = 'i-file'")).not.toThrow();
        expect(() => db.run("UPDATE source_items SET entry = 'other' WHERE id = 'i-new'")).toThrow("source_items.entry never changes");
        expect(() => db.run("DELETE FROM sources WHERE id = 's1'")).not.toThrow();
        expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM source_item_states").get()?.n).toBe(0);
    });

    test("an insert of an older build, which names neither new column, takes the defaults", () => {
        const db = v14Db();
        seed(db);
        runMigrations(db, TO_V15)._unsafeUnwrap();

        db.run("UPDATE source_item_states SET staged_files = 7 WHERE item_id = 'i-file'");
        db.run(
            "INSERT INTO source_item_states (state, staged_files, staged_bytes, skipped_files, refused_files, item_id) VALUES ('staged', 1, 1, 0, 0, 'i-fresh')",
        );

        expect(
            db.query("SELECT item_id, staged_files, uncopied_files FROM source_item_states WHERE item_id IN ('i-file', 'i-fresh') ORDER BY item_id").all(),
        ).toEqual([
            { item_id: "i-file", staged_files: 7, uncopied_files: 0 },
            { item_id: "i-fresh", staged_files: 1, uncopied_files: 0 },
        ]);
    });

    test("the item-state upsert of a build at version 14 lowers skipped_files and succeeds while uncopied_files stays", () => {
        const db = v14Db();
        seed(db);
        runMigrations(db, TO_V15)._unsafeUnwrap();
        db.run("UPDATE source_item_states SET skipped_files = 2, uncopied_files = 2 WHERE item_id = 'i-file'");

        const states = JSON.stringify([
            { itemId: "i-file", state: "staged", rule: null, reason: null, stagedFiles: 3, stagedBytes: 90, skippedFiles: 0, refusedFiles: 2 },
        ]);
        expect(() => db.query(UPSERT_ITEM_STATES_V14_SQL).run({ $states: states, $sourceId: "s1" })).not.toThrow();

        expect(db.query("SELECT skipped_files, uncopied_files FROM source_item_states WHERE item_id = 'i-file'").all()).toEqual([
            { skipped_files: 0, uncopied_files: 2 },
        ]);
    });
});
