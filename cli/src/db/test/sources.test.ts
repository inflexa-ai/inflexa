import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { Database } from "bun:sqlite";

import { freshDb } from "../../test_support/db.ts";
import { present } from "../../lib/present.ts";
import { tryMutation } from "../util.ts";
import {
    attachSources,
    clearProfilePending,
    createProject,
    deleteSourcesWithNoProject,
    detachSource,
    insertAnchor,
    markProfilePending,
    relocateAnchors,
    updateAnchorCachedPath,
    writeSourceRefused,
    writeSourceState,
} from "../primary_mutation.ts";
import {
    countSourcesUnder,
    getProjectSource,
    getSource,
    getSourceReport,
    getSourceState,
    getViewSource,
    listPendingProfiles,
    listSourceIds,
    listSourceRefsOfProject,
    listSourcesOfProject,
    listViewSources,
    readSourceCap,
    refusesSourceCap,
    type SourceRef,
} from "../primary_query.ts";
import { asStr256 } from "../../lib/types.ts";

let conn: Database;

beforeEach(() => {
    conn = freshDb();
});

function newProjectId(name: string): string {
    return createProject({ name: asStr256(name), description: null, tags: [] })._unsafeUnwrap().id;
}

function src(id: string, path: string, isDir = false): SourceRef {
    return { id, path, isDir };
}

/** Attaches the sources and expects the attach to pass. */
function attach(projectId: string, sources: readonly SourceRef[]): void {
    expect(attachSources(projectId, sources)._unsafeUnwrap().type).toBe("attached");
}

/** A source row and a link at a set time, for the tests of the order and of the merge. */
function linkAt(projectId: string, id: string, path: string, attachedAt: number): void {
    conn.query("INSERT OR IGNORE INTO sources (id, created_at, updated_at, path, is_dir) VALUES (?, 1, 1, ?, 0)").run(id, path);
    conn.query("INSERT INTO project_sources (attached_at, project_id, source_id) VALUES (?, ?, ?)").run(attachedAt, projectId, id);
}

function count(sql: string): number {
    return conn.query<{ n: number }, []>(sql).get()?.n ?? -1;
}

function insertError(sql: string): unknown {
    const result = tryMutation("probe", (c) => c.run(sql));
    return result.isErr() ? result.error : null;
}

function sourcesByPath(): { id: string; path: string }[] {
    return conn.query<{ id: string; path: string }, []>("SELECT id, path FROM sources ORDER BY path").all();
}

function linksOf(sourceId: string): { project_id: string; attached_at: number }[] {
    return conn
        .query<{ project_id: string; attached_at: number }, [string]>(
            "SELECT project_id, attached_at FROM project_sources WHERE source_id = ? ORDER BY project_id",
        )
        .all(sourceId);
}

function planOf(sql: string, ...params: (string | number)[]): string[] {
    return conn
        .query<{ detail: string }, (string | number)[]>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((row) => row.detail);
}

describe("the schema of the sources", () => {
    test("each path that is not canonical is refused with SQLITE_CONSTRAINT_CHECK", () => {
        for (const [i, path] of ["/data/trial/", "/a/", "//a", "/a//b", "/a/./b", "/a/.", "/a/../b", "/a/..", "a/b", "counts", ""].entries()) {
            const error = insertError(`INSERT INTO sources (id, created_at, updated_at, path, is_dir) VALUES ('s${i}', 1, 1, '${path}', 0)`);
            expect(error).toMatchObject({ type: "constraint_violation", constraint: "check" });
        }
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(0);
    });

    test("the root, a dot segment, a dotted name, and the temporary prefix of a relocate pass", () => {
        for (const [i, path] of ["/", "/a/.env", "/a/..b", "/a/.../b", "/.inflexa-relocate-019b/x"].entries()) {
            expect(insertError(`INSERT INTO sources (id, created_at, updated_at, path, is_dir) VALUES ('s${i}', 1, 1, '${path}', 0)`)).toBeNull();
        }
    });

    test("two sources at one path are refused, the id project is refused, and a kind outside 0 and 1 is refused", () => {
        conn.run("INSERT INTO sources (id, created_at, updated_at, path, is_dir) VALUES ('s1', 1, 1, '/data/counts', 0)");

        expect(insertError("INSERT INTO sources (id, created_at, updated_at, path, is_dir) VALUES ('s2', 1, 1, '/data/counts', 0)")).toMatchObject({
            constraint: "unique",
        });
        expect(insertError("INSERT INTO sources (id, created_at, updated_at, path, is_dir) VALUES ('project', 1, 1, '/data/p', 0)")).toMatchObject({
            constraint: "check",
        });
        expect(insertError("INSERT INTO sources (id, created_at, updated_at, path, is_dir) VALUES ('s3', 1, 1, '/data/k', 2)")).toMatchObject({
            constraint: "check",
        });
    });

    test("a refused state with a mark, an empty rule, and an unknown channel are refused, and each channel has one state", () => {
        conn.run("INSERT INTO sources (id, created_at, updated_at, path, is_dir) VALUES ('s1', 1, 1, '/data/counts', 0)");

        expect(
            insertError("INSERT INTO source_states (channel, profile_pending, refused_rule, source_id) VALUES ('production', 1, 'dot_segment', 's1')"),
        ).toMatchObject({
            constraint: "check",
        });
        expect(insertError("INSERT INTO source_states (channel, refused_rule, source_id) VALUES ('production', '', 's1')")).toMatchObject({
            constraint: "check",
        });
        expect(insertError("INSERT INTO source_states (channel, source_id) VALUES ('staging', 's1')")).toMatchObject({ constraint: "check" });
        expect(insertError("INSERT INTO source_states (channel, source_id) VALUES ('development', 's1')")).toBeNull();
        expect(insertError("INSERT INTO source_states (channel, source_id) VALUES ('production', 's1')")).toBeNull();
        expect(insertError("INSERT INTO source_states (channel, source_id) VALUES ('production', 's1')")).toMatchObject({ constraint: "unique" });
    });

    test("a report that is not JSON, a NULL report, and a report with no state of its channel are refused", () => {
        conn.run("INSERT INTO sources (id, created_at, updated_at, path, is_dir) VALUES ('s1', 1, 1, '/data/counts', 0)");
        conn.run("INSERT INTO source_states (channel, source_id) VALUES ('production', 's1')");

        expect(insertError("INSERT INTO source_reports (report, source_id, channel) VALUES ('{counts', 's1', 'production')")).toMatchObject({
            constraint: "check",
        });
        expect(insertError("INSERT INTO source_reports (report, source_id, channel) VALUES (NULL, 's1', 'production')")).toMatchObject({
            constraint: "not_null",
        });
        expect(insertError("INSERT INTO source_reports (report, source_id, channel) VALUES ('{}', 's1', 'development')")).toMatchObject({
            constraint: "foreign_key",
        });
    });

    test("the delete of a source deletes its states and its reports in each channel", () => {
        conn.run("INSERT INTO sources (id, created_at, updated_at, path, is_dir) VALUES ('s1', 1, 1, '/data/counts', 0)");
        for (const channel of ["production", "development"]) {
            conn.query("INSERT INTO source_states (channel, source_id) VALUES (?, 's1')").run(channel);
            conn.query("INSERT INTO source_reports (report, source_id, channel) VALUES ('{}', 's1', ?)").run(channel);
        }

        conn.run("DELETE FROM sources WHERE id = 's1'");

        expect(count("SELECT COUNT(*) AS n FROM source_states")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM source_reports")).toBe(0);
    });
});

describe("attachSources", () => {
    test("a failed attach to a gone project gives foreign_key and writes no source", () => {
        const error = attachSources("p9", [src("s1", "/data/new")])._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "constraint_violation", constraint: "foreign_key" });
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(0);
    });

    test("a repeated attach keeps the attach time and the id", () => {
        const p1 = newProjectId("P1");
        linkAt(p1, "s1", "/data/counts", 100);

        const outcome = attachSources(p1, [src("s-new-id", "/data/counts")])._unsafeUnwrap();

        expect(outcome).toEqual({ type: "attached", current: 1, requested: 0, sources: [src("s1", "/data/counts")] });
        expect(linksOf("s1")).toEqual([{ project_id: p1, attached_at: 100 }]);
        expect(sourcesByPath()).toEqual([{ id: "s1", path: "/data/counts" }]);
    });

    test("a new attach writes the kind of the path and keeps the id", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("s1", "/data/reads", false)]);

        attach(p1, [src("s-other", "/data/reads", true)]);

        expect(conn.query("SELECT id, is_dir FROM sources").all()).toEqual([{ id: "s1", is_dir: 1 }]);
    });

    test("two projects that name one location share one source", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");

        attach(p1, [src("s1", "/data/counts")]);
        attach(p2, [src("s2", "/data/counts")]);

        expect(sourcesByPath()).toEqual([{ id: "s1", path: "/data/counts" }]);
        expect(
            linksOf("s1")
                .map((l) => l.project_id)
                .sort(),
        ).toEqual([p1, p2].sort());
    });

    test("the 65th source is refused with the counts, and no source and no link of the request is new", () => {
        const p1 = newProjectId("P1");
        for (let i = 0; i < 60; i++) linkAt(p1, `s${i}`, `/data/f${i}`, i);
        const request = [src("held", "/data/f0"), ...Array.from({ length: 5 }, (_, i) => src(`n${i}`, `/data/new${i}`))];

        expect(attachSources(p1, request)._unsafeUnwrap()).toEqual({ type: "too_many_sources", current: 60, requested: 5 });

        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(60);
        expect(count("SELECT COUNT(*) AS n FROM project_sources")).toBe(60);
    });

    test("a source that the project holds does not count, also given two times", () => {
        const p1 = newProjectId("P1");
        for (let i = 0; i < 64; i++) linkAt(p1, `s${i}`, `/data/f${i}`, i);

        const outcome = attachSources(p1, [src("x", "/data/f3"), src("y", "/data/f3")])._unsafeUnwrap();

        expect(outcome).toMatchObject({ type: "attached", current: 64, requested: 0 });
        expect(count("SELECT COUNT(*) AS n FROM project_sources")).toBe(64);
    });

    test("a project of 70 links accepts an attach of a path that it holds, and refuses a new one", () => {
        const p1 = newProjectId("P1");
        for (let i = 0; i < 70; i++) linkAt(p1, `s${i}`, `/data/f${i}`, i);

        expect(attachSources(p1, [src("x", "/data/f9")])._unsafeUnwrap()).toMatchObject({ type: "attached", current: 70, requested: 0 });
        expect(attachSources(p1, [src("x", "/data/f9"), src("y", "/data/new")])._unsafeUnwrap()).toEqual({
            type: "too_many_sources",
            current: 70,
            requested: 1,
        });
        expect(count("SELECT COUNT(*) AS n FROM project_sources")).toBe(70);
    });

    test("a source of another project counts as new for this project", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        for (let i = 0; i < 64; i++) linkAt(p1, `s${i}`, `/data/f${i}`, i);
        linkAt(p2, "other", "/data/other", 1);

        expect(attachSources(p1, [src("x", "/data/other")])._unsafeUnwrap()).toEqual({ type: "too_many_sources", current: 64, requested: 1 });
    });

    test("an attach runs a fixed count of statements, whatever the count of paths", () => {
        const p1 = newProjectId("P1");
        const statements = (n: number): number => {
            const query = spyOn(conn, "query");
            try {
                attach(
                    p1,
                    Array.from({ length: n }, (_, i) => src(`n${n}-${i}`, `/data/n${n}/f${i}`)),
                );
                return query.mock.calls.length;
            } finally {
                query.mockRestore();
            }
        };

        const small = statements(2);
        expect(small).toBeGreaterThan(0);
        expect(statements(30)).toBe(small);
    });
});

describe("the cap read of a proposed attach", () => {
    test("a path that the project holds does not count, and a new path given two times counts once", () => {
        const p1 = newProjectId("P1");
        for (let i = 0; i < 3; i++) linkAt(p1, `s${i}`, `/data/f${i}`, i);

        expect(readSourceCap(p1, ["/data/f0", "/data/new", "/data/new"])._unsafeUnwrap()).toEqual({ current: 3, requested: 1 });
    });

    test("64 held sources and one new path give requested 1, which the cap refuses", () => {
        const p1 = newProjectId("P1");
        for (let i = 0; i < 64; i++) linkAt(p1, `s${i}`, `/data/f${i}`, i);

        const cap = readSourceCap(p1, ["/data/f0", "/data/new"])._unsafeUnwrap();

        expect(cap).toEqual({ current: 64, requested: 1 });
        expect(refusesSourceCap(cap)).toBe(true);
    });

    test("a migrated project of 70 links and a path that it holds give requested 0, which the cap accepts", () => {
        const p1 = newProjectId("P1");
        for (let i = 0; i < 70; i++) linkAt(p1, `s${i}`, `/data/f${i}`, i);

        const cap = readSourceCap(p1, ["/data/f9"])._unsafeUnwrap();

        expect(cap).toEqual({ current: 70, requested: 0 });
        expect(refusesSourceCap(cap)).toBe(false);
    });

    test("the read gives the counts of the refusal of the attach, and writes nothing", () => {
        const p1 = newProjectId("P1");
        for (let i = 0; i < 60; i++) linkAt(p1, `s${i}`, `/data/f${i}`, i);
        const request = [src("held", "/data/f0"), ...Array.from({ length: 5 }, (_, i) => src(`n${i}`, `/data/new${i}`))];

        const cap = readSourceCap(
            p1,
            request.map((source) => source.path),
        )._unsafeUnwrap();

        expect(attachSources(p1, request)._unsafeUnwrap()).toEqual({ type: "too_many_sources", ...cap });
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(60);
    });

    test("the read is one statement, whatever the count of paths", () => {
        const p1 = newProjectId("P1");
        const statements = (n: number): number => {
            const query = spyOn(conn, "query");
            try {
                readSourceCap(
                    p1,
                    Array.from({ length: n }, (_, i) => `/data/f${i}`),
                )._unsafeUnwrap();
                return query.mock.calls.length;
            } finally {
                query.mockRestore();
            }
        };

        expect(statements(2)).toBe(1);
        expect(statements(200)).toBe(1);
    });
});

describe("detachSource", () => {
    test("the last detach deletes the row and returns its id", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("s1", "/data/counts")]);

        expect(detachSource(p1, "s1")._unsafeUnwrap()).toEqual({ deletedSourceId: "s1" });
        expect(count("SELECT COUNT(*) AS n FROM sources")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM project_sources")).toBe(0);
    });

    test("a shared source stays, and the function returns no id", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        attach(p1, [src("s1", "/data/counts")]);
        attach(p2, [src("s1", "/data/counts")]);

        expect(detachSource(p1, "s1")._unsafeUnwrap()).toEqual({ deletedSourceId: null });
        expect(linksOf("s1").map((l) => l.project_id)).toEqual([p2]);
    });

    test("a link that the project does not hold gives null", () => {
        const p1 = newProjectId("P1");

        expect(detachSource(p1, "s1")._unsafeUnwrap()).toBeNull();
    });
});

describe("the state of a source in each channel", () => {
    let p1: string;

    beforeEach(() => {
        p1 = newProjectId("P1");
        attach(p1, [src("s1", "/data/counts")]);
    });

    test("a pending profile belongs to one channel", () => {
        expect(markProfilePending("s1", "production")._unsafeUnwrap()).toBe(1);

        expect(listPendingProfiles("development")._unsafeUnwrap()).toEqual([]);
        expect(listPendingProfiles("production")._unsafeUnwrap()).toEqual(["s1"]);
        expect(getSourceState("s1", "development")._unsafeUnwrap()).toBeNull();
    });

    test("the last write of a pass keeps a pending profile, and takes the staged bytes and the report", () => {
        markProfilePending("s1", "production")._unsafeUnwrap();

        expect(writeSourceState("s1", "production", { stagedBytes: 42, reportJson: '{"counts":{"files":3}}' })._unsafeUnwrap()).toBe(1);

        expect(getSourceState("s1", "production")._unsafeUnwrap()).toEqual({
            state: { stagedBytes: 42, profilePending: true, refusedRule: null },
            reportJson: '{"counts":{"files":3}}',
        });
    });

    test("a refused pass clears the mark, and keeps the staged bytes and the report", () => {
        markProfilePending("s1", "production")._unsafeUnwrap();
        writeSourceState("s1", "production", { stagedBytes: 42, reportJson: '{"counts":{}}' })._unsafeUnwrap();

        expect(writeSourceRefused("s1", "production", "dot_segment")._unsafeUnwrap()).toBe(1);

        expect(getSourceState("s1", "production")._unsafeUnwrap()).toEqual({
            state: { stagedBytes: 42, profilePending: false, refusedRule: "dot_segment" },
            reportJson: '{"counts":{}}',
        });
        expect(listPendingProfiles("production")._unsafeUnwrap()).toEqual([]);
    });

    test("a pass after a refusal clears the rule", () => {
        writeSourceRefused("s1", "production", "home_folder")._unsafeUnwrap();

        markProfilePending("s1", "production")._unsafeUnwrap();

        expect(getSourceState("s1", "production")._unsafeUnwrap()?.state).toEqual({ stagedBytes: 0, profilePending: true, refusedRule: null });
    });

    test("a clear of the mark ends the pending profile", () => {
        markProfilePending("s1", "production")._unsafeUnwrap();

        expect(clearProfilePending("s1", "production")._unsafeUnwrap()).toBe(1);
        expect(clearProfilePending("s1", "development")._unsafeUnwrap()).toBe(0);

        expect(listPendingProfiles("production")._unsafeUnwrap()).toEqual([]);
    });

    test("a state write for a deleted source gives 0 changes, and no row exists", () => {
        expect(markProfilePending("s9", "production")._unsafeUnwrap()).toBe(0);
        expect(writeSourceState("s9", "production", { stagedBytes: 1, reportJson: "{}" })._unsafeUnwrap()).toBe(0);
        expect(writeSourceRefused("s9", "production", "dot_segment")._unsafeUnwrap()).toBe(0);

        expect(count("SELECT COUNT(*) AS n FROM source_states")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM source_reports")).toBe(0);
    });

    test("the detail of one source reads the whole report, and null for a channel with no report", () => {
        const report = JSON.stringify({ counts: { skipped_link: 100 }, skipped_link: Array.from({ length: 100 }, (_, i) => `/data/counts/link-${i}`) });
        writeSourceState("s1", "production", { stagedBytes: 7, reportJson: report })._unsafeUnwrap();

        expect(getSourceReport("s1", "production")._unsafeUnwrap()).toBe(report);
        expect(getSourceReport("s1", "development")._unsafeUnwrap()).toBeNull();
    });

    test("the read of the pending marks searches idx_source_states_pending and scans no table", () => {
        const plan = planOf("SELECT source_id FROM source_states WHERE channel = ? AND profile_pending = 1", "production");

        expect(plan.some((detail) => detail.includes("idx_source_states_pending"))).toBe(true);
        expect(plan.some((detail) => detail.startsWith("SCAN"))).toBe(false);
    });
});

describe("the view of the mounted sources", () => {
    test("a source with no pass and a refused source are not in the view", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("s1", "/data/one"), src("s2", "/data/two"), src("s3", "/data/three")]);
        markProfilePending("s1", "production")._unsafeUnwrap();
        markProfilePending("s2", "development")._unsafeUnwrap();
        writeSourceRefused("s3", "production", "dot_segment")._unsafeUnwrap();

        expect(listViewSources(p1, "production")._unsafeUnwrap()).toEqual([src("s1", "/data/one")]);
        expect(getViewSource("s3", "production")._unsafeUnwrap()).toBeNull();
        expect(getViewSource("s1", "production")._unsafeUnwrap()).toEqual(src("s1", "/data/one"));
        expect(getViewSource("s1", "development")._unsafeUnwrap()).toBeNull();
    });

    test("the view gives each of 70 sources, the newest attach first", () => {
        const p1 = newProjectId("P1");
        for (let i = 0; i < 70; i++) {
            linkAt(p1, `s${String(i).padStart(2, "0")}`, `/data/f${i}`, 1_000 + i);
            markProfilePending(`s${String(i).padStart(2, "0")}`, "production")._unsafeUnwrap();
        }

        const view = listViewSources(p1, "production")._unsafeUnwrap();

        expect(view).toHaveLength(70);
        expect(view[0]?.id).toBe("s69");
        expect(view[69]?.id).toBe("s00");
    });
});

describe("the source refs of a project", () => {
    test("the refs give each source of the project, the newest attach first with the id to break a tie, whatever its state", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        linkAt(p1, "s1", "/data/one", 100);
        linkAt(p1, "s2", "/data/two", 101);
        linkAt(p1, "s3", "/data/three", 101);
        attach(p1, [src("dir", "/data/folder", true)]);
        linkAt(p2, "other", "/data/other", 200);
        markProfilePending("s1", "production")._unsafeUnwrap();
        writeSourceRefused("s2", "production", "dot_segment")._unsafeUnwrap();

        expect(listSourceRefsOfProject(p1, 10)._unsafeUnwrap()).toEqual([
            src("dir", "/data/folder", true),
            src("s3", "/data/three"),
            src("s2", "/data/two"),
            src("s1", "/data/one"),
        ]);
        expect(listSourceRefsOfProject("p9", 10)._unsafeUnwrap()).toEqual([]);
    });

    test("the refs stop at the limit, also inside a tie of the attach time", () => {
        const p1 = newProjectId("P1");
        linkAt(p1, "s0", "/data/f0", 1_000);
        linkAt(p1, "s1", "/data/f1", 1_001);
        linkAt(p1, "s2", "/data/f2", 1_002);
        linkAt(p1, "s3", "/data/f3", 1_002);
        linkAt(p1, "s4", "/data/f4", 1_003);

        expect(
            listSourceRefsOfProject(p1, 2)
                ._unsafeUnwrap()
                .map((source) => source.id),
        ).toEqual(["s4", "s3"]);
        expect(listSourceRefsOfProject(p1, 0)._unsafeUnwrap()).toEqual([]);
    });
});

describe("the page of the sources of a project", () => {
    test("a source page reads the state of one channel, and keeps a source with no state", () => {
        const p1 = newProjectId("P1");
        linkAt(p1, "s1", "/data/one", 1);
        linkAt(p1, "s2", "/data/two", 2);
        markProfilePending("s1", "production")._unsafeUnwrap();
        markProfilePending("s2", "development")._unsafeUnwrap();

        const page = listSourcesOfProject(p1, "production", { limit: 10, offset: 0 })._unsafeUnwrap();

        expect(page.total).toBe(2);
        expect(page.items.map((item) => [item.source.id, item.state])).toEqual([
            ["s2", null],
            ["s1", { stagedBytes: 0, profilePending: true, refusedRule: null }],
        ]);
    });

    test("a source page gives the newest attach first, with the id to break a tie, in pages that do not overlap", () => {
        const p1 = newProjectId("P1");
        linkAt(p1, "s1", "/data/one", 100);
        linkAt(p1, "s2", "/data/two", 101);
        linkAt(p1, "s3", "/data/three", 101);

        const first = listSourcesOfProject(p1, "production", { limit: 2, offset: 0 })._unsafeUnwrap();
        const second = listSourcesOfProject(p1, "production", { limit: 2, offset: 2 })._unsafeUnwrap();

        expect(first.items.map((item) => [item.source.id, item.attachedAt])).toEqual([
            ["s3", 101],
            ["s2", 101],
        ]);
        expect(second.items.map((item) => item.source.id)).toEqual(["s1"]);
        expect(second.total).toBe(3);
    });

    test("a source page gives the counts of the report only, with no path of it", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("s1", "/data/counts", true)]);
        const paths = Array.from({ length: 100 }, (_, i) => `/data/counts/link-${i}`);
        writeSourceState("s1", "production", {
            stagedBytes: 9,
            reportJson: JSON.stringify({ counts: { files: 3, skipped_link: 100 }, skipped_link: paths }),
        })._unsafeUnwrap();

        const item = present(listSourcesOfProject(p1, "production", { limit: 10, offset: 0 })._unsafeUnwrap().items[0]);

        expect(item.source).toMatchObject({ id: "s1", path: "/data/counts", isDir: true });
        expect(item.lastPassCountsJson).toBe('{"files":3,"skipped_link":100}');
        expect(JSON.stringify(item)).not.toContain("link-0");
    });

    test("a source page gives the unreachable key of the report, and null for a JSON null, for a report with no key, and with no report", () => {
        const p1 = newProjectId("P1");
        linkAt(p1, "absent", "/data/absent", 4);
        linkAt(p1, "reached", "/data/reached", 3);
        linkAt(p1, "old", "/data/old", 2);
        linkAt(p1, "first", "/data/first", 1);
        writeSourceState("absent", "production", {
            stagedBytes: 9,
            reportJson: JSON.stringify({ counts: { files: 3 }, unreachable: "absent" }),
        })._unsafeUnwrap();
        writeSourceState("reached", "production", { stagedBytes: 9, reportJson: JSON.stringify({ counts: { files: 3 }, unreachable: null }) })._unsafeUnwrap();
        writeSourceState("old", "production", { stagedBytes: 9, reportJson: JSON.stringify({ counts: { files: 3 } }) })._unsafeUnwrap();

        const items = listSourcesOfProject(p1, "production", { limit: 10, offset: 0 })._unsafeUnwrap().items;

        expect(items.map((item) => [item.source.id, item.lastPassUnreachable])).toEqual([
            ["absent", "absent"],
            ["reached", null],
            ["old", null],
            ["first", null],
        ]);
        expect(items.map((item) => item.lastPassCountsJson)).toEqual(['{"files":3}', '{"files":3}', '{"files":3}', null]);
    });

    test("the plan sorts only in the subquery of project_sources, and searches the states and the reports after it", () => {
        const plan = planOf(
            `SELECT s.id, s.created_at, s.updated_at, s.path, s.is_dir, pg.attached_at,
                    st.staged_bytes, st.profile_pending, st.refused_rule,
                    json_extract(r.report, '$.counts') AS counts, json_extract(r.report, '$.unreachable') AS unreachable
             FROM (SELECT source_id, attached_at FROM project_sources WHERE project_id = ?1
                   ORDER BY attached_at DESC, source_id DESC LIMIT ?3 OFFSET ?4) pg
             JOIN sources s ON s.id = pg.source_id
             LEFT JOIN source_states st ON st.source_id = pg.source_id AND st.channel = ?2
             LEFT JOIN source_reports r ON r.source_id = pg.source_id AND r.channel = ?2
             ORDER BY pg.attached_at DESC, pg.source_id DESC`,
            "p",
            "production",
            10,
            0,
        );

        // The co-routine `pg` holds the one sort, and the outer loop over `pg` searches the state and the report of each row of the page.
        expect(plan.filter((detail) => detail.includes("TEMP B-TREE"))).toEqual(["USE TEMP B-TREE FOR ORDER BY"]);
        const at = (prefix: string): number => plan.findIndex((detail) => detail.startsWith(prefix));
        expect(at("CO-ROUTINE pg")).toBe(0);
        expect(at("USE TEMP B-TREE FOR ORDER BY")).toBeLessThan(at("SCAN pg"));
        expect(at("SCAN pg")).toBeLessThan(at("SEARCH st USING PRIMARY KEY"));
        expect(at("SCAN pg")).toBeLessThan(at("SEARCH r USING INDEX sqlite_autoindex_source_reports_1"));
    });
});

describe("one source of a project", () => {
    test("a source of the project gives the attach time of its own link, its state, and the counts of its report", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        linkAt(p1, "s1", "/data/one", 100);
        linkAt(p2, "s1", "/data/one", 200);
        writeSourceState("s1", "production", {
            stagedBytes: 9,
            reportJson: JSON.stringify({ counts: { files: 3 }, skipped_link: ["/data/one/l"] }),
        })._unsafeUnwrap();

        expect(getProjectSource(p1, "s1", "production")._unsafeUnwrap()).toEqual({
            source: { id: "s1", createdAt: 1, updatedAt: 1, path: "/data/one", isDir: false },
            attachedAt: 100,
            state: { stagedBytes: 9, profilePending: false, refusedRule: null },
            lastPassCountsJson: '{"files":3}',
            lastPassUnreachable: null,
        });
        expect(getProjectSource(p2, "s1", "production")._unsafeUnwrap()?.attachedAt).toBe(200);
    });

    test("a source whose last pass did not reach it gives the unreachable key of its report, and a JSON null gives null", () => {
        const p1 = newProjectId("P1");
        linkAt(p1, "s1", "/data/one", 100);
        writeSourceState("s1", "production", {
            stagedBytes: 9,
            reportJson: JSON.stringify({ counts: { files: 3 }, unreachable: "kind_changed" }),
        })._unsafeUnwrap();
        writeSourceState("s1", "development", { stagedBytes: 9, reportJson: JSON.stringify({ counts: { files: 3 }, unreachable: null }) })._unsafeUnwrap();

        expect(getProjectSource(p1, "s1", "production")._unsafeUnwrap()).toMatchObject({
            lastPassCountsJson: '{"files":3}',
            lastPassUnreachable: "kind_changed",
        });
        expect(getProjectSource(p1, "s1", "development")._unsafeUnwrap()).toMatchObject({ lastPassCountsJson: '{"files":3}', lastPassUnreachable: null });
    });

    test("a source with no state in the channel gives a null state, null counts, and no unreachable key", () => {
        const p1 = newProjectId("P1");
        linkAt(p1, "s1", "/data/one", 100);
        markProfilePending("s1", "development")._unsafeUnwrap();

        expect(getProjectSource(p1, "s1", "production")._unsafeUnwrap()).toMatchObject({
            attachedAt: 100,
            state: null,
            lastPassCountsJson: null,
            lastPassUnreachable: null,
        });
    });

    test("a source of another project and an unknown id give null", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        linkAt(p1, "s1", "/data/one", 100);
        linkAt(p2, "other", "/data/other", 100);

        expect(getProjectSource(p1, "other", "production")._unsafeUnwrap()).toBeNull();
        expect(getProjectSource(p1, "s9", "production")._unsafeUnwrap()).toBeNull();
    });
});

describe("the source row of a pass", () => {
    test("a source gives its id, its path, and its kind, whatever its state, and a gone row gives null", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("dir", "/data/folder", true), src("file", "/data/one.csv")]);
        writeSourceRefused("file", "production", "dot_segment")._unsafeUnwrap();

        expect(getSource("dir")._unsafeUnwrap()).toEqual(src("dir", "/data/folder", true));
        expect(getSource("file")._unsafeUnwrap()).toEqual(src("file", "/data/one.csv"));
        expect(getSource("gone")._unsafeUnwrap()).toBeNull();
    });

    test("a detach of the last link makes the row of a queued pass gone", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("s1", "/data/counts")]);

        detachSource(p1, "s1")._unsafeUnwrap();

        expect(getSource("s1")._unsafeUnwrap()).toBeNull();
    });
});

describe("the start sweep", () => {
    function sourceAt(id: string, path: string): void {
        conn.query("INSERT INTO sources (id, created_at, updated_at, path, is_dir) VALUES (?, 1, 1, ?, 0)").run(id, path);
    }

    test("the sweep deletes each source with no project, with its states and reports, and returns the ids", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        attach(p1, [src("linked", "/data/linked")]);
        attach(p2, [src("shared", "/data/shared")]);
        attach(p1, [src("shared", "/data/shared")]);
        sourceAt("orphan-a", "/data/orphan-a");
        sourceAt("orphan-b", "/data/orphan-b");
        for (const channel of ["production", "development"] as const) {
            writeSourceState("orphan-a", channel, { stagedBytes: 1, reportJson: "{}" })._unsafeUnwrap();
            writeSourceState("linked", channel, { stagedBytes: 1, reportJson: "{}" })._unsafeUnwrap();
        }

        expect(deleteSourcesWithNoProject()._unsafeUnwrap().sort()).toEqual(["orphan-a", "orphan-b"]);

        expect(sourcesByPath().map((s) => s.id)).toEqual(["linked", "shared"]);
        expect(count("SELECT COUNT(*) AS n FROM source_states WHERE source_id = 'orphan-a'")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM source_reports WHERE source_id = 'orphan-a'")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM source_states WHERE source_id = 'linked'")).toBe(2);
        expect(count("SELECT COUNT(*) AS n FROM source_reports WHERE source_id = 'linked'")).toBe(2);
    });

    test("the sweep with no source without a project deletes nothing", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("linked", "/data/linked")]);

        expect(deleteSourcesWithNoProject()._unsafeUnwrap()).toEqual([]);
        expect(sourcesByPath()).toEqual([{ id: "linked", path: "/data/linked" }]);
    });

    test("an attach before the sweep keeps the row, and an attach after the sweep makes a new source", () => {
        const p1 = newProjectId("P1");
        sourceAt("kept", "/data/kept");
        sourceAt("swept", "/data/swept");
        attach(p1, [src("kept-new-id", "/data/kept")]);

        expect(deleteSourcesWithNoProject()._unsafeUnwrap()).toEqual(["swept"]);
        attach(p1, [src("swept-new-id", "/data/swept")]);

        expect(sourcesByPath()).toEqual([
            { id: "kept", path: "/data/kept" },
            { id: "swept-new-id", path: "/data/swept" },
        ]);
    });

    test("the sweep scans the sources once and searches idx_project_sources_source for each row", () => {
        const plan = planOf("DELETE FROM sources WHERE NOT EXISTS (SELECT 1 FROM project_sources ps WHERE ps.source_id = sources.id) RETURNING id");

        expect(plan.filter((detail) => detail.startsWith("SCAN"))).toEqual(["SCAN sources"]);
        expect(plan).toContain("SEARCH ps USING COVERING INDEX idx_project_sources_source (source_id=?)");
    });

    test("the ids that name a row", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("linked", "/data/linked")]);
        sourceAt("orphan", "/data/orphan");

        expect(listSourceIds(["linked", "orphan", "gone", "linked"])._unsafeUnwrap()).toEqual(new Set(["linked", "orphan"]));
        expect(listSourceIds([])._unsafeUnwrap()).toEqual(new Set());
    });
});

describe("the count of the sources under a prefix", () => {
    function sourceAt(id: string, path: string): void {
        conn.query("INSERT INTO sources (id, created_at, updated_at, path, is_dir) VALUES (?, 1, 1, ?, 0)").run(id, path);
    }

    test("a prefix counts its own path and each path under it, and no sibling that only starts with it", () => {
        for (const [i, path] of ["/a/b", "/a/b/x", "/a/b/x/y", "/a/bc", "/a/b-x", "/a/b.d", "/a"].entries()) sourceAt(`s${i}`, path);

        expect(countSourcesUnder("/a/b")._unsafeUnwrap()).toBe(3);
    });

    test("a prefix with no source gives 0", () => {
        sourceAt("s1", "/a/bc");

        expect(countSourcesUnder("/a/b")._unsafeUnwrap()).toBe(0);
        expect(countSourcesUnder("/z")._unsafeUnwrap()).toBe(0);
    });
});

describe("the relocate of the sources", () => {
    function anchor(id: string, cachedPath: string): void {
        insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    }

    test("a heal moves no source", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("s1", "/data/trial/counts")]);
        anchor("anc", "/data/trial");

        expect(updateAnchorCachedPath("anc", "/data/trial-v1")._unsafeUnwrap()).toBe(1);

        expect(sourcesByPath()).toEqual([{ id: "s1", path: "/data/trial/counts" }]);
    });

    test("a relocate onto an existing source merges: one source with both links, and the other row and its states go", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        attach(p1, [src("moved", "/a/b/x")]);
        attach(p2, [src("kept", "/a/c/x")]);
        markProfilePending("moved", "production")._unsafeUnwrap();
        writeSourceState("moved", "development", { stagedBytes: 1, reportJson: "{}" })._unsafeUnwrap();
        anchor("anc", "/a/b");

        const outcome = relocateAnchors([{ id: "anc", path: "/a/c" }], "/a/b", "/a/c")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 1, sources: 0, mergedSourceIds: ["moved"] });
        expect(sourcesByPath()).toEqual([{ id: "kept", path: "/a/c/x" }]);
        expect(
            linksOf("kept")
                .map((l) => l.project_id)
                .sort(),
        ).toEqual([p1, p2].sort());
        expect(count("SELECT COUNT(*) AS n FROM source_states")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM source_reports")).toBe(0);
        expect(conn.query("SELECT cached_path FROM anchors WHERE id = 'anc'").get()).toEqual({ cached_path: "/a/c" });
    });

    test("a relocate respects the path boundary", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("s1", "/a/b/x"), src("s2", "/a/bc/y"), src("s3", "/a/b")]);

        const outcome = relocateAnchors([], "/a/b", "/a/c")._unsafeUnwrap();

        expect(outcome).toEqual({ type: "relocated", anchors: 0, sources: 2, mergedSourceIds: [] });
        expect(sourcesByPath()).toEqual([
            { id: "s2", path: "/a/bc/y" },
            { id: "s3", path: "/a/c" },
            { id: "s1", path: "/a/c/x" },
        ]);
    });

    test("a relocate to the parent folder merges the source at the target and keeps the other", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        attach(p1, [src("bx", "/a/b/x"), src("bbx", "/a/b/b/x")]);
        attach(p2, [src("ax", "/a/x")]);

        relocateAnchors([], "/a/b", "/a")._unsafeUnwrap();

        expect(sourcesByPath()).toEqual([
            { id: "bbx", path: "/a/b/x" },
            { id: "ax", path: "/a/x" },
        ]);
        expect(
            linksOf("ax")
                .map((l) => l.project_id)
                .sort(),
        ).toEqual([p1, p2].sort());
        expect(linksOf("bbx").map((l) => l.project_id)).toEqual([p1]);
    });

    test("a relocate into a subfolder keeps each source, and no source merges", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        attach(p1, [src("ax", "/a/x")]);
        attach(p2, [src("abx", "/a/b/x")]);

        const outcome = relocateAnchors([], "/a", "/a/b")._unsafeUnwrap();

        expect(outcome).toMatchObject({ sources: 2, mergedSourceIds: [] });
        expect(sourcesByPath()).toEqual([
            { id: "abx", path: "/a/b/b/x" },
            { id: "ax", path: "/a/b/x" },
        ]);
    });

    test("a merge keeps the earlier attach, and a project of only the moved source keeps its time", () => {
        const p1 = newProjectId("P1");
        const p2 = newProjectId("P2");
        linkAt(p1, "old", "/m/old/x", 100);
        linkAt(p1, "new", "/m/new/x", 50);
        linkAt(p2, "old", "/m/old/x", 200);

        relocateAnchors([], "/m/old", "/m/new")._unsafeUnwrap();

        expect(linksOf("new")).toEqual(
            [
                { project_id: p1, attached_at: 50 },
                { project_id: p2, attached_at: 200 },
            ].sort((a, b) => a.project_id.localeCompare(b.project_id)),
        );
        expect(sourcesByPath()).toEqual([{ id: "new", path: "/m/new/x" }]);
    });

    test("a relocate refuses the root as the old or the new prefix, and writes nothing", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("root", "/"), src("x", "/data/x")]);
        anchor("anc", "/data");

        expect(relocateAnchors([{ id: "anc", path: "/" }], "/", "/data")._unsafeUnwrap()).toEqual({ type: "root_prefix" });
        expect(relocateAnchors([{ id: "anc", path: "/" }], "/data", "/")._unsafeUnwrap()).toEqual({ type: "root_prefix" });

        expect(sourcesByPath()).toEqual([
            { id: "root", path: "/" },
            { id: "x", path: "/data/x" },
        ]);
        expect(conn.query("SELECT cached_path FROM anchors").get()).toEqual({ cached_path: "/data" });
    });

    test("a relocate refuses a prefix that is not canonical, and writes nothing", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("d", "/data"), src("x", "/data/x")]);
        anchor("anc", "/data");

        expect(relocateAnchors([{ id: "anc", path: "/archive" }], "/data/", "/archive")._unsafeUnwrap()).toEqual({
            type: "non_canonical_prefix",
            prefix: "/data/",
        });
        expect(relocateAnchors([{ id: "anc", path: "/archive" }], "/data", "/archive/")._unsafeUnwrap()).toEqual({
            type: "non_canonical_prefix",
            prefix: "/archive/",
        });

        expect(sourcesByPath()).toEqual([
            { id: "d", path: "/data" },
            { id: "x", path: "/data/x" },
        ]);
        expect(conn.query("SELECT cached_path FROM anchors").get()).toEqual({ cached_path: "/data" });
    });

    test("no temporary prefix stays after a relocate", () => {
        const p1 = newProjectId("P1");
        attach(p1, [src("a", "/m/old/a"), src("b", "/m/old/b")]);
        attach(p1, [src("e", "/m/new/a")]);

        relocateAnchors([], "/m/old", "/m/new")._unsafeUnwrap();

        expect(count("SELECT COUNT(*) AS n FROM sources WHERE path LIKE '/.inflexa-relocate-%'")).toBe(0);
        expect(sourcesByPath()).toEqual([
            { id: "e", path: "/m/new/a" },
            { id: "b", path: "/m/new/b" },
        ]);
    });
});
