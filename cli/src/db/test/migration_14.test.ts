import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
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
    const result = runMigrations(db, migrations);
    await log.stop();
    expect(result.isOk()).toBe(true);
    return log.lines.map((line) => parsedJson(line, logLine)).filter((line) => line.level === 40);
}

function projectOf(db: Database, analysisId: string): { id: string; name: string; anchor_id: string | null } | null {
    return db
        .query<{ id: string; name: string; anchor_id: string | null }, [string]>(
            "SELECT p.id, p.name, p.anchor_id FROM analyses a JOIN projects p ON p.id = a.project_id WHERE a.id = ?",
        )
        .get(analysisId);
}

function sources(db: Database): { path: string; is_dir: number }[] {
    return db.query<{ path: string; is_dir: number }, []>("SELECT path, is_dir FROM sources ORDER BY path").all();
}

function links(db: Database): { project_id: string; path: string; attached_at: number }[] {
    return db
        .query<{ project_id: string; path: string; attached_at: number }, []>(
            "SELECT ps.project_id, s.path, ps.attached_at FROM project_sources ps JOIN sources s ON s.id = ps.source_id ORDER BY ps.project_id, s.path",
        )
        .all();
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
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM source_states").get()?.n).toBe(0);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM source_reports").get()?.n).toBe(0);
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
        expect(sources(db)).toEqual([]);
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

describe("migration 14 — the sources from the inputs", () => {
    test("duplicate inputs, and nested anchors that give one real path twice, make one source and one link", async () => {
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

        expect(sources(db)).toEqual([{ path: "/data/trial/counts.csv", is_dir: 0 }]);
        expect(links(db)).toEqual([{ project_id: "p", path: "/data/trial/counts.csv", attached_at: 1 }]);
        expectInvariants(db);
    });

    test("two inputs at one path with two kinds make one source with the kind of the first input of the read", async () => {
        const db = v13Db();
        project(db, "p", "P");
        anchor(db, "anc", "/data/trial");
        analysis(db, "a1", "anc", "p");
        analysis(db, "a2", "anc", "p");
        input(db, "a1", "/data/reads", null, true);
        input(db, "a2", "/data/reads", null, false);

        await migrate(db);

        expect(sources(db)).toEqual([{ path: "/data/reads", is_dir: 1 }]);
        expectInvariants(db);
    });

    test("one input in two analyses of two projects makes one source with a link to each project", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p1", "P1");
        project(db, "p2", "P2");
        analysis(db, "a1", "anc", "p1", 10);
        analysis(db, "a2", "anc", "p2", 20);
        input(db, "a1", "/data/x", null);
        input(db, "a2", "/data/x", null);

        await migrate(db);

        expect(sources(db)).toEqual([{ path: "/data/x", is_dir: 0 }]);
        expect(links(db)).toEqual([
            { project_id: "p1", path: "/data/x", attached_at: 10 },
            { project_id: "p2", path: "/data/x", attached_at: 20 },
        ]);
        expectInvariants(db);
    });

    test("the newest analysis gives the attach time", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p1", "P1");
        analysis(db, "a2", "anc", "p1", 200);
        analysis(db, "a1", "anc", "p1", 100);
        input(db, "a2", "/data/x", null);
        input(db, "a1", "/data/x", null);
        input(db, "a1", "/data/y", null);

        await migrate(db);

        expect(links(db)).toEqual([
            { project_id: "p1", path: "/data/x", attached_at: 200 },
            { project_id: "p1", path: "/data/y", attached_at: 100 },
        ]);
        expectInvariants(db);
    });

    test("a refused input becomes a source with no state: the home folder, the root, the data root, a dot folder, and the workspace", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p", "P");
        analysis(db, "qc", "anc", "p");
        const refused = ["/Users/u", "/", join(env.dataDir, "credentials.json"), "/Users/u/.ssh/id_rsa"];
        for (const path of refused) input(db, "qc", path, null);
        input(db, "qc", ".inflexa/analyses/qc/runs/out.csv", "anc");

        await migrate(db);

        expect(sources(db).map((s) => s.path)).toEqual([...refused, "/data/trial/.inflexa/analyses/qc/runs/out.csv"].sort());
        expect(links(db)).toHaveLength(5);
        expectInvariants(db);
    });

    test("an anchored dot becomes a source of the folder of its anchor", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        analysis(db, "a1", "anc", null);
        input(db, "a1", ".", "anc", true);

        await migrate(db);

        expect(sources(db)).toEqual([{ path: "/data/trial", is_dir: 1 }]);
        expect(links(db)).toEqual([{ project_id: present(projectOf(db, "a1")).id, path: "/data/trial", attached_at: 1 }]);
        expectInvariants(db);
    });

    test("a path with a trailing slash and an anchored path with .. become canonical", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        analysis(db, "a1", "anc", null);
        input(db, "a1", "/data/counts/", null, true);
        input(db, "a1", "../shared//x.csv", "anc");

        await migrate(db);

        expect(sources(db)).toEqual([
            { path: "/data/counts", is_dir: 1 },
            { path: "/data/shared/x.csv", is_dir: 0 },
        ]);
        expectInvariants(db);
    });

    test("a raw relative dot and an input whose anchor row is gone make no source and go to the log at warn", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        analysis(db, "a1", "anc", null);
        input(db, "a1", ".", null, true);
        input(db, "a1", "kept.csv", "anc");
        handEdit(db, () => input(db, "a1", "lost.csv", "dead-anchor"));

        const warns = await migrate(db);

        expect(sources(db)).toEqual([{ path: "/data/trial/kept.csv", is_dir: 0 }]);
        const skipped = warns.find((line) => line.inputs !== undefined);
        expect(skipped?.count).toBe(2);
        expect(skipped?.inputs).toEqual([
            { analysisId: "a1", anchorId: null, path: ".", reason: "raw_path_not_absolute" },
            { analysisId: "a1", anchorId: "dead-anchor", path: "lost.csv", reason: "anchor_row_gone" },
        ]);
        expectInvariants(db);
    });

    test("a project above 64 links keeps each link, and the log names it with the count", async () => {
        const db = v13Db();
        anchor(db, "anc", "/data/trial");
        project(db, "p1", "Wide");
        analysis(db, "a1", "anc", "p1");
        for (let i = 0; i < 70; i++) input(db, "a1", `/data/file-${String(i).padStart(2, "0")}.csv`, null);

        const warns = await migrate(db);

        expect(links(db)).toHaveLength(70);
        expect(warns.find((line) => line.projectId === "p1")).toMatchObject({ projectName: "Wide", count: 70 });
        expectInvariants(db);
    });
});
