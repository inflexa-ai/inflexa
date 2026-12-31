import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";

import type { Database } from "bun:sqlite";

import { freshDb } from "../../test_support/db.ts";
import { present } from "../../lib/present.ts";
import { tryMutation } from "../util.ts";
import {
    addItems,
    claimStoreFlight,
    createProject,
    deleteAnalysis,
    deleteAnchor,
    deleteDeadStoreFlight,
    deleteLegacyInputMove,
    deleteProject,
    deletePrunedAnchors,
    deleteStoreFlight,
    enqueuePendingStoreAdd,
    forgetDeletedAnalyses,
    forgetDeletedProject,
    insertAnalysis,
    insertAnchor,
    recordAnalysisActivity,
    recordRecentFile,
    recordRunSeen,
    subscribeStoreFlight,
    updateAnalysisProject,
    updateAnalysisProvenance,
    updateProject,
} from "../primary_mutation.ts";
import {
    getAnalysisPlace,
    getProjectOfAnchor,
    getProvenanceVersion,
    listAnchorHomes,
    listAnchorPathsOfProject,
    listAskedSiblings,
    listDeletedAnalyses,
    listDeletedProjects,
    listLegacyInputMoves,
    listLegacyInputMovesOfProject,
    listProjectSiblings,
    type LegacyInputMove,
} from "../primary_query.ts";
import { asStr256 } from "../../lib/types.ts";
import type { Analysis } from "../../types/analysis.ts";
import type { Project } from "../../types/project.ts";

let conn: Database;

beforeEach(() => {
    conn = freshDb();
});

function anchor(id: string, cachedPath: string): void {
    insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
}

function newProject(name: string): Project {
    return createProject({ name: asStr256(name), description: null, tags: [] })._unsafeUnwrap();
}

function analysis(id: string, anchorId: string, createdAt = 1_000): Omit<Analysis, "projectId"> {
    return { id, createdAt, updatedAt: createdAt, name: asStr256(id), slug: id, anchorId };
}

/** Inserts an analysis into a named project. */
function seed(id: string, anchorId: string, projectId: string, createdAt = 1_000): void {
    const outcome = insertAnalysis(analysis(id, anchorId, createdAt), { type: "named", projectId, becomesHome: false })._unsafeUnwrap();
    expect(outcome?.type).toBe("inserted");
}

/** Each row of each table. */
function rowsOfAll(): unknown[] {
    return conn
        .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map(({ name }) => [name, conn.query(`SELECT * FROM ${name}`).all()]);
}

function count(sql: string): number {
    return conn.query<{ n: number }, []>(sql).get()?.n ?? -1;
}

/** Deletes an anchor row and keeps the analyses that name it, the state after a hand edit of the database. */
function dropAnchorRow(id: string): void {
    conn.run("PRAGMA foreign_keys = OFF");
    conn.run("DELETE FROM anchors WHERE id = ?", [id]);
    conn.run("PRAGMA foreign_keys = ON");
}

/** The SQL texts that `call` prepares on the connection, thus a plan test reads the statements of the function and not a copy of them. */
function statementsOf(call: () => unknown): string[] {
    const query = spyOn(conn, "query");
    try {
        call();
        return query.mock.calls.map(([sql]) => sql);
    } finally {
        query.mockRestore();
    }
}

function statementOf(call: () => unknown): string {
    return statementsOf(call)[0] ?? "";
}

function planOf(sql: string, ...params: (string | number | null)[]): string[] {
    return conn
        .query<{ detail: string }, (string | number | null)[]>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((row) => row.detail);
}

/** The items of an add: `n` files at `/data/f{i}`, and the id of the source that the add makes when the project has none. */
function itemsOf(...paths: string[]): { refs: { id: string; path: string; isDir: boolean }[]; newSourceId: string; copyPaths: ReadonlySet<string> } {
    return { refs: paths.map((path) => ({ id: `item-${path}`, path, isDir: false })), newSourceId: `src-${paths[0] ?? ""}`, copyPaths: new Set() };
}

function files(n: number, dir = "data"): string[] {
    return Array.from({ length: n }, (_, i) => `/${dir}/f${i}`);
}

describe("a null project is refused", () => {
    test("an insert and an update with a NULL project give project_required with the message of the trigger", () => {
        anchor("anc", "/data/trial");
        const project = newProject("P");
        seed("a1", "anc", project.id);

        const insert = tryMutation("probe", (c) =>
            c.run("INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id, project_id) VALUES ('a2', 1, 1, 'a2', 'a2', 'anc', NULL)"),
        )._unsafeUnwrapErr();
        const update = tryMutation("probe", (c) => c.run("UPDATE analyses SET project_id = NULL WHERE id = 'a1'"))._unsafeUnwrapErr();

        for (const error of [insert, update]) {
            expect(error).toMatchObject({ type: "constraint_violation", constraint: "project_required" });
            if (error.type === "constraint_violation")
                expect(error.cause).toMatchObject({ code: "SQLITE_CONSTRAINT_TRIGGER", message: "analyses.project_id must not be NULL" });
        }
        expect(count("SELECT COUNT(*) AS n FROM analyses WHERE project_id IS NULL")).toBe(0);
    });

    test("a refusal of another trigger stays mutation_failed", () => {
        conn.run("CREATE TEMP TRIGGER probe_refusal BEFORE INSERT ON anchors BEGIN SELECT RAISE(ABORT, 'another refusal'); END");

        const error = tryMutation("probe", (c) =>
            c.run("INSERT INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES ('x', 1, 1, '/x', 1, 1)"),
        )._unsafeUnwrapErr();

        expect(error.type).toBe("mutation_failed");
    });
});

describe("insertAnalysis", () => {
    beforeEach(() => {
        anchor("anc", "/data/trial");
    });

    test("the first analysis in a folder makes its project with that folder as its home, and the second joins it", () => {
        const first = insertAnalysis(analysis("qc", "anc"), { type: "folder", newProjectId: "prj-new" })._unsafeUnwrap();
        const second = insertAnalysis(analysis("de", "anc"), { type: "folder", newProjectId: "prj-unused" })._unsafeUnwrap();

        expect(first).toMatchObject({ type: "inserted", projectCreated: true, project: { id: "prj-new", name: "trial", anchorId: "anc" } });
        expect(first).toMatchObject({ analysis: { id: "qc", projectId: "prj-new" } });
        expect(second).toMatchObject({ type: "inserted", projectCreated: false, project: { id: "prj-new" }, analysis: { projectId: "prj-new" } });
        expect(count("SELECT COUNT(*) AS n FROM projects")).toBe(1);
        expect(getProjectOfAnchor("anc")._unsafeUnwrap()?.id).toBe("prj-new");
    });

    test("an analysis in a folder with a project gets each column of the project row", () => {
        insertAnalysis(analysis("qc", "anc"), { type: "folder", newProjectId: "prj-new" })._unsafeUnwrap();
        expect(updateProject("prj-new", { name: asStr256("Trial"), description: "the trial", tags: ["rna", "qc"] })._unsafeUnwrap()).toBe(1);

        const outcome = insertAnalysis(analysis("de", "anc"), { type: "folder", newProjectId: "prj-unused" })._unsafeUnwrap();

        expect(outcome).toMatchObject({ type: "inserted", projectCreated: false, project: present(getProjectOfAnchor("anc")._unsafeUnwrap()) });
    });

    test("a name that is taken gets a suffix", () => {
        newProject("trial");
        anchor("anc-other", "/other/trial");

        const outcome = insertAnalysis(analysis("qc", "anc-other"), { type: "folder", newProjectId: "prj-2" })._unsafeUnwrap();

        expect(outcome).toMatchObject({ project: { name: "trial (2)", anchorId: "anc-other" }, projectCreated: true });
    });

    test("a named project wins over the folder", () => {
        insertAnalysis(analysis("qc", "anc"), { type: "folder", newProjectId: "prj-folder" })._unsafeUnwrap();
        const cohort = newProject("cohort");

        const outcome = insertAnalysis(analysis("de", "anc"), { type: "named", projectId: cohort.id, becomesHome: false })._unsafeUnwrap();

        expect(outcome).toMatchObject({ type: "inserted", projectCreated: false, project: { id: cohort.id }, analysis: { projectId: cohort.id } });
    });

    test("a named project with no home folder gets the folder of the analysis as its home", () => {
        const project = newProject("cohort");
        const later = project.updatedAt + 5_000;

        const outcome = insertAnalysis(analysis("qc", "anc", later), { type: "named", projectId: project.id, becomesHome: true })._unsafeUnwrap();

        const stored = present(getProjectOfAnchor("anc")._unsafeUnwrap());
        expect(stored).toEqual({ ...project, updatedAt: later, anchorId: "anc" });
        expect(outcome).toMatchObject({ type: "inserted", projectCreated: false, project: stored, analysis: { projectId: project.id } });
    });

    test("a new home folder never moves updated_at of the project back", () => {
        const project = newProject("cohort");

        const outcome = insertAnalysis(analysis("qc", "anc", 5_000), { type: "named", projectId: project.id, becomesHome: true })._unsafeUnwrap();

        expect(outcome).toMatchObject({ type: "inserted", project: { updatedAt: project.updatedAt, anchorId: "anc" } });
        expect(present(getProjectOfAnchor("anc")._unsafeUnwrap()).updatedAt).toBe(project.updatedAt);
    });

    test("a named project with a home folder gives project_has_folder, and nothing is written", () => {
        const project = newProject("cohort");
        anchor("anc-other", "/other/trial");
        conn.run("UPDATE projects SET anchor_id = 'anc' WHERE id = ?", [project.id]);
        const stored = present(getProjectOfAnchor("anc")._unsafeUnwrap());

        const outcome = insertAnalysis(
            analysis("de", "anc-other", project.updatedAt + 5_000),
            { type: "named", projectId: project.id, becomesHome: true },
            itemsOf("/data/x"),
        )._unsafeUnwrap();

        expect(outcome).toEqual({ type: "project_has_folder" });
        expect(getProjectOfAnchor("anc")._unsafeUnwrap()).toEqual(stored);
        expect(getProjectOfAnchor("anc-other")._unsafeUnwrap()).toBeNull();
        for (const table of ["analyses", "sources", "source_items"]) expect(count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    });

    test("a named project with an analysis and no home folder gives project_has_folder, and nothing is written", () => {
        const project = newProject("cohort");
        seed("qc", "anc", project.id);
        const row = conn.query("SELECT anchor_id, updated_at FROM projects WHERE id = ?");
        const before = row.get(project.id);

        const outcome = insertAnalysis(
            analysis("de", "anc", project.updatedAt + 5_000),
            { type: "named", projectId: project.id, becomesHome: true },
            itemsOf("/data/x"),
        )._unsafeUnwrap();

        expect(outcome).toEqual({ type: "project_has_folder" });
        expect(row.get(project.id)).toEqual(before);
        expect(count("SELECT COUNT(*) AS n FROM analyses")).toBe(1);
        for (const table of ["sources", "source_items"]) expect(count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    });

    test("a named project keeps no home folder when the caller does not ask for one", () => {
        const project = newProject("cohort");

        const outcome = insertAnalysis(analysis("qc", "anc", 5_000), { type: "named", projectId: project.id, becomesHome: false })._unsafeUnwrap();

        expect(outcome).toMatchObject({ type: "inserted", project });
        expect(getProjectOfAnchor("anc")._unsafeUnwrap()).toBeNull();
    });

    test("a home folder of another project is refused, and nothing is written", () => {
        insertAnalysis(analysis("qc", "anc"), { type: "folder", newProjectId: "prj" })._unsafeUnwrap();
        const cohort = newProject("cohort");

        const error = insertAnalysis(
            analysis("de", "anc", 5_000),
            { type: "named", projectId: cohort.id, becomesHome: true },
            itemsOf("/data/x"),
        )._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "constraint_violation", constraint: "unique" });
        expect(count("SELECT COUNT(*) AS n FROM analyses")).toBe(1);
        for (const table of ["sources", "source_items"]) expect(count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
        expect(conn.query("SELECT anchor_id, updated_at FROM projects WHERE id = ?").get(cohort.id)).toEqual({
            anchor_id: null,
            updated_at: cohort.updatedAt,
        });
    });

    test("the row equals the entity, with the caller's id, and its activity time is its creation time", () => {
        const project = newProject("P");

        insertAnalysis(analysis("a1", "anc", 5_000), { type: "named", projectId: project.id, becomesHome: false })._unsafeUnwrap();

        const row = conn.query("SELECT id, created_at, updated_at, name, slug, anchor_id, project_id, last_activity_at FROM analyses").get();
        expect(row).toEqual({
            id: "a1",
            created_at: 5_000,
            updated_at: 5_000,
            name: "a1",
            slug: "a1",
            anchor_id: "anc",
            project_id: project.id,
            last_activity_at: 5_000,
        });
    });

    test("a missing project gives null on the ok channel, and no row changes", () => {
        expect(insertAnalysis(analysis("a1", "anc"), { type: "named", projectId: "p9", becomesHome: true })._unsafeUnwrap()).toBeNull();
        expect(count("SELECT COUNT(*) AS n FROM analyses")).toBe(0);
    });

    test("a missing anchor is a foreign_key violation, not a missing project, for a named and a folder project", () => {
        const project = newProject("P");

        const named = insertAnalysis(analysis("a1", "pruned"), { type: "named", projectId: project.id, becomesHome: false })._unsafeUnwrapErr();
        const folder = insertAnalysis(analysis("a2", "pruned"), { type: "folder", newProjectId: "prj-x" })._unsafeUnwrapErr();

        for (const error of [named, folder]) expect(error).toMatchObject({ type: "constraint_violation", constraint: "foreign_key" });
        expect(count("SELECT COUNT(*) AS n FROM projects")).toBe(1);
        expect(count("SELECT COUNT(*) AS n FROM analyses")).toBe(0);
    });

    test("a creation with source paths makes the source of the new project with the entries of the clash rule", () => {
        const outcome = insertAnalysis(
            analysis("qc", "anc", 7_000),
            { type: "folder", newProjectId: "prj" },
            itemsOf("/a/x/counts.csv", "/b/x/counts.csv"),
        )._unsafeUnwrap();
        const hashed = `x-${createHash("sha256").update("files:/b/x").digest("hex").slice(0, 8)}/counts.csv`;

        expect(outcome).toMatchObject({ type: "inserted", sourceId: "src-/a/x/counts.csv", items: [{ entry: "x/counts.csv" }, { entry: hashed }] });
        expect(conn.query("SELECT id, project_id, kind FROM sources").all()).toEqual([{ id: "src-/a/x/counts.csv", project_id: "prj", kind: "local" }]);
        expect(conn.query("SELECT path, entry, created_at FROM source_items ORDER BY path").all()).toEqual([
            { path: "/a/x/counts.csv", entry: "x/counts.csv", created_at: 7_000 },
            { path: "/b/x/counts.csv", entry: hashed, created_at: 7_000 },
        ]);
    });

    test("a creation stores the consent of its items, and a creation with no consent stores 0", () => {
        insertAnalysis(
            analysis("qc", "anc"),
            { type: "folder", newProjectId: "prj" },
            { ...itemsOf("/a/x/counts.csv"), copyPaths: new Set(["/a/x/counts.csv"]) },
        )._unsafeUnwrap();
        insertAnalysis(analysis("de", "anc"), { type: "named", projectId: "prj", becomesHome: false }, itemsOf("/b/y/counts.csv"))._unsafeUnwrap();
        insertAnalysis(analysis("gs", "anc"), { type: "named", projectId: "prj", becomesHome: false }, itemsOf("/a/x/counts.csv"))._unsafeUnwrap();

        expect(conn.query("SELECT path, copy_allowed FROM source_items ORDER BY path").all()).toEqual([
            { path: "/a/x/counts.csv", copy_allowed: 1 },
            { path: "/b/y/counts.csv", copy_allowed: 0 },
        ]);
    });

    test("a creation with no source path makes no source", () => {
        const outcome = insertAnalysis(analysis("qc", "anc"), { type: "folder", newProjectId: "prj" })._unsafeUnwrap();

        expect(outcome).toMatchObject({ type: "inserted", sourceId: null, items: [] });
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(0);
    });

    test("a creation in a project with a source adds to that source, and keeps its id", () => {
        const p1 = newProject("P1");
        const first = addItems(p1.id, itemsOf("/a/x/counts.csv").refs, "src-first", new Set())._unsafeUnwrap();

        const outcome = insertAnalysis(
            analysis("qc", "anc"),
            { type: "named", projectId: p1.id, becomesHome: false },
            itemsOf("/b/y/counts.csv"),
        )._unsafeUnwrap();

        expect(first.sourceId).toBe("src-first");
        expect(outcome).toMatchObject({ type: "inserted", sourceId: "src-first", items: [{ entry: "y/counts.csv" }] });
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(1);
        expect(count("SELECT COUNT(*) AS n FROM source_items")).toBe(2);
    });

    test("a creation runs the statements of addItems, and a project with many paths needs no more", () => {
        anchor("anc-many", "/data/many");
        anchor("anc-one", "/data/one");
        const statements = (paths: string[], anchorId: string): number => {
            const query = spyOn(conn, "query");
            try {
                insertAnalysis(analysis(`qc-${anchorId}`, anchorId), { type: "folder", newProjectId: `prj-${anchorId}` }, itemsOf(...paths))._unsafeUnwrap();
                return query.mock.calls.length;
            } finally {
                query.mockRestore();
            }
        };

        expect(statements(files(70, "many"), "anc-many")).toBe(statements(files(1, "one"), "anc-one"));
    });

    test("a failed creation writes no project, no analysis, no source, and no item", () => {
        const project = newProject("P1");

        const error = insertAnalysis(
            analysis("qc", "pruned"),
            { type: "named", projectId: project.id, becomesHome: false },
            itemsOf("/data/x"),
        )._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "constraint_violation", constraint: "foreign_key" });
        for (const table of ["analyses", "sources", "source_items"]) expect(count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    });

    test("a failed creation of a folder project writes no project", () => {
        const error = insertAnalysis(analysis("qc", "pruned"), { type: "folder", newProjectId: "prj" }, itemsOf("/data/x"))._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "constraint_violation", constraint: "foreign_key" });
        for (const table of ["projects", "analyses", "sources", "source_items"]) expect(count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    });

    test("a path that is not canonical rolls back the project, the analysis, and the items", () => {
        const error = insertAnalysis(analysis("qc", "anc"), { type: "folder", newProjectId: "prj" }, itemsOf("/data/ok", "/data/bad/"))._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "constraint_violation", constraint: "check" });
        for (const table of ["projects", "analyses", "sources", "source_items"]) expect(count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    });

    test("a new analysis has no legacy mark", () => {
        insertAnalysis(analysis("qc", "anc"), { type: "folder", newProjectId: "prj" })._unsafeUnwrap();

        expect(count("SELECT COUNT(*) AS n FROM legacy_input_moves")).toBe(0);
    });
});

describe("updateAnalysisProject", () => {
    beforeEach(() => {
        anchor("anc", "/data/trial");
    });

    test("one targeted write moves the analysis and returns the rows changed, 0 for an unknown analysis", () => {
        const from = newProject("from");
        const to = newProject("to");
        seed("a1", "anc", from.id);

        expect(updateAnalysisProject("a1", to.id)._unsafeUnwrap()).toBe(1);
        expect(updateAnalysisProject("nope", to.id)._unsafeUnwrap()).toBe(0);
        expect(conn.query("SELECT project_id FROM analyses WHERE id = 'a1'").get()).toEqual({ project_id: to.id });
    });

    test("a missing project gives null on the ok channel, and the analysis keeps its project", () => {
        const from = newProject("from");
        seed("a1", "anc", from.id);

        expect(updateAnalysisProject("a1", "p9")._unsafeUnwrap()).toBeNull();
        expect(conn.query("SELECT project_id FROM analyses WHERE id = 'a1'").get()).toEqual({ project_id: from.id });
    });
});

describe("deleteProject", () => {
    beforeEach(() => {
        anchor("anc", "/data/trial");
    });

    test("a project with an analysis gives project_not_empty, and the project, its source, and its items stay", () => {
        const p1 = newProject("P1");
        seed("a1", "anc", p1.id);
        addItems(p1.id, itemsOf(...files(2)).refs, "src-1", new Set())._unsafeUnwrap();

        expect(deleteProject(p1.id)._unsafeUnwrapErr()).toEqual({ type: "project_not_empty", projectId: p1.id });

        expect(count("SELECT COUNT(*) AS n FROM projects")).toBe(1);
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(1);
        expect(count("SELECT COUNT(*) AS n FROM source_items")).toBe(2);
    });

    test("an empty project goes with its source and what hangs on it, and the source of another project stays", () => {
        const p1 = newProject("P1");
        const p2 = newProject("P2");
        addItems(p1.id, itemsOf("/data/only", "/data/shared").refs, "src-1", new Set())._unsafeUnwrap();
        addItems(p2.id, [{ id: "other-item", path: "/data/shared", isDir: true }], "src-2", new Set())._unsafeUnwrap();
        conn.run("INSERT INTO source_states (source_id) VALUES ('src-1')");
        conn.run("INSERT INTO source_reports (report, source_id) VALUES ('{}', 'src-1')");

        expect(deleteProject(p1.id)._unsafeUnwrap()).toEqual({ deleted: 1, deletedSourceIds: ["src-1"] });

        expect(conn.query("SELECT id, project_id FROM sources").all()).toEqual([{ id: "src-2", project_id: p2.id }]);
        expect(conn.query("SELECT id FROM source_items").all()).toEqual([{ id: "other-item" }]);
        expect(count("SELECT COUNT(*) AS n FROM source_states")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM source_reports")).toBe(0);
    });

    test("an unknown project deletes nothing", () => {
        expect(deleteProject("nope")._unsafeUnwrap()).toEqual({ deleted: 0, deletedSourceIds: [] });
    });

    function deletedRows(): { id: string; created_at: number }[] {
        return conn.query<{ id: string; created_at: number }, []>("SELECT id, created_at FROM deleted_projects ORDER BY id").all();
    }

    test("a delete leaves the row of the project, with the time of the delete", () => {
        const p1 = newProject("P1");
        newProject("P2");
        const before = Date.now();

        expect(deleteProject(p1.id)._unsafeUnwrap().deleted).toBe(1);

        const rows = deletedRows();
        expect(rows.map((row) => row.id)).toEqual([p1.id]);
        expect(rows[0]?.created_at).toBeGreaterThanOrEqual(before);
        expect(rows[0]?.created_at).toBeLessThanOrEqual(Date.now());
    });

    test("a refused delete leaves no row", () => {
        const p1 = newProject("P1");
        seed("a1", "anc", p1.id);

        expect(deleteProject(p1.id)._unsafeUnwrapErr()).toEqual({ type: "project_not_empty", projectId: p1.id });

        expect(deletedRows()).toEqual([]);
    });

    test("a project that does not exist leaves no row, and a second delete adds none", () => {
        const p1 = newProject("P1");

        expect(deleteProject("nope")._unsafeUnwrap().deleted).toBe(0);
        expect(deletedRows()).toEqual([]);

        expect(deleteProject(p1.id)._unsafeUnwrap().deleted).toBe(1);
        const rows = deletedRows();
        expect(deleteProject(p1.id)._unsafeUnwrap().deleted).toBe(0);
        expect(deletedRows()).toEqual(rows);
    });

    test("the project, its source, and its items stay when the row cannot be written", () => {
        const p1 = newProject("P1");
        addItems(p1.id, itemsOf(...files(2)).refs, "src-1", new Set())._unsafeUnwrap();
        conn.run("CREATE TEMP TRIGGER probe_refusal BEFORE INSERT ON deleted_projects BEGIN SELECT RAISE(ABORT, 'row refusal'); END");

        const error = deleteProject(p1.id)._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "mutation_failed", op: "deleteProject", cause: { message: "row refusal" } });
        expect(count("SELECT COUNT(*) AS n FROM projects")).toBe(1);
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(1);
        expect(count("SELECT COUNT(*) AS n FROM source_items")).toBe(2);
        expect(deletedRows()).toEqual([]);
    });
});

describe("the deleted projects", () => {
    beforeEach(() => {
        conn.run("INSERT INTO deleted_projects (id, created_at) VALUES ('b', 2), ('d', 3), ('a', 3), ('c', 1)");
    });

    test("the list gives at most the limit, the oldest delete first, and the id breaks a tie", () => {
        expect(listDeletedProjects(10)._unsafeUnwrap()).toEqual(["c", "b", "a", "d"]);
        expect(listDeletedProjects(2)._unsafeUnwrap()).toEqual(["c", "b"]);
    });

    test("a forget removes the row of one project, and gives the count of the rows", () => {
        expect(forgetDeletedProject("b")._unsafeUnwrap()).toBe(1);
        expect(forgetDeletedProject("b")._unsafeUnwrap()).toBe(0);
        expect(listDeletedProjects(10)._unsafeUnwrap()).toEqual(["c", "a", "d"]);
    });

    test("the list sorts the rows of the table with no index of its own", () => {
        const plan = planOf(
            statementOf(() => listDeletedProjects(10)._unsafeUnwrap()),
            10,
        );

        expect(plan).toEqual(["SCAN deleted_projects", "USE TEMP B-TREE FOR ORDER BY"]);
    });
});

describe("the deleted analyses", () => {
    const EARLIER = { id: "before-this-table", created_at: 0 };

    function deletedRows(): { id: string; created_at: number }[] {
        return conn.query<{ id: string; created_at: number }, []>("SELECT id, created_at FROM deleted_analyses ORDER BY created_at").all();
    }

    /** The project `P` with the analyses `a1` and `a2`. */
    function seedTwo(): Project {
        anchor("n1", "/data/one");
        const project = newProject("P");
        for (const id of ["a1", "a2"]) seed(id, "n1", project.id);
        return project;
    }

    test("a delete leaves the row of the analysis, with the time of the delete", () => {
        seedTwo();
        const before = Date.now();

        expect(deleteAnalysis("a1", "any")._unsafeUnwrap()).toBe("deleted");

        const [earlier, row, ...others] = deletedRows();
        expect([earlier, row?.id, others]).toEqual([EARLIER, "a1", []]);
        expect(row?.created_at).toBeGreaterThanOrEqual(before);
        expect(row?.created_at).toBeLessThanOrEqual(Date.now());
    });

    test("an analysis that does not exist leaves no row", () => {
        seedTwo();

        for (const expected of ["any", { chainHash: null }, { chainHash: "chain-1" }] as const)
            expect(deleteAnalysis("nope", expected)._unsafeUnwrap()).toBe("absent");
        expect(deletedRows()).toEqual([EARLIER]);
    });

    test.each([
        ["no document", null],
        ["a document", "chain-1"],
    ])("a delete that knows %s writes nothing after a newer document", (_name, chainHash) => {
        seedTwo();
        recordRunSeen("r1", "a1", 5_000)._unsafeUnwrap();
        if (chainHash !== null) updateAnalysisProvenance("a1", "old", chainHash, "s")._unsafeUnwrap();
        const known = present(getProvenanceVersion("a1")._unsafeUnwrap());
        updateAnalysisProvenance("a1", "newer", "chain-2", "s")._unsafeUnwrap();
        const before = rowsOfAll();

        expect(deleteAnalysis("a1", known)._unsafeUnwrap()).toBe("changed");
        expect(rowsOfAll()).toEqual(before);

        const newest = present(getProvenanceVersion("a1")._unsafeUnwrap());
        const statements = statementsOf(() => expect(deleteAnalysis("a1", newest)._unsafeUnwrap()).toBe("deleted"));
        expect(statements.map((sql) => sql.split(" ", 1)[0])).toEqual(["DELETE", "INSERT"]);
        expect(count("SELECT COUNT(*) AS n FROM analyses WHERE id = 'a1'")).toBe(0);
    });

    test("a delete that takes any document deletes an analysis that has one", () => {
        seedTwo();
        updateAnalysisProvenance("a1", "old", "chain-1", "s")._unsafeUnwrap();

        expect(deleteAnalysis("a1", "any")._unsafeUnwrap()).toBe("deleted");
        expect(count("SELECT COUNT(*) AS n FROM analyses WHERE id = 'a1'")).toBe(0);
    });

    test("the version of a document says that there is one, also with no chain hash, and an analysis with no row gives null", () => {
        seedTwo();

        expect(getProvenanceVersion("nope")._unsafeUnwrap()).toBeNull();
        expect(getProvenanceVersion("a1")._unsafeUnwrap()).toEqual({ isStored: false, chainHash: null });
        updateAnalysisProvenance("a1", "{}", "chain-1", "s")._unsafeUnwrap();
        expect(getProvenanceVersion("a1")._unsafeUnwrap()).toEqual({ isStored: true, chainHash: "chain-1" });

        conn.run("UPDATE analyses SET provenance_chain_hash = NULL WHERE id = 'a1'");
        const old = present(getProvenanceVersion("a1")._unsafeUnwrap());
        expect(old).toEqual({ isStored: true, chainHash: null });
        expect(deleteAnalysis("a1", old)._unsafeUnwrap()).toBe("deleted");
    });

    test("an analysis that comes back with the same id goes away again, and each delete gives its row a later time", () => {
        const { id } = seedTwo();
        const before = Date.now();
        conn.run("INSERT INTO deleted_analyses (id, created_at) VALUES ('a1', 7)");

        expect(deleteAnalysis("a1", "any")._unsafeUnwrap()).toBe("deleted");
        expect(deletedRows()[1]?.created_at).toBeGreaterThanOrEqual(before);

        const ahead = Date.now() + 60_000;
        conn.query("UPDATE deleted_analyses SET created_at = ? WHERE id = 'a1'").run(ahead);
        seed("a1", "n1", id);
        expect(deleteAnalysis("a1", "any")._unsafeUnwrap()).toBe("deleted");

        expect(count("SELECT COUNT(*) AS n FROM analyses WHERE id = 'a1'")).toBe(0);
        expect(deletedRows()).toEqual([EARLIER, { id: "a1", created_at: ahead + 1 }]);
    });

    test("the analysis and its child rows stay when the row cannot be written", () => {
        seedTwo();
        recordRunSeen("r1", "a1", 5_000)._unsafeUnwrap();
        conn.run("CREATE TEMP TRIGGER probe_refusal BEFORE INSERT ON deleted_analyses BEGIN SELECT RAISE(ABORT, 'row refusal'); END");

        expect(deleteAnalysis("a1", "any")._unsafeUnwrapErr()).toMatchObject({
            type: "mutation_failed",
            op: "deleteAnalysis",
            cause: { message: "row refusal" },
        });

        expect(count("SELECT COUNT(*) AS n FROM analyses")).toBe(2);
        expect(count("SELECT COUNT(*) AS n FROM run_seen_marks")).toBe(1);
        expect(deletedRows()).toEqual([EARLIER]);
    });

    describe("the list and the forget", () => {
        beforeEach(() => {
            conn.run("INSERT INTO deleted_analyses (id, created_at) VALUES ('b', 2), ('d', 3), ('a', 3), ('c', 1)");
        });

        test("the list gives at most the limit, the oldest delete first, and the id breaks a tie", () => {
            const due = [
                { id: "before-this-table", createdAt: 0 },
                { id: "c", createdAt: 1 },
                { id: "b", createdAt: 2 },
                { id: "a", createdAt: 3 },
                { id: "d", createdAt: 3 },
            ];
            expect(listDeletedAnalyses(10)._unsafeUnwrap()).toEqual(due);
            expect(listDeletedAnalyses(2)._unsafeUnwrap()).toEqual(due.slice(0, 2));
        });

        test("a forget is one statement that removes only the named rows with the same time, and gives their count", () => {
            const left = (): string[] =>
                listDeletedAnalyses(10)
                    ._unsafeUnwrap()
                    .map(({ id }) => id);
            const due = listDeletedAnalyses(3)._unsafeUnwrap();
            conn.run("INSERT INTO deleted_analyses (id, created_at) VALUES ('later', 1)");

            expect(statementsOf(() => expect(forgetDeletedAnalyses(due)._unsafeUnwrap()).toBe(3))).toHaveLength(1);

            expect(left()).toEqual(["later", "a", "d"]);
            expect(forgetDeletedAnalyses([...due, { id: "a", createdAt: 3 }, { id: "d", createdAt: 2 }])._unsafeUnwrap()).toBe(1);
            expect(forgetDeletedAnalyses([])._unsafeUnwrap()).toBe(0);
            expect(left()).toEqual(["later", "d"]);
        });
    });
});

describe("the home folder of a project", () => {
    test("a pruned anchor leaves its project with no home, and a prune deletes the analyses of the anchor and no source", () => {
        anchor("n1", "/data/trial");
        const outcome = insertAnalysis(analysis("a1", "n1"), { type: "folder", newProjectId: "prj" }, itemsOf("/data/x"))._unsafeUnwrap();
        insertAnalysis(analysis("a2", "n1"), { type: "folder", newProjectId: "unused" })._unsafeUnwrap();
        expect(outcome?.type).toBe("inserted");

        for (const id of ["a1", "a2"]) expect(deleteAnalysis(id, "any")._unsafeUnwrap()).toBe("deleted");
        expect(deleteAnchor("n1")._unsafeUnwrap()).toBe(1);

        expect(conn.query("SELECT id, anchor_id FROM projects").all()).toEqual([{ id: "prj", anchor_id: null }]);
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(1);
        expect(getProjectOfAnchor("n1")._unsafeUnwrap()).toBeNull();
    });

    test("a second project with one home is refused by the unique index", () => {
        anchor("n1", "/data/trial");
        insertAnalysis(analysis("a1", "n1"), { type: "folder", newProjectId: "prj" })._unsafeUnwrap();

        const error = tryMutation("probe", (c) =>
            c.run("INSERT INTO projects (id, created_at, updated_at, name, description, tags, anchor_id) VALUES ('p2', 1, 1, 'other', NULL, '', 'n1')"),
        )._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "constraint_violation", constraint: "unique" });
    });

    test("the folders of a project are given once each, and an analysis whose anchor row is gone gives no path", () => {
        anchor("na", "/a");
        anchor("nb", "/b");
        anchor("nc", "/c");
        const p1 = newProject("P1");
        seed("x1", "na", p1.id);
        seed("x2", "na", p1.id);
        seed("x3", "nb", p1.id);
        seed("x4", "nc", p1.id);
        conn.run("PRAGMA foreign_keys = OFF");
        conn.run("DELETE FROM anchors WHERE id = 'nc'");
        conn.run("PRAGMA foreign_keys = ON");

        expect(listAnchorPathsOfProject(p1.id)._unsafeUnwrap().sort()).toEqual(["/a", "/b"]);
    });
});

describe("the siblings of an analysis", () => {
    beforeEach(() => {
        anchor("anc", "/data/trial");
    });

    test("a marked sibling is left out, the newest activity first", () => {
        const p1 = newProject("P1");
        for (const id of ["a1", "a2", "a3", "a4"]) seed(id, "anc", p1.id);
        recordAnalysisActivity("a4", 9_000)._unsafeUnwrap();
        conn.run("INSERT INTO legacy_input_moves (analysis_id) VALUES ('a2')");

        const siblings = listProjectSiblings(p1.id, "a1", 10)._unsafeUnwrap();

        expect(siblings).toEqual([
            { id: "a4", name: asStr256("a4"), slug: "a4", lastActivityAt: 9_000, anchorPath: "/data/trial" },
            { id: "a3", name: asStr256("a3"), slug: "a3", lastActivityAt: 1_000, anchorPath: "/data/trial" },
        ]);
    });

    test("the limit keeps the newest activity, the id breaks a tie, and a sibling whose anchor row is gone is left out", () => {
        anchor("gone", "/data/gone");
        const p1 = newProject("P1");
        const p2 = newProject("P2");
        seed("own", "anc", p1.id, 9_000);
        seed("b", "anc", p1.id, 3_000);
        seed("c", "anc", p1.id, 3_000);
        seed("old", "anc", p1.id, 1_000);
        seed("orphan", "gone", p1.id, 8_000);
        seed("other", "anc", p2.id, 7_000);
        dropAnchorRow("gone");

        const ids = (limit: number): string[] =>
            listProjectSiblings(p1.id, "own", limit)
                ._unsafeUnwrap()
                .map((s) => s.id);

        expect(ids(10)).toEqual(["c", "b", "old"]);
        expect(ids(2)).toEqual(["c", "b"]);
        expect(ids(0)).toEqual([]);
        expect(
            listProjectSiblings(p1.id, null, 10)
                ._unsafeUnwrap()
                .map((s) => s.id),
        ).toEqual(["own", "c", "b", "old"]);
    });

    test("an asked id gives a sibling only when the list could give it, the newest activity first, and a repeated id once", () => {
        anchor("gone", "/data/gone");
        const p1 = newProject("P1");
        const p2 = newProject("P2");
        seed("own", "anc", p1.id, 1_000);
        seed("old", "anc", p1.id, 2_000);
        seed("new", "anc", p1.id, 5_000);
        seed("marked", "anc", p1.id, 6_000);
        seed("orphan", "gone", p1.id, 7_000);
        seed("other", "anc", p2.id, 8_000);
        conn.run("INSERT INTO legacy_input_moves (analysis_id) VALUES ('marked')");
        dropAnchorRow("gone");

        const asked = listAskedSiblings(p1.id, "own", ["old", "own", "other", "marked", "orphan", "unknown", "new", "old"])._unsafeUnwrap();

        expect(asked).toEqual([
            { id: "new", name: asStr256("new"), slug: "new", lastActivityAt: 5_000, anchorPath: "/data/trial" },
            { id: "old", name: asStr256("old"), slug: "old", lastActivityAt: 2_000, anchorPath: "/data/trial" },
        ]);
        expect(listAskedSiblings(p1.id, "own", [])._unsafeUnwrap()).toEqual([]);
        expect(
            listAskedSiblings(p1.id, null, ["old", "own", "other", "marked", "orphan", "unknown", "new"])
                ._unsafeUnwrap()
                .map((s) => s.id),
        ).toEqual(["new", "old", "own"]);
    });

    test.each(["a", null])("the list reads idx_analyses_project_activity with no USE TEMP B-TREE: own analysis %p", (own) => {
        const plan = planOf(
            statementOf(() => listProjectSiblings("p", own, 50)._unsafeUnwrap()),
            "p",
            own,
            50,
        );

        expect(plan[0]).toContain("USING INDEX idx_analyses_project_activity (project_id=?)");
        expect(plan.some((detail) => detail.includes("TEMP B-TREE"))).toBe(false);
    });

    test.each(["a", null])("the asked siblings probe the primary key of analyses for each id, and read no range of the project: own analysis %p", (own) => {
        const plan = planOf(
            statementOf(() => listAskedSiblings("p", own, ["x"])._unsafeUnwrap()),
            "p",
            own,
            '["x"]',
        );

        expect(plan[0]).toStartWith("SCAN j VIRTUAL TABLE");
        expect(plan[1]).toBe("SEARCH a USING INDEX sqlite_autoindex_analyses_1 (id=?)");
        expect(plan.some((detail) => detail.includes("idx_analyses_project_activity"))).toBe(false);
    });
});

describe("the reads of the legacy move", () => {
    beforeEach(() => {
        anchor("anc", "/data/trial");
    });

    test("the marks come in pages by the analysis id, and an empty page ends the read", () => {
        const p1 = newProject("P1");
        for (const id of ["a1", "a2", "a3"]) seed(id, "anc", p1.id);
        conn.run("INSERT INTO legacy_input_moves (analysis_id) VALUES ('a3'), ('a1'), ('a2')");

        const ids = (after: string): string[] =>
            listLegacyInputMoves(after, 2)
                ._unsafeUnwrap()
                .map((m) => m.analysisId);

        expect(ids("")).toEqual(["a1", "a2"]);
        expect(ids("a2")).toEqual(["a3"]);
        expect(ids("a3")).toEqual([]);
    });

    test("the marks of one project give the slug, the anchor, and its path, and leave out a mark whose anchor row is gone", () => {
        anchor("gone", "/data/gone");
        const p1 = newProject("P1");
        const p2 = newProject("P2");
        seed("a1", "anc", p1.id);
        seed("a2", "anc", p1.id);
        seed("a3", "anc", p2.id);
        seed("a4", "gone", p1.id);
        conn.run("INSERT INTO legacy_input_moves (analysis_id) VALUES ('a1'), ('a3'), ('a4')");
        conn.run("PRAGMA foreign_keys = OFF");
        conn.run("DELETE FROM anchors WHERE id = 'gone'");
        conn.run("PRAGMA foreign_keys = ON");

        expect(listLegacyInputMovesOfProject(p1.id)._unsafeUnwrap()).toEqual([{ analysisId: "a1", slug: "a1", anchorId: "anc", anchorPath: "/data/trial" }]);
        expect(
            listLegacyInputMoves("", 10)
                ._unsafeUnwrap()
                .map((m) => m.analysisId),
        ).toEqual(["a1", "a3"]);
    });

    test("the place of one analysis says whether it has a mark, and is null with no analysis row or no anchor row", () => {
        anchor("gone", "/data/gone");
        const p1 = newProject("P1");
        seed("a1", "anc", p1.id);
        seed("a2", "anc", p1.id);
        seed("a3", "gone", p1.id);
        conn.run("INSERT INTO legacy_input_moves (analysis_id) VALUES ('a1'), ('a3')");
        dropAnchorRow("gone");

        const place = { anchorId: "anc", anchorPath: "/data/trial" };
        expect(getAnalysisPlace("a1")._unsafeUnwrap()).toEqual({ ...place, analysisId: "a1", slug: "a1", isMarked: true });
        expect(getAnalysisPlace("a2")._unsafeUnwrap()).toEqual({ ...place, analysisId: "a2", slug: "a2", isMarked: false });
        expect(getAnalysisPlace("a3")._unsafeUnwrap()).toBeNull();
        expect(getAnalysisPlace("unknown")._unsafeUnwrap()).toBeNull();
    });

    test("the place of one analysis is one statement of key searches", () => {
        const statements = statementsOf(() => getAnalysisPlace("a1")._unsafeUnwrap());

        expect(statements).toHaveLength(1);
        expect(planOf(statements[0] ?? "", "a1")).toEqual([
            "SEARCH a USING INDEX sqlite_autoindex_analyses_1 (id=?)",
            "SEARCH n USING INDEX sqlite_autoindex_anchors_1 (id=?)",
            "SEARCH m USING PRIMARY KEY (analysis_id=?) LEFT-JOIN",
        ]);
    });

    test("a mark goes with its delete, and with the delete of its analysis", () => {
        const p1 = newProject("P1");
        seed("a1", "anc", p1.id);
        seed("a2", "anc", p1.id);
        conn.run("INSERT INTO legacy_input_moves (analysis_id) VALUES ('a1'), ('a2')");

        expect(deleteLegacyInputMove(moveOf("a1"))._unsafeUnwrap()).toBe(1);
        expect(deleteLegacyInputMove(moveOf("a1"))._unsafeUnwrap()).toBe(0);
        expect(deleteAnalysis("a2", "any")._unsafeUnwrap()).toBe("deleted");

        expect(count("SELECT COUNT(*) AS n FROM legacy_input_moves")).toBe(0);
    });

    test.each([
        ["the path of its anchor changed", () => conn.run("UPDATE anchors SET cached_path = '/data/moved' WHERE id = 'anc'")],
        ["its slug changed", () => conn.run("UPDATE analyses SET slug = 'renamed' WHERE id = 'a1'")],
        ["its anchor row is gone", () => dropAnchorRow("anc")],
    ])("a mark stays when %s after the read of the move", (_, change) => {
        const p1 = newProject("P1");
        seed("a1", "anc", p1.id);
        conn.run("INSERT INTO legacy_input_moves (analysis_id) VALUES ('a1')");
        change();

        expect(deleteLegacyInputMove(moveOf("a1"))._unsafeUnwrap()).toBe(0);

        expect(count("SELECT COUNT(*) AS n FROM legacy_input_moves")).toBe(1);
    });

    test("the delete of a mark is one statement of key searches", () => {
        const statements = statementsOf(() => deleteLegacyInputMove(moveOf("a1"))._unsafeUnwrap());

        expect(statements).toHaveLength(1);
        expect(planOf(statements[0] ?? "", "a1", "a1", "/data/trial")).toEqual([
            "SEARCH legacy_input_moves USING PRIMARY KEY (analysis_id=?)",
            "SCALAR SUBQUERY 1",
            "SEARCH a USING INDEX sqlite_autoindex_analyses_1 (id=?)",
            "SEARCH n USING INDEX sqlite_autoindex_anchors_1 (id=?)",
        ]);
    });

    /** The move of an analysis that `seed` put at the anchor `anc`, as a read gave it before a change. */
    function moveOf(id: string): LegacyInputMove {
        return { analysisId: id, slug: id, anchorId: "anc", anchorPath: "/data/trial" };
    }
});

describe("the count of a delete", () => {
    function flight(id: string, holderPid = 1): void {
        expect(claimStoreFlight({ id, ecosystem: "python", spelling: id, specifier: "", holderPid })._unsafeUnwrap()).toBe(true);
    }

    /** Gives an analysis a child of each foreign-key action: a legacy mark, a run mark, a recent file, and a subscription cascade, and a pending add takes NULL. */
    function children(analysisId: string): void {
        conn.run("INSERT INTO legacy_input_moves (analysis_id) VALUES (?)", [analysisId]);
        recordRunSeen(`run-${analysisId}`, analysisId, 1)._unsafeUnwrap();
        recordRecentFile({ path: `/data/${analysisId}`, isDir: false, analysisId, cap: 10 })._unsafeUnwrap();
        flight(`flight-${analysisId}`);
        subscribeStoreFlight({ flightId: `flight-${analysisId}`, analysisId })._unsafeUnwrap();
        enqueuePendingStoreAdd({ spelling: analysisId, specifier: "", ecosystem: "python", analysisId })._unsafeUnwrap();
    }

    test("an analysis and an anchor give the count of their own rows, not of the rows of a cascade or of a SET NULL", () => {
        anchor("n1", "/data/trial");
        insertAnalysis(analysis("a1", "n1"), { type: "folder", newProjectId: "prj" })._unsafeUnwrap();
        for (const id of ["a2", "a3"]) seed(id, "n1", "prj");
        for (const id of ["a1", "a2", "a3"]) children(id);

        for (const id of ["a1", "a2", "a3"]) expect(deleteAnalysis(id, "any")._unsafeUnwrap()).toBe("deleted");
        expect(deleteAnchor("n1")._unsafeUnwrap()).toBe(1);

        for (const table of ["legacy_input_moves", "run_seen_marks", "recent_files", "package_store_flight_subscriptions"]) {
            expect(count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
        }
        expect(count("SELECT COUNT(*) AS n FROM pending_store_adds WHERE analysis_id IS NULL")).toBe(3);
        expect(conn.query("SELECT id, anchor_id FROM projects").all()).toEqual([{ id: "prj", anchor_id: null }]);
    });

    test("a flight gives the count of its own row, not of the rows of its subscriptions", () => {
        anchor("anc", "/data/trial");
        insertAnalysis(analysis("a1", "anc"), { type: "folder", newProjectId: "prj" })._unsafeUnwrap();
        for (const id of ["f1", "f2"]) {
            flight(id, 7);
            subscribeStoreFlight({ flightId: id, analysisId: "a1" })._unsafeUnwrap();
            subscribeStoreFlight({ flightId: id, analysisId: null })._unsafeUnwrap();
        }

        expect(deleteStoreFlight("f1")._unsafeUnwrap()).toBe(1);
        expect(deleteDeadStoreFlight({ id: "f2", holderPid: 7 })._unsafeUnwrap()).toBe(1);

        expect(count("SELECT COUNT(*) AS n FROM package_store_flights")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM package_store_flight_subscriptions")).toBe(0);
    });
});

describe("the homes of the anchors", () => {
    test("the homes come in the order of the asked ids, each with its recorded path and its analyses", () => {
        anchor("n1", "/data/one");
        anchor("n2", "/data/two");
        const p1 = newProject("P1");
        const p2 = newProject("P2");
        seed("a1", "n1", p1.id);
        const trial = { ...analysis("a2", "n2"), name: asStr256("Trial 2"), slug: "trial-2" };
        insertAnalysis(trial, { type: "named", projectId: p2.id, becomesHome: false })._unsafeUnwrap();
        seed("a3", "n1", p2.id, 2_000);

        expect(listAnchorHomes(["n2", "n1"])._unsafeUnwrap()).toEqual([
            { anchorId: "n2", path: "/data/two", analyses: [{ ...trial, projectId: p2.id }] },
            {
                anchorId: "n1",
                path: "/data/one",
                analyses: [
                    { ...analysis("a1", "n1"), projectId: p1.id },
                    { ...analysis("a3", "n1", 2_000), projectId: p2.id },
                ],
            },
        ]);
    });

    test("an anchor with no analysis has an empty list, an id with no row is absent, and a repeated id comes once", () => {
        anchor("n1", "/data/one");

        expect(listAnchorHomes(["unknown", "n1", "n1"])._unsafeUnwrap()).toEqual([{ anchorId: "n1", path: "/data/one", analyses: [] }]);
    });

    test("the read is one statement for any count of ids, and an empty list runs none", () => {
        anchor("n1", "/data/one");
        anchor("n2", "/data/two");

        expect(statementsOf(() => listAnchorHomes(["n1", "n2"])._unsafeUnwrap())).toHaveLength(1);
        expect(statementsOf(() => expect(listAnchorHomes([])._unsafeUnwrap()).toEqual([]))).toEqual([]);
    });

    test("the read searches anchors and analyses by an index", () => {
        const plan = planOf(
            statementOf(() => listAnchorHomes(["x"])._unsafeUnwrap()),
            '["x"]',
        );

        expect(plan).toContain("SEARCH n USING INDEX sqlite_autoindex_anchors_1 (id=?)");
        expect(plan).toContain("SEARCH analyses USING INDEX idx_analyses_anchor (anchor_id=?) LEFT-JOIN");
    });
});

describe("the delete of the pruned anchors", () => {
    let project: Project;

    beforeEach(() => {
        anchor("n1", "/data/one");
        anchor("n2", "/data/two");
        project = newProject("P");
        seed("a1", "n1", project.id);
        seed("a2", "n1", project.id);
        seed("a3", "n2", project.id);
    });

    function ids(table: "anchors" | "analyses"): string[] {
        return conn
            .query<{ id: string }, []>(`SELECT id FROM ${table} ORDER BY id`)
            .all()
            .map((r) => r.id);
    }

    const BOTH = [
        { id: "n1", path: "/data/one" },
        { id: "n2", path: "/data/two" },
    ];

    const deleteAnalyses = (...analysisIds: string[]): void => {
        for (const id of analysisIds) expect(deleteAnalysis(id, "any")._unsafeUnwrap()).toBe("deleted");
    };

    test("the named anchors with no analysis go, and their ids come back", () => {
        anchor("empty", "/data/empty");
        anchor("other", "/data/other");
        deleteAnalyses("a1", "a2", "a3");

        const pruned = deletePrunedAnchors([...BOTH, { id: "empty", path: "/data/empty" }, { id: "unknown", path: "/x" }])._unsafeUnwrap();

        expect(pruned.sort()).toEqual(["empty", "n1", "n2"]);
        expect(ids("anchors")).toEqual(["other"]);
    });

    test("an anchor with a changed path stays", () => {
        deleteAnalyses("a1", "a2", "a3");
        conn.run("UPDATE anchors SET cached_path = '/data/moved' WHERE id = 'n1'");

        expect(deletePrunedAnchors(BOTH)._unsafeUnwrap()).toEqual(["n2"]);
        expect(ids("anchors")).toEqual(["n1"]);
    });

    test("an anchor with an analysis stays with that analysis", () => {
        deleteAnalyses("a1", "a3");

        expect(deletePrunedAnchors(BOTH)._unsafeUnwrap()).toEqual(["n2"]);
        expect(ids("anchors")).toEqual(["n1"]);
        expect(ids("analyses")).toEqual(["a2"]);
    });

    test("an empty list deletes nothing", () => {
        expect(deletePrunedAnchors([])._unsafeUnwrap()).toEqual([]);
        expect(ids("anchors")).toEqual(["n1", "n2"]);
    });

    test("the delete is one statement for any count of rows, and it searches anchors and analyses by an index", () => {
        const statements = statementsOf(() => deletePrunedAnchors(BOTH)._unsafeUnwrap());

        expect(statements).toHaveLength(1);
        const plan = statements.flatMap((sql) => planOf(sql, "[]"));
        expect(plan).toContain("SEARCH anchors USING INDEX sqlite_autoindex_anchors_1 (id=?)");
        expect(plan.filter((detail) => detail.startsWith("SCAN anchors") || detail.startsWith("SCAN analyses"))).toEqual([]);
    });
});
