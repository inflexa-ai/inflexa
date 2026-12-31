import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { objectContaining } from "../../test_support/matchers.ts";
import { migrations, runMigrations } from "../primary_migrations.ts";
import { present } from "../../lib/present.ts";

// The migration runner takes an explicit Database, so these run against a throwaway in-memory DB
// with no env/singleton plumbing — the cleanest way to pin schema + idempotency.
function migratedMemoryDb(): Database {
    const db = new Database(":memory:");
    runMigrations(db, migrations)._unsafeUnwrap();
    return db;
}

function tableNames(db: Database): string[] {
    return db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((r) => r.name);
}

describe("runMigrations", () => {
    test("creates the full schema", () => {
        const tables = tableNames(migratedMemoryDb());
        for (const table of [
            "anchors",
            "projects",
            "analyses",
            "sources",
            "source_items",
            "source_item_states",
            "source_states",
            "source_reports",
            "legacy_input_moves",
            "llm_usage",
            "_migrations",
        ]) {
            expect(tables).toContain(table);
        }
    });

    test("a fresh database ends without the chat tables and without analysis_inputs", () => {
        const tables = tableNames(migratedMemoryDb());
        for (const table of ["sessions", "messages", "parts", "analysis_inputs"]) {
            expect(tables).not.toContain(table);
        }
    });

    test("analyses table includes provenance columns", () => {
        const columns = migratedMemoryDb()
            .query<{ name: string }, []>("PRAGMA table_info(analyses)")
            .all()
            .map((c) => c.name);
        expect(columns).toContain("provenance");
        expect(columns).toContain("provenance_chain_hash");
        expect(columns).toContain("provenance_signature");
        expect(columns).toContain("provenance_prev_chain_hash");
    });

    test("llm_usage token columns are nullable with no default", () => {
        // The absent-means-not-reported discipline is easiest to lose right here: a `NOT NULL DEFAULT 0`
        // on any of these would silently rewrite "this provider does not report cache reads" into "this
        // provider reported zero cache reads" — an unknown turned into a measurement, and no read-side
        // care could recover the difference afterwards. PRAGMA table_info states both halves directly.
        const columns = migratedMemoryDb().query<{ name: string; notnull: number; dflt_value: string | null }, []>("PRAGMA table_info(llm_usage)").all();
        for (const name of ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "reasoning_tokens"]) {
            const column = columns.find((c) => c.name === name);
            expect(column).toBeDefined();
            expect(column?.notnull).toBe(0);
            expect(column?.dflt_value).toBeNull();
        }
        // The attribution half of the same contract, pinned beside it: these five are what makes a row
        // answerable at all, so they are the only NOT NULL columns besides the key and its stamp.
        for (const name of ["recorded_at", "agent_id", "call_path", "scope_kind", "scope_id"]) {
            expect(columns.find((c) => c.name === name)?.notnull).toBe(1);
        }
    });

    test("llm_usage is keyed by the harness record key and declares no foreign key", () => {
        const db = migratedMemoryDb();
        const primaryKey = db
            .query<{ name: string; pk: number }, []>("PRAGMA table_info(llm_usage)")
            .all()
            .filter((c) => c.pk > 0)
            .map((c) => c.name);
        expect(primaryKey).toEqual(["record_key"]);
        // No FK, deliberately: scope ids are minted harness-side and include synthetic workload ids this
        // database never holds, while the recorder is contractually forbidden to throw — a referential
        // constraint would fire on exactly the rows it must not fail on.
        expect(db.query("PRAGMA foreign_key_list(llm_usage)").all()).toEqual([]);
    });

    test("records every applied version in the _migrations ledger", () => {
        const versions = migratedMemoryDb()
            .query<{ version: number }, []>("SELECT version FROM _migrations ORDER BY version")
            .all()
            .map((r) => r.version);
        expect(versions).toEqual(migrations.map((m) => m.version));
    });

    test("is idempotent: re-running applies nothing new", () => {
        const db = migratedMemoryDb();
        runMigrations(db, migrations)._unsafeUnwrap(); // second run
        const count = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM _migrations").get();
        expect(count?.n).toBe(migrations.length);
    });

    test("leaves exactly the surviving lookup indexes", () => {
        // The name claims exactness, so assert the COMPLETE set rather than containment: a further index
        // appearing, or one of these quietly disappearing, has to fail here. `sql IS NOT NULL` excludes
        // SQLite's implicit sqlite_autoindex_* entries — they back the PRIMARY KEY / UNIQUE constraints
        // and are not indexes this schema declares. The ledger contributes exactly one: no run_id or
        // served_model_id index, because nothing queries by either without a scope.
        const indexes = migratedMemoryDb()
            .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name")
            .all()
            .map((r) => r.name);
        expect(indexes).toEqual([
            "idx_analyses_activity",
            "idx_analyses_anchor",
            "idx_analyses_project_activity",
            "idx_llm_usage_scope",
            "idx_prov_log_subjects_analysis",
            "idx_ps_flight_subs_flight",
            "idx_recent_files_scope",
            "idx_run_seen_marks_analysis",
            "idx_source_items_live",
            "idx_source_items_removed_path",
            "idx_source_items_tombstones",
            "idx_source_items_walk",
            "idx_source_states_pending",
            "idx_staged_files_identity",
            "uq_evidence_pins_evidence",
            "uq_file_keys_analysis_identity",
            "uq_file_keys_analysis_key",
            "uq_file_keys_analysis_path",
            "uq_file_keys_source_identity",
            "uq_file_keys_source_key",
            "uq_file_keys_source_path",
            "uq_picker_pins_path",
            "uq_projects_anchor",
            "uq_ps_flight_subs_analysis",
            "uq_ps_flight_subs_host",
            "uq_recent_files_analysis",
            "uq_recent_files_machine",
            "uq_source_items_entry",
            "uq_source_items_path",
            "uq_source_items_standing",
            "uq_sources_project_kind",
        ]);
        // Redundant against the set equality above, but names the chat indexes so a regression that
        // re-created one reads as exactly that rather than as an anonymous set mismatch.
        for (const index of ["idx_sessions_analysis", "idx_messages_session", "idx_parts_message", "idx_parts_session"]) {
            expect(indexes).not.toContain(index);
        }
    });

    test("declares the analyses foreign keys to anchors and projects", () => {
        const fkTables = migratedMemoryDb()
            .query<{ table: string }, []>("PRAGMA foreign_key_list(analyses)")
            .all()
            .map((f) => f.table);
        expect(fkTables).toContain("anchors");
        expect(fkTables).toContain("projects");
    });
});

describe("migration 2: dropping the chat tables", () => {
    // The upgrade an installed user actually takes: a database left at the version-1 baseline, holding
    // rows in every table, meets the appended migration. Foreign keys are ON as they are on the app
    // connection (db() sets the pragma), so a drop order that left a dangling child reference would
    // fail here rather than only in the field.
    function v1DbWithChatRows(): Database {
        const db = new Database(":memory:");
        db.run("PRAGMA foreign_keys = ON");
        runMigrations(
            db,
            migrations.filter((m) => m.version === 1),
        )._unsafeUnwrap();

        db.run("INSERT INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES ('anc', 1, 1, '/tmp/x', 1, 1)");
        db.run("INSERT INTO projects (id, created_at, updated_at, name, description, tags) VALUES ('prj', 1, 1, 'Acme', NULL, '')");
        db.run("INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id, project_id) VALUES ('ana', 1, 1, 'A', 'a', 'anc', 'prj')");
        db.run("INSERT INTO analysis_inputs (path, is_dir, analysis_id, anchor_id) VALUES ('in.csv', 0, 'ana', 'anc')");
        db.run("INSERT INTO sessions (id, data, analysis_id) VALUES ('ses', '{}', 'ana')");
        db.run("INSERT INTO messages (id, data, session_id) VALUES ('msg', '{}', 'ses')");
        db.run("INSERT INTO parts (id, data, session_id, message_id) VALUES ('prt', '{}', 'ses', 'msg')");
        return db;
    }

    test("an existing version-1 database loses the three chat tables", () => {
        const db = v1DbWithChatRows();
        runMigrations(db, migrations)._unsafeUnwrap();
        const tables = tableNames(db);
        for (const table of ["sessions", "messages", "parts"]) {
            expect(tables).not.toContain(table);
        }
    });

    test("the surviving tables keep their rows", () => {
        const db = v1DbWithChatRows();
        runMigrations(db, migrations)._unsafeUnwrap();
        const tables = tableNames(db);
        for (const table of ["anchors", "projects", "analyses", "sources", "source_items"]) {
            expect(tables).toContain(table);
            expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(1);
        }
    });

    test("a chat table the user already dropped by hand does not brick the migration", () => {
        // The database is a file the user owns and may hand-edit or restore from an older copy. SQLite's
        // bare DROP TABLE is a hard error on a table that is already gone, and the runner never records
        // version 2 for a transaction that threw — so the same error would re-fire on EVERY subsequent
        // launch, taking down every command over entity data that is perfectly intact. IF EXISTS is what
        // makes the migration converge from a mutilated schema instead.
        const db = v1DbWithChatRows();
        db.run("DROP TABLE parts");

        expect(runMigrations(db, migrations).isOk()).toBe(true);

        const versions = db
            .query<{ version: number }, []>("SELECT version FROM _migrations ORDER BY version")
            .all()
            .map((r) => r.version);
        expect(versions).toEqual(migrations.map((m) => m.version));

        const tables = tableNames(db);
        for (const table of ["sessions", "messages", "parts"]) {
            expect(tables).not.toContain(table);
        }
        for (const table of ["anchors", "projects", "analyses", "sources", "source_items"]) {
            expect(tables).toContain(table);
            expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(1);
        }
    });
});

describe("migration 7 — the flight-table rebuild", () => {
    // Task 1.3 of flight-refusals-and-debris: the rebuild runs while a SECOND
    // connection — the picture of a live flush child on an old binary — holds
    // the same database file. The old states are a subset of the new CHECK,
    // and SQLite re-prepares a statement on a schema change, thus the writes
    // of the old connection must keep landing on the rebuilt table.
    test("a live second connection keeps its rows and keeps writing across the rebuild", () => {
        const dir = mkdtempSync(join(tmpdir(), "inflexa-mig7-"));
        const path = join(dir, "agent.db");
        const migrator = new Database(path);
        const holder = new Database(path);
        try {
            for (const conn of [migrator, holder]) {
                conn.run("PRAGMA journal_mode = WAL");
                conn.run("PRAGMA busy_timeout = 5000");
                conn.run("PRAGMA foreign_keys = ON");
            }
            runMigrations(
                migrator,
                migrations.filter((m) => m.version <= 6),
            )._unsafeUnwrap();
            holder
                .query(
                    `INSERT INTO package_store_flights (id, created_at, updated_at, state, ecosystem, name, specifier, progress, holder_pid)
                 VALUES (?, ?, ?, 'running', 'python', 'scanpy', '', NULL, ?)`,
                )
                .run("python::scanpy::", 1, 1, 4242);
            holder.query("INSERT INTO package_store_flight_subscriptions (flight_id, analysis_id) VALUES (?, NULL)").run("python::scanpy::");

            runMigrations(migrator, migrations)._unsafeUnwrap();

            // The copied row and its subscription survived the rebuild.
            const changed = holder
                .query("UPDATE package_store_flights SET updated_at = ?, progress = ? WHERE id = ?")
                .run(2, "[provision] step", "python::scanpy::").changes;
            expect(changed).toBe(1);
            const row = holder
                .query<{ state: string; progress: string | null; message: string | null }, [string]>(
                    "SELECT state, progress, message FROM package_store_flights WHERE id = ?",
                )
                .get("python::scanpy::");
            expect(row).toEqual({ state: "running", progress: "[provision] step", message: null });
            expect(holder.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM package_store_flight_subscriptions").get()?.n).toBe(1);
            // The rebuilt CHECK accepts the new terminal state.
            migrator.query("UPDATE package_store_flights SET state = 'failed', message = ? WHERE id = ?").run("resolve: x", "python::scanpy::");
            expect(holder.query<{ state: string }, []>("SELECT state FROM package_store_flights").get()?.state).toBe("failed");
        } finally {
            migrator.close();
            holder.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("migration 8 — the transfer phase column", () => {
    test("the column is nullable with no default", () => {
        // The additive contract of the migration, stated where a rewrite would break it. A
        // `NOT NULL DEFAULT 'download'` would turn "this row declares no phase" — an image
        // transfer, and a row an older binary wrote — into the claim that the row downloads.
        const column = migratedMemoryDb()
            .query<{ name: string; notnull: number; dflt_value: string | null }, []>("PRAGMA table_info(transfers)")
            .all()
            .find((c) => c.name === "phase");
        expect(column).toBeDefined();
        expect(column?.notnull).toBe(0);
        expect(column?.dflt_value).toBeNull();
    });

    test("an existing version-7 row gains a null phase and the CHECK holds", () => {
        // The upgrade an installed user takes: a row that a previous binary wrote meets the
        // appended column. No backfill runs, thus the row reads as "no phase known". The CHECK
        // is what makes the cast of the reader sound, so a third word must be refused.
        const db = new Database(":memory:");
        runMigrations(
            db,
            migrations.filter((m) => m.version <= 7),
        )._unsafeUnwrap();
        db.run(
            `INSERT INTO transfers (id, created_at, updated_at, state, bytes_transferred, total_bytes, layers_completed, total_layers, digest, message, holder_pid)
             VALUES ('catalog', 1, 1, 'running', 512, NULL, 0, NULL, NULL, NULL, 4242)`,
        );

        runMigrations(db, migrations)._unsafeUnwrap();

        const row = db.query<{ bytes_transferred: number; phase: string | null }, []>("SELECT bytes_transferred, phase FROM transfers").get();
        expect(row).toEqual({ bytes_transferred: 512, phase: null });
        db.run("UPDATE transfers SET phase = 'unpacking' WHERE id = 'catalog'");
        expect(db.query<{ phase: string | null }, []>("SELECT phase FROM transfers").get()?.phase).toBe("unpacking");
        expect(() => db.run("UPDATE transfers SET phase = 'staging' WHERE id = 'catalog'")).toThrow();
    });
});

describe("migration 10 — one spelling for each request", () => {
    test("a row with a raw name keeps that spelling, and the folded column goes", () => {
        // The live case: migration 9 recorded `GO.db` beside the folded `go-db`,
        // and a request holds ONE name. The spelling is the half that an
        // installer can reach, thus it is the half that survives.
        const db = new Database(":memory:");
        runMigrations(
            db,
            migrations.filter((m) => m.version <= 9),
        )._unsafeUnwrap();
        db.run(
            "INSERT INTO pending_store_adds (id, created_at, name, raw_name, specifier, ecosystem, analysis_id) VALUES ('p1', 1, 'go-db', 'GO.db', '', 'r', NULL)",
        );
        db.run(
            `INSERT INTO package_store_flights (id, created_at, updated_at, state, ecosystem, name, raw_name, specifier, progress, message, holder_pid)
             VALUES ('r::go-db::', 1, 1, 'queued', 'r', 'go-db', 'GO.db', '', NULL, NULL, 4242)`,
        );
        db.run("INSERT INTO package_store_flight_subscriptions (flight_id, analysis_id) VALUES ('r::go-db::', NULL)");

        runMigrations(db, migrations)._unsafeUnwrap();

        expect(db.query<{ spelling: string }, []>("SELECT spelling FROM pending_store_adds").get()?.spelling).toBe("GO.db");
        expect(db.query<{ spelling: string }, []>("SELECT spelling FROM package_store_flights").get()?.spelling).toBe("GO.db");
        // The id IS the key, and the key carries the spelling. A kept `r::go-db::`
        // would miss the next claim of `GO.db`, and a second row would run beside
        // this one.
        expect(db.query<{ id: string }, []>("SELECT id FROM package_store_flights").get()?.id).toBe("r::GO.db::");
        // No folded column survives: the fold left the SQL with this rebuild.
        expect(() => db.run("SELECT name FROM package_store_flights")).toThrow();
        expect(() => db.run("SELECT raw_name FROM pending_store_adds")).toThrow();
        // The subscription rode the rebuild of its parent onto the new key, and
        // the CASCADE of the old parent did not eat it.
        expect(db.query<{ flight_id: string }, []>("SELECT flight_id FROM package_store_flight_subscriptions").get()?.flight_id).toBe("r::GO.db::");
        expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM package_store_flight_subscriptions").get()?.n).toBe(1);
    });

    test("a row from before the raw-name column takes its folded name as the spelling", () => {
        // The upgrade of an older install: `raw_name` is null, and the folded
        // name is the only spelling that the row still knows.
        const db = new Database(":memory:");
        runMigrations(
            db,
            migrations.filter((m) => m.version <= 8),
        )._unsafeUnwrap();
        db.run("INSERT INTO pending_store_adds (id, created_at, name, specifier, ecosystem, analysis_id) VALUES ('p1', 1, 'scanpy', '==1.11', 'python', NULL)");
        db.run(
            `INSERT INTO package_store_flights (id, created_at, updated_at, state, ecosystem, name, specifier, progress, message, holder_pid)
             VALUES ('python::scanpy::', 1, 1, 'failed', 'python', 'scanpy', '', NULL, 'resolve: offline', 4242)`,
        );

        runMigrations(db, migrations)._unsafeUnwrap();

        expect(db.query<{ spelling: string; specifier: string }, []>("SELECT spelling, specifier FROM pending_store_adds").get()).toEqual({
            spelling: "scanpy",
            specifier: "==1.11",
        });
        const flight = db
            .query<{ spelling: string; state: string; message: string | null }, []>("SELECT spelling, state, message FROM package_store_flights")
            .get();
        expect(flight).toEqual({ spelling: "scanpy", state: "failed", message: "resolve: offline" });
    });
});

describe("migration 11 — the activity time of an analysis", () => {
    test("a row from before the column takes its updated_at as its activity time", () => {
        const db = new Database(":memory:");
        runMigrations(
            db,
            migrations.filter((m) => m.version <= 10),
        )._unsafeUnwrap();
        db.run("INSERT INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES ('anc', 1, 1, '/tmp/x', 1, 1)");
        db.run("INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id) VALUES ('old', 100, 700, 'Old', 'old', 'anc')");

        runMigrations(db, migrations)._unsafeUnwrap();

        expect(db.query<{ last_activity_at: number }, []>("SELECT last_activity_at FROM analyses WHERE id = 'old'").get()?.last_activity_at).toBe(700);
    });

    test("the column is the last one of the table, a NOT NULL integer with the default 0", () => {
        const db = new Database(":memory:");
        runMigrations(
            db,
            migrations.filter((m) => m.version <= 11),
        )._unsafeUnwrap();
        const columns = db.query<{ name: string; type: string; notnull: number; dflt_value: string | null }, []>("PRAGMA table_info(analyses)").all();
        const last = columns[columns.length - 1];
        expect(last).toMatchObject({ name: "last_activity_at", type: "INTEGER", notnull: 1, dflt_value: "0" });
    });
});

describe("migration 12 — the seen marks of the runs", () => {
    test("the baseline row holds the time of the migration to the millisecond", () => {
        const db = new Database(":memory:");
        runMigrations(
            db,
            migrations.filter((m) => m.version <= 11),
        )._unsafeUnwrap();

        // The clock of SQLite, not `Date.now()`: on Windows SQLite reads a coarser system clock, which can lag the clock
        // of Bun by a few milliseconds.
        const sqliteNow = (): number =>
            present(db.query<{ ms: number }, []>("SELECT CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER) AS ms").get()).ms;
        const before = sqliteNow();
        runMigrations(db, migrations)._unsafeUnwrap();
        const after = sqliteNow();

        const rows = db.query<{ since: number }, []>("SELECT since FROM run_seen_baseline").all();
        expect(rows).toHaveLength(1);
        expect(present(rows[0]).since).toBeGreaterThanOrEqual(before);
        expect(present(rows[0]).since).toBeLessThanOrEqual(after);
        expect(Number.isInteger(present(rows[0]).since)).toBe(true);
        // Milliseconds of the Unix epoch: within a second of the clock of Bun.
        expect(Math.abs(present(rows[0]).since - Date.now())).toBeLessThan(1_000);
    });

    test("the marks table has the run id as its key and a cascading foreign key to the analyses", () => {
        const db = migratedMemoryDb();

        const columns = db.query<{ name: string; pk: number }, []>("PRAGMA table_info(run_seen_marks)").all();
        expect(columns.map((c) => [c.name, c.pk])).toEqual([
            ["run_id", 1],
            ["seen_at", 0],
            ["analysis_id", 0],
        ]);
        const fks: unknown = db.query<{ table: string; to: string; on_delete: string }, []>("PRAGMA foreign_key_list(run_seen_marks)").all();
        expect(fks).toEqual([objectContaining({ table: "analyses", to: "id", on_delete: "CASCADE" })]);
    });
});

describe("migration 13 — the pins and the recent files of the picker", () => {
    function columnsOf(db: Database, table: string): string[] {
        return db
            .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
            .all()
            .map((c) => c.name);
    }

    function dbWithAnalysis(): Database {
        // The production connection enforces foreign keys while it migrates, and migration 10 renames a
        // table that another table references, thus the pragma comes before the migrations here too.
        const db = new Database(":memory:");
        db.run("PRAGMA foreign_keys = ON");
        runMigrations(db, migrations)._unsafeUnwrap();
        db.run("INSERT INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES ('anc', 1, 1, '/x', 1, 1)");
        db.run("INSERT INTO projects (id, created_at, updated_at, name, description, tags, anchor_id) VALUES ('prj', 1, 1, 'P', NULL, '', 'anc')");
        db.run("INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id, project_id) VALUES ('a1', 1, 1, 'A1', 'a1', 'anc', 'prj')");
        return db;
    }

    function insertRecent(db: Database, id: string, path: string, analysisId: string | null): void {
        db.query("INSERT INTO recent_files (id, created_at, updated_at, path, is_dir, analysis_id) VALUES (?, 1, 1, ?, 0, ?)").run(id, path, analysisId);
    }

    test("the columns follow the house order", () => {
        const db = migratedMemoryDb();
        expect(columnsOf(db, "picker_pins")).toEqual(["id", "created_at", "updated_at", "path", "label", "is_dir"]);
        expect(columnsOf(db, "recent_files")).toEqual(["id", "created_at", "updated_at", "path", "is_dir", "analysis_id"]);
    });

    test("a second pin of a path trips the unique index", () => {
        const db = migratedMemoryDb();
        db.run("INSERT INTO picker_pins (id, created_at, updated_at, path, label, is_dir) VALUES ('p1', 1, 1, '/d', NULL, 1)");
        expect(() => db.run("INSERT INTO picker_pins (id, created_at, updated_at, path, label, is_dir) VALUES ('p2', 1, 1, '/d', NULL, 1)")).toThrow("UNIQUE");
    });

    test("a path is unique in the machine scope and in each analysis scope, and the scopes are apart", () => {
        const db = dbWithAnalysis();
        insertRecent(db, "r1", "/data/a.csv", null);
        expect(() => insertRecent(db, "r2", "/data/a.csv", null)).toThrow("UNIQUE");

        insertRecent(db, "r3", "/data/a.csv", "a1");
        expect(() => insertRecent(db, "r4", "/data/a.csv", "a1")).toThrow("UNIQUE");
    });

    test("the recent files go with their analysis", () => {
        const db = dbWithAnalysis();
        insertRecent(db, "r1", "/data/a.csv", "a1");
        insertRecent(db, "r2", "/data/b.csv", "a1");
        insertRecent(db, "r3", "/data/a.csv", null);

        db.run("DELETE FROM analyses WHERE id = 'a1'");

        expect(db.query<{ id: string }, []>("SELECT id FROM recent_files").all()).toEqual([{ id: "r3" }]);
    });
});

describe("migration 14 — the shape of the tables", () => {
    function columnsOf(db: Database, table: string): string[] {
        return db
            .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
            .all()
            .map((c) => c.name);
    }

    function isWithoutRowid(db: Database, table: string): boolean {
        return db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE name = ?").get(table)?.sql.includes("WITHOUT ROWID") ?? false;
    }

    test("each table holds its columns in the house order, and analyses is not rebuilt, and migrations 15, 16, 18, and 20 append their columns", () => {
        const db = migratedMemoryDb();
        expect(columnsOf(db, "projects")).toEqual([
            "id",
            "created_at",
            "updated_at",
            "name",
            "description",
            "tags",
            "anchor_id",
            "download_dir",
            "copy_answer",
        ]);
        expect(columnsOf(db, "analyses")).toEqual([
            "id",
            "created_at",
            "updated_at",
            "name",
            "slug",
            "provenance",
            "provenance_chain_hash",
            "provenance_signature",
            "provenance_prev_chain_hash",
            "anchor_id",
            "project_id",
            "last_activity_at",
            "name_pending",
        ]);
        expect(columnsOf(db, "sources")).toEqual(["id", "created_at", "updated_at", "kind", "project_id"]);
        expect(columnsOf(db, "source_items")).toEqual([
            "id",
            "created_at",
            "updated_at",
            "path",
            "entry",
            "entry_key",
            "is_dir",
            "removed_at",
            "source_id",
            "copy_allowed",
            "standing",
        ]);
        expect(columnsOf(db, "source_item_states")).toEqual([
            "state",
            "rule",
            "reason",
            "staged_files",
            "staged_bytes",
            "skipped_files",
            "refused_files",
            "item_id",
            "uncopied_files",
        ]);
        expect(columnsOf(db, "source_states")).toEqual(["staged_bytes", "profile_pending", "blocked", "source_id", "records_whole", "record_changes"]);
        expect(columnsOf(db, "source_reports")).toEqual(["report", "source_id", "unproven_places"]);
        expect(columnsOf(db, "legacy_input_moves")).toEqual(["analysis_id"]);
    });

    test("the states and the marks are WITHOUT ROWID, and the sources, the items, and the reports keep their rowid", () => {
        const db = migratedMemoryDb();
        for (const table of ["source_states", "source_item_states", "legacy_input_moves"]) expect(isWithoutRowid(db, table)).toBe(true);
        for (const table of ["sources", "source_items", "source_reports"]) expect(isWithoutRowid(db, table)).toBe(false);
    });

    test("the foreign keys and their delete actions", () => {
        const db = migratedMemoryDb();
        const fks = (table: string): { table: string; from: string; on_delete: string }[] =>
            db
                .query<{ table: string; from: string; on_delete: string }, []>(`PRAGMA foreign_key_list(${table})`)
                .all()
                .map((f) => ({ table: f.table, from: f.from, on_delete: f.on_delete }));
        expect(fks("projects")).toEqual([{ table: "anchors", from: "anchor_id", on_delete: "SET NULL" }]);
        expect(fks("analyses")).toContainEqual({ table: "projects", from: "project_id", on_delete: "NO ACTION" });
        expect(fks("sources")).toEqual([{ table: "projects", from: "project_id", on_delete: "CASCADE" }]);
        expect(fks("source_items")).toEqual([{ table: "sources", from: "source_id", on_delete: "CASCADE" }]);
        expect(fks("source_item_states")).toEqual([{ table: "source_items", from: "item_id", on_delete: "CASCADE" }]);
        expect(fks("source_states")).toEqual([{ table: "sources", from: "source_id", on_delete: "CASCADE" }]);
        expect(fks("source_reports")).toEqual([{ table: "source_states", from: "source_id", on_delete: "CASCADE" }]);
        expect(fks("legacy_input_moves")).toEqual([{ table: "analyses", from: "analysis_id", on_delete: "CASCADE" }]);
    });

    test("uq_source_items_path is a unique partial index of the live items that leads with the source", () => {
        const db = migratedMemoryDb();
        const columns = db
            .query<{ name: string }, []>("PRAGMA index_info(uq_source_items_path)")
            .all()
            .map((c) => c.name);
        expect(columns).toEqual(["source_id", "path"]);
        const listed = db
            .query<{ name: string; unique: number; partial: number }, []>("PRAGMA index_list(source_items)")
            .all()
            .find((i) => i.name === "uq_source_items_path");
        expect(listed).toMatchObject({ unique: 1, partial: 1 });
        expect(db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'uq_source_items_path'").get()?.sql).toContain(
            "WHERE removed_at IS NULL",
        );
    });

    test("each unique index of file_keys holds only the rows of its kind of owner", () => {
        const db = migratedMemoryDb();
        const sqlOf = (name: string): string | undefined => db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE name = ?").get(name)?.sql;
        for (const owner of ["source", "analysis"]) {
            expect(sqlOf(`uq_file_keys_${owner}_key`)).toEndWith(`WHERE ${owner}_id IS NOT NULL`);
            expect(sqlOf(`uq_file_keys_${owner}_path`)).toEndWith(`WHERE ${owner}_id IS NOT NULL AND gone_at IS NULL`);
            expect(sqlOf(`uq_file_keys_${owner}_identity`)).toEndWith(`WHERE ${owner}_id IS NOT NULL AND identity IS NOT NULL`);
        }
    });

    test.each(["deleted_projects", "deleted_analyses"])(
        "%s has no foreign key, and refuses an id that is absent, empty, or repeated, and a bad time",
        (table) => {
            const db = migratedMemoryDb();
            expect(db.query(`PRAGMA foreign_key_list(${table})`).all()).toEqual([]);
            const insert = (id: string | null, createdAt: number | string | null): void => {
                db.query(`INSERT INTO ${table} (id, created_at) VALUES (?, ?)`).run(id, createdAt);
            };

            insert("p1", 0);

            expect(() => insert("p1", 1)).toThrow("UNIQUE constraint failed");
            expect(() => insert(null, 1)).toThrow("NOT NULL constraint failed");
            expect(() => insert("p2", null)).toThrow("NOT NULL constraint failed");
            expect(() => insert("", 1)).toThrow("CHECK constraint failed");
            for (const bad of [-1, 1.5, "soon"]) expect(() => insert("p2", bad)).toThrow("CHECK constraint failed");
        },
    );

    test("migration 22 writes one row for the analyses that an earlier CLI deleted, and none for an analysis of the table", () => {
        const db = new Database(":memory:");
        db.run("PRAGMA foreign_keys = ON");
        const to = (version: number): void => {
            runMigrations(
                db,
                migrations.filter((m) => m.version <= version),
            )._unsafeUnwrap();
        };
        to(21);
        db.run("INSERT INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES ('n1', 1, 1, '/a', 1, 1)");
        db.run("INSERT INTO projects (id, created_at, updated_at, name) VALUES ('p1', 1, 1, 'P1')");
        db.run("INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id, project_id) VALUES ('a1', 1, 1, 'A', 'a', 'n1', 'p1')");

        to(22);

        expect(db.query("SELECT id, created_at FROM deleted_analyses").all()).toEqual([{ id: "before-this-table", created_at: 0 }]);
        expect(db.query("SELECT id FROM analyses").all()).toEqual([{ id: "a1" }]);
    });

    test("the column of the project of an analysis has no NOT NULL, and the triggers refuse a NULL and guard the items", () => {
        const db = migratedMemoryDb();
        const column = db
            .query<{ name: string; notnull: number }, []>("PRAGMA table_info(analyses)")
            .all()
            .find((c) => c.name === "project_id");
        expect(column?.notnull).toBe(0);
        const triggers = db
            .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
            .all()
            .map((t) => t.name);
        expect(triggers).toEqual([
            "trg_analyses_project_insert",
            "trg_analyses_project_update",
            "trg_file_keys_key",
            "trg_prov_log_checkpoints_delete",
            "trg_prov_log_checkpoints_insert",
            "trg_prov_log_checkpoints_update",
            "trg_prov_log_hashes_delete",
            "trg_prov_log_hashes_insert",
            "trg_prov_log_hashes_update",
            "trg_prov_log_leaves_delete",
            "trg_prov_log_leaves_insert",
            "trg_prov_log_leaves_update",
            "trg_prov_log_payloads_delete",
            "trg_prov_log_payloads_insert",
            "trg_prov_log_payloads_update",
            "trg_prov_log_subjects_delete",
            "trg_prov_log_subjects_insert",
            "trg_prov_log_subjects_update",
            "trg_prov_logs_delete",
            "trg_prov_logs_insert",
            "trg_prov_logs_update",
            "trg_source_items_changes_delete",
            "trg_source_items_changes_insert",
            "trg_source_items_changes_update",
            "trg_source_items_entry_insert",
            "trg_source_items_entry_update",
            "trg_source_items_tombstone",
        ]);
    });
});
