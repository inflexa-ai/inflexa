import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";

import { env } from "../../lib/env.ts";
import { present } from "../../lib/present.ts";
import { parsedJson } from "../../test_support/json.ts";
import { captureLog } from "../../test_support/log_capture.ts";
import { migrations, runMigrations } from "../primary_migrations.ts";

// Each test seeds a database at version 13 as an installed user has it, then applies migration 14. The connection
// enforces foreign keys while it migrates, as `db()` does. A row that only a hand edit makes (a dead anchor, a dead
// project) is seeded with the foreign keys off.

/** The migrations up to 14, the ones that this file tests. A later migration has its own file. */
const through14 = migrations.filter((m) => m.version <= 14);

function v13Db(): Database {
    const db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    runMigrations(
        db,
        migrations.filter((m) => m.version <= 13),
    )._unsafeUnwrap();
    return db;
}

function anchor(db: Database, id: string, path: string): void {
    db.query("INSERT INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES (?, 1, 1, ?, 1, 1)").run(id, path);
}

function project(db: Database, id: string, name: string): void {
    db.query("INSERT INTO projects (id, created_at, updated_at, name, description, tags) VALUES (?, 1, 1, ?, NULL, '')").run(id, name);
}

function analysis(db: Database, id: string, anchorId: string, projectId: string | null, createdAt = 1): void {
    db.query("INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        id,
        createdAt,
        createdAt,
        id,
        id,
        anchorId,
        projectId,
    );
}

function input(db: Database, analysisId: string, path: string, anchorId: string | null, isDir = false): void {
    db.query("INSERT INTO analysis_inputs (path, is_dir, analysis_id, anchor_id) VALUES (?, ?, ?, ?)").run(path, isDir ? 1 : 0, analysisId, anchorId);
}

/** Runs `seed` with the foreign keys off, the way a hand edit of the file leaves a row whose parent is gone. */
function handEdit(db: Database, seed: () => void): void {
    db.run("PRAGMA foreign_keys = OFF");
    seed();
    db.run("PRAGMA foreign_keys = ON");
}

const logLine = z.object({
    level: z.number(),
    msg: z.string(),
    count: z.number().optional(),
    projectId: z.string().optional(),
    projectName: z.string().optional(),
    inputs: z.array(z.object({ analysisId: z.string(), anchorId: z.string().nullable(), path: z.string(), reason: z.string() })).optional(),
});

/** Applies migration 14 and gives the lines that it logged at `warn`. */
async function migrate(db: Database): Promise<z.infer<typeof logLine>[]> {
    const log = captureLog();
    const result = runMigrations(db, through14);
    await log.stop();
    expect(result.isOk()).toBe(true);
    return log.lines.map((line) => parsedJson(line, logLine)).filter((line) => line.level === 40);
}

/** The 8 hex characters of the SHA-256 of a folder key, computed here apart from the code under test. */
function hash8(folderKey: string): string {
    return createHash("sha256").update(folderKey).digest("hex").slice(0, 8);
}

function projectOf(db: Database, analysisId: string): { id: string; name: string; anchor_id: string | null } | null {
    return db
        .query<{ id: string; name: string; anchor_id: string | null }, [string]>(
            "SELECT p.id, p.name, p.anchor_id FROM analyses a JOIN projects p ON p.id = a.project_id WHERE a.id = ?",
        )
        .get(analysisId);
}

type ItemRow = { project_id: string; path: string; entry: string; is_dir: number; created_at: number; updated_at: number; removed_at: number | null };

/** The items of the Local files sources, in the order of the project and the path. */
function items(db: Database): ItemRow[] {
    return db
        .query<ItemRow, []>(
            `SELECT s.project_id, i.path, i.entry, i.is_dir, i.created_at, i.updated_at, i.removed_at
             FROM source_items i JOIN sources s ON s.id = i.source_id ORDER BY s.project_id, i.path`,
        )
        .all();
}

function itemsOf(db: Database, projectId: string): { path: string; entry: string; is_dir: number; created_at: number }[] {
    return items(db)
        .filter((item) => item.project_id === projectId)
        .map(({ path, entry, is_dir, created_at }) => ({ path, entry, is_dir, created_at }));
}

/**
 * The invariants of each migrated database: no analysis without a project, a legacy mark for each analysis, no
 * state or report of a source, no `analysis_inputs`, and no foreign-key violation but the analyses whose anchor
 * row the seed removed.
 */
function expectInvariants(db: Database, analysesOfDeadAnchors: readonly string[] = []): void {
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM analyses WHERE project_id IS NULL").get()?.n).toBe(0);
    const unmarked = db.query("SELECT id FROM analyses WHERE id NOT IN (SELECT analysis_id FROM legacy_input_moves)").all();
    expect(unmarked).toEqual([]);
    for (const table of ["source_states", "source_reports", "source_item_states"]) {
        expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(0);
    }
    // Each source is of the kind `local`, with at most one for each project, and each item is live.
    expect(db.query("SELECT kind FROM sources WHERE kind <> 'local'").all()).toEqual([]);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM source_items WHERE removed_at IS NOT NULL").get()?.n).toBe(0);
    // No key of a source is a prefix of another key of that source.
    const keys = db.query<{ source_id: string; entry_key: string }, []>("SELECT source_id, entry_key FROM source_items ORDER BY source_id, entry_key").all();
    for (const [i, key] of keys.entries()) {
        const next = keys[i + 1];
        if (next?.source_id === key.source_id) expect(next.entry_key.startsWith(key.entry_key)).toBe(false);
    }
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'trg_source_items_entry_insert'").all()).toHaveLength(1);
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'analysis_inputs'").all()).toEqual([]);
    const violations = db
        .query<{ table: string; rowid: number; parent: string }, []>("PRAGMA foreign_key_check")
        .all()
        .map((v) => {
            const id = db.query<{ id: string }, [number]>(`SELECT id FROM "${v.table}" WHERE rowid = ?`).get(v.rowid)?.id;
            return `${v.table}:${id ?? "no row"}->${v.parent}`;
        })
        .sort();
    expect(violations).toEqual(analysesOfDeadAnchors.map((id) => `analyses:${id}->anchors`).sort());
    expect(db.query<{ v: number }, []>("SELECT MAX(version) AS v FROM _migrations").get()?.v).toBe(14);
}

describe("migration 14 — the projects of the analyses", () => {
    test("an empty database migrates with no project and no source", async () => {
        const db = v13Db();

        expect(await migrate(db)).toEqual([]);

        expect(db.query("SELECT id FROM projects").all()).toEqual([]);
        expect(items(db)).toEqual([]);
        expectInvariants(db);
    });

    test("analyses with and without a project across anchors: each without one joins the project of its folder", async () => {
        const db = v13Db();
        anchor(db, "anc-a", "/data/trial");
        anchor(db, "anc-b", "/data/cohort");
        project(db, "p", "Shared");
        analysis(db, "with", "anc-a", "p");
        analysis(db, "without-a", "anc-a", null);
        analysis(db, "without-a2", "anc-a", null);
        analysis(db, "without-b", "anc-b", null);

        await migrate(db);

        expect(projectOf(db, "with")).toEqual({ id: "p", name: "Shared", anchor_id: null });
        expect(projectOf(db, "without-a")).toMatchObject({ name: "trial", anchor_id: "anc-a" });
        expect(projectOf(db, "without-a2")?.id).toBe(projectOf(db, "without-a")?.id);
        expect(projectOf(db, "without-b")).toMatchObject({ name: "cohort", anchor_id: "anc-b" });
        expectInvariants(db);
    });

    test("an analysis whose project row is gone joins the project of its folder", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        handEdit(db, () => analysis(db, "orphan", "anc", "ghost-project"));

        await migrate(db);

        expect(projectOf(db, "orphan")).toMatchObject({ name: "trial", anchor_id: "anc" });
        expectInvariants(db);
    });

    test("an analysis whose anchor row is gone gets a project named Project with no home", async () => {
        const db = v13Db();
        handEdit(db, () => analysis(db, "lost", "dead-anchor", null));

        await migrate(db);

        expect(projectOf(db, "lost")).toMatchObject({ name: "Project", anchor_id: null });
        expectInvariants(db, ["lost"]);
    });

    test("a project in a folder with no anchor row gets no home", async () => {
        const db = v13Db();
        project(db, "p", "Kept");
        handEdit(db, () => analysis(db, "a1", "dead-anchor", "p"));

        await migrate(db);

        expect(projectOf(db, "a1")).toEqual({ id: "p", name: "Kept", anchor_id: null });
        expectInvariants(db, ["a1"]);
    });

    test("a name that is taken gets a suffix, and a folder name with control characters loses them", async () => {
        const db = v13Db();
        anchor(db, "anc-0", "/elsewhere/x");
        anchor(db, "anc-1", "/other/trial");
        anchor(db, "anc-2", "/third/trial");
        anchor(db, "anc-3", "/data/a\u001b[31mb");
        project(db, "p", "trial");
        analysis(db, "named", "anc-0", "p");
        analysis(db, "second", "anc-1", null);
        analysis(db, "third", "anc-2", null);
        analysis(db, "escaped", "anc-3", null);

        await migrate(db);

        expect(projectOf(db, "second")?.name).toBe("trial (2)");
        expect(projectOf(db, "third")?.name).toBe("trial (3)");
        expect(projectOf(db, "escaped")?.name).toBe("a[31mb");
        expectInvariants(db);
    });

    test("a folder whose analyses share one project with no home gives that project its home, and no other project gets one", async () => {
        const db = v13Db();
        anchor(db, "anc-s", "/data/shared");
        anchor(db, "anc-x", "/data/x");
        anchor(db, "anc-y", "/data/y");
        anchor(db, "anc-m", "/data/mixed");
        project(db, "one-folder", "One folder");
        project(db, "two-folders", "Two folders");
        project(db, "mixed", "Mixed");
        analysis(db, "s1", "anc-s", "one-folder");
        analysis(db, "s2", "anc-s", "one-folder");
        analysis(db, "x1", "anc-x", "two-folders");
        analysis(db, "y1", "anc-y", "two-folders");
        analysis(db, "m1", "anc-m", "mixed");
        analysis(db, "m2", "anc-m", null);

        await migrate(db);

        expect(projectOf(db, "s1")).toEqual({ id: "one-folder", name: "One folder", anchor_id: "anc-s" });
        expect(projectOf(db, "x1")).toEqual({ id: "two-folders", name: "Two folders", anchor_id: null });
        // `anc-m` holds an analysis of another project: its own folder project, which also holds its home.
        expect(projectOf(db, "m1")).toEqual({ id: "mixed", name: "Mixed", anchor_id: null });
        expect(projectOf(db, "m2")).toMatchObject({ name: "mixed", anchor_id: "anc-m" });
        expectInvariants(db);
    });
});

describe("migration 14 — the items of the Local files source from the inputs", () => {
    test("duplicate inputs, and nested anchors that give one real path twice, make one item", async () => {
        const db = v13Db();
        anchor(db, "outer", "/data");
        anchor(db, "inner", "/data/trial");
        project(db, "p", "P");
        analysis(db, "a1", "inner", "p");
        analysis(db, "a2", "inner", "p");
        input(db, "a1", "counts.csv", "inner");
        input(db, "a1", "/data/trial/counts.csv", null);
        input(db, "a2", "trial/counts.csv", "outer");

        await migrate(db);

        expect(itemsOf(db, "p")).toEqual([{ path: "/data/trial/counts.csv", entry: "trial/counts.csv", is_dir: 0, created_at: 1 }]);
        expect(db.query("SELECT project_id FROM sources").all()).toEqual([{ project_id: "p" }]);
        expectInvariants(db);
    });

    test("two inputs at one path with two kinds make one item with the kind and the creation time of the first input of the read", async () => {
        const db = v13Db();
        project(db, "p", "P");
        anchor(db, "anc", "/data/trial");
        analysis(db, "a1", "anc", "p", 10);
        analysis(db, "a2", "anc", "p", 20);
        input(db, "a1", "/data/reads", null, false);
        input(db, "a2", "/data/reads", null, true);

        await migrate(db);

        expect(itemsOf(db, "p")).toEqual([{ path: "/data/reads", entry: "data/reads", is_dir: 0, created_at: 10 }]);
        expectInvariants(db);
    });

    test("the first input in the order of the analysis wins, whatever the order of the rows", async () => {
        const db = v13Db();
        project(db, "p", "P");
        anchor(db, "anc", "/data/trial");
        analysis(db, "newer", "anc", "p", 200);
        analysis(db, "older", "anc", "p", 100);
        input(db, "newer", "/data/x", null, true);
        input(db, "older", "/data/x", null, false);

        await migrate(db);

        expect(itemsOf(db, "p")).toEqual([{ path: "/data/x", entry: "data/x", is_dir: 0, created_at: 100 }]);
        expectInvariants(db);
    });

    test("one input in two analyses of two projects makes two sources, each with an item at the path", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p1", "P1");
        project(db, "p2", "P2");
        analysis(db, "a1", "anc", "p1", 10);
        analysis(db, "a2", "anc", "p2", 20);
        input(db, "a1", "/data/x", null);
        input(db, "a2", "/data/x", null);

        await migrate(db);

        expect(itemsOf(db, "p1")).toEqual([{ path: "/data/x", entry: "data/x", is_dir: 0, created_at: 10 }]);
        expect(itemsOf(db, "p2")).toEqual([{ path: "/data/x", entry: "data/x", is_dir: 0, created_at: 20 }]);
        expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sources").get()?.n).toBe(2);
        expectInvariants(db);
    });

    test("a source belongs to its project with a time and a kind, and an item has an id that the code minted", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p", "P");
        analysis(db, "a1", "anc", "p", 10);
        input(db, "a1", "/data/x", null);

        await migrate(db);

        const source = db.query<{ id: string; created_at: number; updated_at: number; kind: string; project_id: string }, []>("SELECT * FROM sources").get();
        expect(source).toMatchObject({ kind: "local", project_id: "p" });
        expect(source?.created_at).toBe(source?.updated_at);
        const item = db.query<{ id: string; updated_at: number; created_at: number }, []>("SELECT id, created_at, updated_at FROM source_items").get();
        // A UUIDv7 has 36 characters, and the version digit 7 is the first character of the third group.
        expect(item?.id).toHaveLength(36);
        expect(item?.id.charAt(14)).toBe("7");
        expect(item).toMatchObject({ created_at: 10, updated_at: 10 });
        expectInvariants(db);
    });

    test("the files of the oldest analysis keep the name of their folder, and a folder of the same name gets the hash", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p", "P");
        analysis(db, "a2", "anc", "p", 200);
        analysis(db, "a1", "anc", "p", 100);
        input(db, "a2", "/b/x/counts.csv", null);
        input(db, "a1", "/a/x/counts.csv", null);
        input(db, "a2", "/a/x/genes.tsv", null);

        await migrate(db);

        expect(itemsOf(db, "p")).toEqual([
            { path: "/a/x/counts.csv", entry: "x/counts.csv", is_dir: 0, created_at: 100 },
            { path: "/a/x/genes.tsv", entry: "x/genes.tsv", is_dir: 0, created_at: 200 },
            { path: "/b/x/counts.csv", entry: `x-${hash8("files:/b/x")}/counts.csv`, is_dir: 0, created_at: 200 },
        ]);
        expectInvariants(db);
    });

    test("an added folder and the files of a folder of one name never share a folder, and the fold of the case decides the clash", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p", "P");
        analysis(db, "a1", "anc", "p", 1);
        input(db, "a1", "/d/y", null, true);
        input(db, "a1", "/a/y/counts.csv", null);
        input(db, "a1", "/b/y/counts.csv", null);
        input(db, "a1", "/a/Data", null, true);
        input(db, "a1", "/b/data", null, true);

        await migrate(db);

        expect(Object.fromEntries(itemsOf(db, "p").map((item) => [item.path, item.entry]))).toEqual({
            "/d/y": "y",
            "/a/y/counts.csv": `y-${hash8("files:/a/y")}/counts.csv`,
            "/b/y/counts.csv": `y-${hash8("files:/b/y")}/counts.csv`,
            "/a/Data": "Data",
            "/b/data": `data-${hash8("dir:/b/data")}`,
        });
        expectInvariants(db);
    });

    test("the files of one folder share its folder, and a file directly under the root gets the folder root", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p", "P");
        analysis(db, "a1", "anc", "p", 1);
        input(db, "a1", "/q/x.csv", null);
        input(db, "a1", "/z/q/x.csv", null);
        input(db, "a1", "/q/y.csv", null);
        input(db, "a1", "/top.csv", null);

        await migrate(db);

        expect(Object.fromEntries(itemsOf(db, "p").map((item) => [item.path, item.entry]))).toEqual({
            "/q/x.csv": "q/x.csv",
            "/z/q/x.csv": `q-${hash8("files:/z/q")}/x.csv`,
            "/q/y.csv": "q/y.csv",
            "/top.csv": "root/top.csv",
        });
        expectInvariants(db);
    });

    test("the entry trigger guards each later insert", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p", "P");
        analysis(db, "a1", "anc", "p", 1);
        input(db, "a1", "/a/x/counts.csv", null);
        input(db, "a1", "/b/y/counts.csv", null);

        await migrate(db);

        const sourceId = present(db.query<{ id: string }, []>("SELECT id FROM sources").get()).id;
        const insert = (entry: string, key: string, path: string): void => {
            db.query("INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, source_id) VALUES (?, 1, 1, ?, ?, ?, 0, ?)").run(
                `i-${entry}`,
                path,
                entry,
                key,
                sourceId,
            );
        };
        expect(() => insert("y", "y/", "/c/y")).toThrow(expect.objectContaining({ code: "SQLITE_CONSTRAINT_TRIGGER" }));
        expect(() => insert("x/counts.csv/deeper", "x/counts.csv/deeper/", "/c/z")).toThrow(expect.objectContaining({ code: "SQLITE_CONSTRAINT_TRIGGER" }));
        insert("zz-free", "zz-free/", "/c/free");
        expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM source_items").get()?.n).toBe(3);
    });

    test("an input that the source rules refuse becomes an item with no state: the home folder, the root, the data root, a dot folder, and the workspace", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p", "P");
        analysis(db, "qc", "anc", "p");
        const refused = ["/Users/u", join(env.dataDir, "credentials.json"), "/Users/u/.ssh/id_rsa"];
        for (const path of refused) input(db, "qc", path, null);
        input(db, "qc", "/", null);
        input(db, "qc", ".inflexa/analyses/qc/runs/out.csv", "anc");

        const warns = await migrate(db);

        expect(items(db).map((item) => item.path)).toEqual([...refused, "/data/trial/.inflexa/analyses/qc/runs/out.csv"].sort());
        expect(warns.find((line) => line.inputs !== undefined)).toMatchObject({ count: 1, inputs: [{ path: "/", reason: "root_path" }] });
        expectInvariants(db);
    });

    test("an anchored dot becomes a folder item of the anchor", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        analysis(db, "a1", "anc", null);
        input(db, "a1", ".", "anc", true);

        await migrate(db);

        const projectId = present(projectOf(db, "a1")).id;
        expect(itemsOf(db, projectId)).toEqual([{ path: "/data/trial", entry: "trial", is_dir: 1, created_at: 1 }]);
        expectInvariants(db);
    });

    test("a path with a trailing slash and an anchored path with .. become canonical", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        analysis(db, "a1", "anc", null);
        input(db, "a1", "/data/counts/", null, true);
        input(db, "a1", "../shared//x.csv", "anc");

        await migrate(db);

        expect(items(db).map(({ path, entry, is_dir }) => ({ path, entry, is_dir }))).toEqual([
            { path: "/data/counts", entry: "counts", is_dir: 1 },
            { path: "/data/shared/x.csv", entry: "shared/x.csv", is_dir: 0 },
        ]);
        expectInvariants(db);
    });

    test("a raw relative dot, a root, and an input whose anchor row is gone make no item and go to the log at warn", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        analysis(db, "a1", "anc", null);
        input(db, "a1", ".", null, true);
        input(db, "a1", "kept.csv", "anc");
        input(db, "a1", "/", null, true);
        handEdit(db, () => input(db, "a1", "lost.csv", "dead-anchor"));

        const warns = await migrate(db);

        expect(items(db).map((item) => item.path)).toEqual(["/data/trial/kept.csv"]);
        const skipped = warns.find((line) => line.inputs !== undefined);
        expect(skipped?.count).toBe(3);
        expect(skipped?.inputs).toEqual([
            { analysisId: "a1", anchorId: null, path: ".", reason: "raw_path_not_absolute" },
            { analysisId: "a1", anchorId: null, path: "/", reason: "root_path" },
            { analysisId: "a1", anchorId: "dead-anchor", path: "lost.csv", reason: "anchor_row_gone" },
        ]);
        expectInvariants(db, []);
    });

    test("a project with no resolved input gets no source", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        analysis(db, "a1", "anc", null);
        input(db, "a1", ".", null, true);

        await migrate(db);

        expect(db.query("SELECT id FROM sources").all()).toEqual([]);
        expectInvariants(db);
    });

    test("a project of 70 input files of one folder gets one source of 70 items in one folder, and no log line about a limit", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p1", "Wide");
        analysis(db, "a1", "anc", "p1");
        for (let i = 0; i < 70; i++) input(db, "a1", `/data/file-${String(i).padStart(2, "0")}.csv`, null);

        const warns = await migrate(db);

        expect(itemsOf(db, "p1")).toHaveLength(70);
        expect(itemsOf(db, "p1").map((item) => item.entry)).toEqual(Array.from({ length: 70 }, (_, i) => `data/file-${String(i).padStart(2, "0")}.csv`));
        expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sources").get()?.n).toBe(1);
        expect(warns).toEqual([]);
        expectInvariants(db);
    });
});

describe("migration 14 — the win32 rows", () => {
    test("an anchored win32 input and a raw win32 input become items in the win32 form, and the project takes the win32 base name", async () => {
        const db = v13Db();
        anchor(db, "anc", "C:\\trial");
        analysis(db, "a1", "anc", null);
        input(db, "a1", "data\\x.csv", "anc");
        input(db, "a1", "D:\\ref\\genes.tsv", null);

        await migrate(db);

        const project = present(projectOf(db, "a1"));
        expect(project).toMatchObject({ name: "trial", anchor_id: "anc" });
        expect(itemsOf(db, project.id)).toEqual([
            { path: "C:\\trial\\data\\x.csv", entry: "data/x.csv", is_dir: 0, created_at: 1 },
            { path: "D:\\ref\\genes.tsv", entry: "ref/genes.tsv", is_dir: 0, created_at: 1 },
        ]);
        expectInvariants(db);
    });

    test("a UNC input, an anchored dot, a forward-slash input, and a lower-case drive become canonical, and the clash rule reads the win32 parent", async () => {
        const db = v13Db();
        anchor(db, "anc", "\\\\srv\\share\\w");
        analysis(db, "a1", "anc", null);
        input(db, "a1", ".", "anc", true);
        input(db, "a1", "c:/Users/u/x.csv", null);
        input(db, "a1", "D:\\other\\u\\x.csv", null);
        input(db, "a1", "\\\\srv\\share\\d\\", null, true);

        await migrate(db);

        const projectId = present(projectOf(db, "a1")).id;
        expect(Object.fromEntries(itemsOf(db, projectId).map((item) => [item.path, item.entry]))).toEqual({
            "\\\\srv\\share\\w": "w",
            "C:\\Users\\u\\x.csv": "u/x.csv",
            "D:\\other\\u\\x.csv": `u-${hash8("files:D:\\other\\u")}/x.csv`,
            "\\\\srv\\share\\d": "d",
        });
        expect(present(projectOf(db, "a1")).name).toBe("w");
        expectInvariants(db);
    });

    test("a drive root, a share root, a device path, and a drive-relative input make no item and go to the log", async () => {
        const db = v13Db();
        anchor(db, "anc", "C:\\trial");
        analysis(db, "a1", "anc", null);
        input(db, "a1", "C:\\", null, true);
        input(db, "a1", "\\\\srv\\share", null, true);
        input(db, "a1", "\\\\?\\C:\\x", null);
        input(db, "a1", "D:x", "anc");
        input(db, "a1", "ok.csv", "anc");

        const warns = await migrate(db);

        expect(items(db).map((item) => item.path)).toEqual(["C:\\trial\\ok.csv"]);
        const skipped = warns.find((line) => line.inputs !== undefined);
        expect(skipped?.inputs?.map((line) => line.reason)).toEqual(["root_path", "root_path", "raw_path_not_absolute", "anchor_path_not_absolute"]);
        expectInvariants(db);
    });
});

describe("migration 14 — the legacy marks and the shape", () => {
    test("each analysis gets a mark, and an analysis made later gets none", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p", "P");
        analysis(db, "a1", "anc", "p");
        analysis(db, "a2", "anc", "p");

        await migrate(db);
        analysis(db, "a3", "anc", "p");

        expect(db.query("SELECT analysis_id FROM legacy_input_moves ORDER BY analysis_id").all()).toEqual([{ analysis_id: "a1" }, { analysis_id: "a2" }]);
    });
});
