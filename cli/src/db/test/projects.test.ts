import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { Database } from "bun:sqlite";

import { freshDb } from "../../test_support/db.ts";
import { present } from "../../lib/present.ts";
import { tryMutation } from "../util.ts";
import {
    attachSources,
    claimStoreFlight,
    createProject,
    deleteAnalysesForAnchor,
    deleteAnalysis,
    deleteAnchor,
    deleteDeadStoreFlight,
    deleteLegacyInputMove,
    deleteProject,
    deleteStoreFlight,
    enqueuePendingStoreAdd,
    insertAnalysis,
    insertAnchor,
    recordAnalysisActivity,
    recordRecentFile,
    recordRunSeen,
    subscribeStoreFlight,
    updateAnalysisProject,
    updateProject,
} from "../primary_mutation.ts";
import {
    getProjectOfAnchor,
    listAnchorPathsOfProject,
    listAskedSiblings,
    listLegacyInputMoves,
    listLegacyInputMovesOfProject,
    listMarkedAnalysisIds,
    listProjectSiblings,
    listUnmarkedSiblingIds,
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
    const outcome = insertAnalysis(analysis(id, anchorId, createdAt), { type: "named", projectId })._unsafeUnwrap();
    expect(outcome?.type).toBe("inserted");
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

/** The SQL text that `call` prepares on the connection, thus a plan test reads the statement of the function and not a copy of it. */
function statementOf(call: () => unknown): string {
    const query = spyOn(conn, "query");
    try {
        call();
        return query.mock.calls[0]?.[0] ?? "";
    } finally {
        query.mockRestore();
    }
}

function planOf(sql: string, ...params: (string | number)[]): string[] {
    return conn
        .query<{ detail: string }, (string | number)[]>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((row) => row.detail);
}

function paths(n: number): { id: string; path: string; isDir: boolean }[] {
    return Array.from({ length: n }, (_, i) => ({ id: `src-${i}`, path: `/data/f${i}`, isDir: false }));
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

        const outcome = insertAnalysis(analysis("de", "anc"), { type: "named", projectId: cohort.id })._unsafeUnwrap();

        expect(outcome).toMatchObject({ type: "inserted", projectCreated: false, project: { id: cohort.id }, analysis: { projectId: cohort.id } });
    });

    test("the row equals the entity, with the caller's id, and its activity time is its creation time", () => {
        const project = newProject("P");

        insertAnalysis(analysis("a1", "anc", 5_000), { type: "named", projectId: project.id })._unsafeUnwrap();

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
        expect(insertAnalysis(analysis("a1", "anc"), { type: "named", projectId: "p9" })._unsafeUnwrap()).toBeNull();
        expect(count("SELECT COUNT(*) AS n FROM analyses")).toBe(0);
    });

    test("a missing anchor is a foreign_key violation, not a missing project, for a named and a folder project", () => {
        const project = newProject("P");

        const named = insertAnalysis(analysis("a1", "pruned"), { type: "named", projectId: project.id })._unsafeUnwrapErr();
        const folder = insertAnalysis(analysis("a2", "pruned"), { type: "folder", newProjectId: "prj-x" })._unsafeUnwrapErr();

        for (const error of [named, folder]) expect(error).toMatchObject({ type: "constraint_violation", constraint: "foreign_key" });
        expect(count("SELECT COUNT(*) AS n FROM projects")).toBe(1);
        expect(count("SELECT COUNT(*) AS n FROM analyses")).toBe(0);
    });

    test("the sources of a creation get a link from the time of the creation", () => {
        const outcome = insertAnalysis(analysis("qc", "anc", 7_000), { type: "folder", newProjectId: "prj" }, paths(2))._unsafeUnwrap();

        expect(outcome).toMatchObject({ type: "inserted" });
        const links = conn.query("SELECT attached_at, project_id, source_id FROM project_sources ORDER BY source_id").all();
        expect(links).toEqual([
            { attached_at: 7_000, project_id: "prj", source_id: "src-0" },
            { attached_at: 7_000, project_id: "prj", source_id: "src-1" },
        ]);
    });

    test("a creation above the limit writes no project, no analysis, and no source", () => {
        const outcome = insertAnalysis(analysis("qc", "anc"), { type: "folder", newProjectId: "prj" }, paths(65))._unsafeUnwrap();

        expect(outcome).toEqual({ type: "too_many_sources", current: 0, requested: 65 });
        expect(count("SELECT COUNT(*) AS n FROM projects")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM analyses")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(0);
    });

    test("a creation at the limit attaches each source", () => {
        const outcome = insertAnalysis(analysis("qc", "anc"), { type: "folder", newProjectId: "prj" }, paths(64))._unsafeUnwrap();

        expect(outcome?.type).toBe("inserted");
        expect(count("SELECT COUNT(*) AS n FROM project_sources")).toBe(64);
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

    test("a project with an analysis gives project_not_empty, and the project and its links stay", () => {
        const p1 = newProject("P1");
        seed("a1", "anc", p1.id);
        attachSources(p1.id, paths(2))._unsafeUnwrap();

        expect(deleteProject(p1.id)._unsafeUnwrapErr()).toEqual({ type: "project_not_empty", projectId: p1.id });

        expect(count("SELECT COUNT(*) AS n FROM projects")).toBe(1);
        expect(count("SELECT COUNT(*) AS n FROM project_sources")).toBe(2);
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(2);
    });

    test("an empty project goes with its links, and a source goes only with its last link", () => {
        const p1 = newProject("P1");
        const p2 = newProject("P2");
        attachSources(p1.id, [
            { id: "only", path: "/data/only", isDir: false },
            { id: "shared", path: "/data/shared", isDir: true },
        ])._unsafeUnwrap();
        attachSources(p2.id, [{ id: "shared-again", path: "/data/shared", isDir: true }])._unsafeUnwrap();
        conn.run("INSERT INTO source_states (channel, source_id) VALUES ('production', 'only')");
        conn.run("INSERT INTO source_reports (report, source_id, channel) VALUES ('{}', 'only', 'production')");

        expect(deleteProject(p1.id)._unsafeUnwrap()).toEqual({ deleted: 1, deletedSourceIds: ["only"] });

        expect(conn.query("SELECT id FROM sources").all()).toEqual([{ id: "shared" }]);
        expect(conn.query("SELECT project_id, source_id FROM project_sources").all()).toEqual([{ project_id: p2.id, source_id: "shared" }]);
        expect(count("SELECT COUNT(*) AS n FROM source_states")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM source_reports")).toBe(0);
    });

    test("an unknown project deletes nothing", () => {
        expect(deleteProject("nope")._unsafeUnwrap()).toEqual({ deleted: 0, deletedSourceIds: [] });
    });
});

describe("the home folder of a project", () => {
    test("a pruned anchor leaves its project with no home, and a prune deletes the analyses of the anchor and no source", () => {
        anchor("n1", "/data/trial");
        const outcome = insertAnalysis(analysis("a1", "n1"), { type: "folder", newProjectId: "prj" }, paths(1))._unsafeUnwrap();
        insertAnalysis(analysis("a2", "n1"), { type: "folder", newProjectId: "unused" })._unsafeUnwrap();
        expect(outcome?.type).toBe("inserted");

        expect(deleteAnalysesForAnchor("n1")._unsafeUnwrap()).toBe(2);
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
    });

    test("the marked ids of a project come in the order of the id, whatever the anchor row, at most the limit", () => {
        anchor("gone", "/data/gone");
        const p1 = newProject("P1");
        const p2 = newProject("P2");
        for (const id of ["m3", "m1", "plain"]) seed(id, "anc", p1.id);
        seed("m2", "gone", p1.id);
        seed("x1", "anc", p2.id);
        conn.run("INSERT INTO legacy_input_moves (analysis_id) VALUES ('m3'), ('m1'), ('m2'), ('x1')");
        dropAnchorRow("gone");

        expect(listMarkedAnalysisIds(p1.id, 10)._unsafeUnwrap()).toEqual(["m1", "m2", "m3"]);
        expect(listMarkedAnalysisIds(p1.id, 2)._unsafeUnwrap()).toEqual(["m1", "m2"]);
        expect(listMarkedAnalysisIds(p2.id, 10)._unsafeUnwrap()).toEqual(["x1"]);
    });

    test("the unmarked sibling ids are the ids of the list, in its order, at most the limit", () => {
        anchor("gone", "/data/gone");
        const p1 = newProject("P1");
        const p2 = newProject("P2");
        seed("own", "anc", p1.id, 9_000);
        seed("b", "anc", p1.id, 3_000);
        seed("c", "anc", p1.id, 3_000);
        seed("d", "anc", p1.id, 4_000);
        seed("marked", "anc", p1.id, 8_000);
        seed("orphan", "gone", p1.id, 7_000);
        seed("other", "anc", p2.id, 6_000);
        conn.run("INSERT INTO legacy_input_moves (analysis_id) VALUES ('marked')");
        dropAnchorRow("gone");

        expect(listUnmarkedSiblingIds(p1.id, "own", 10)._unsafeUnwrap()).toEqual(["d", "c", "b"]);
        expect(listUnmarkedSiblingIds(p1.id, "own", 2)._unsafeUnwrap()).toEqual(["d", "c"]);
        expect(
            listProjectSiblings(p1.id, "own", 10)
                ._unsafeUnwrap()
                .map((s) => s.id),
        ).toEqual(["d", "c", "b"]);
    });

    test("the list and the unmarked ids read idx_analyses_project_activity with no USE TEMP B-TREE", () => {
        for (const call of [() => listProjectSiblings("p", "a", 50)._unsafeUnwrap(), () => listUnmarkedSiblingIds("p", "a", 1001)._unsafeUnwrap()]) {
            const plan = planOf(statementOf(call), "p", "a", 50);

            expect(plan[0]).toContain("USING INDEX idx_analyses_project_activity (project_id=?)");
            expect(plan.some((detail) => detail.includes("TEMP B-TREE"))).toBe(false);
        }
    });

    test("the asked siblings probe the primary key of analyses for each id, and read no range of the project", () => {
        const plan = planOf(
            statementOf(() => listAskedSiblings("p", "a", ["x"])._unsafeUnwrap()),
            "p",
            "a",
            '["x"]',
        );

        expect(plan[0]).toStartWith("SCAN j VIRTUAL TABLE");
        expect(plan[1]).toBe("SEARCH a USING INDEX sqlite_autoindex_analyses_1 (id=?)");
        expect(plan.some((detail) => detail.includes("idx_analyses_project_activity"))).toBe(false);
    });

    test("the marked ids scan the marks and probe the primary key of analyses, with no sort", () => {
        const plan = planOf(
            statementOf(() => listMarkedAnalysisIds("p", 1001)._unsafeUnwrap()),
            "p",
            1001,
        );

        expect(plan).toEqual(["SCAN m", "SEARCH a USING INDEX sqlite_autoindex_analyses_1 (id=?)"]);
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

    test("a mark goes with its delete, and with the delete of its analysis", () => {
        const p1 = newProject("P1");
        seed("a1", "anc", p1.id);
        seed("a2", "anc", p1.id);
        conn.run("INSERT INTO legacy_input_moves (analysis_id) VALUES ('a1'), ('a2')");

        expect(deleteLegacyInputMove("a1")._unsafeUnwrap()).toBe(1);
        expect(deleteAnalysis("a2")._unsafeUnwrap()).toBe(1);

        expect(count("SELECT COUNT(*) AS n FROM legacy_input_moves")).toBe(0);
    });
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

        expect(deleteAnalysis("a1")._unsafeUnwrap()).toBe(1);
        expect(deleteAnalysesForAnchor("n1")._unsafeUnwrap()).toBe(2);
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
