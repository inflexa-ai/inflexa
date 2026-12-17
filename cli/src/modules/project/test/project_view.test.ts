import { beforeEach, describe, expect, test } from "bun:test";

import { createNoopLogger, EMPTY_PROJECT_VIEW, MAX_LISTED_SIBLINGS, MAX_READABLE_IDS, type ProjectView } from "@inflexa-ai/harness";
import { checkProjectView, type ViewSession } from "@inflexa-ai/harness/workspace/project-view.js";
import { z } from "zod";

import { db } from "../../../db/primary.ts";
import { addItems, createProject, deleteProject, insertAnchor, recordAnalysisActivity, removeItem, writeSourceState } from "../../../db/primary_mutation.ts";
import { asStr256 } from "../../../lib/types.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { captureLog } from "../../../test_support/log_capture.ts";
import { projectViewOf, type ProjectViewOpts } from "../project.ts";

// The view port of the CLI (project-view, "The CLI realizes ResolveProjectView from SQLite") over a real database.
// Each view also passes the check of the harness, thus the harness takes it whole.

const OPTS: ProjectViewOpts = { sourcesDir: "/data-root/sources" };

function session(analysisId: string, projectId: string): ViewSession {
    return { identity: { user: "local", org: "local" }, scope: { kind: "analysis", analysisId, projectId }, auth: {} };
}

function sourceSession(sourceId: string): ViewSession {
    return { identity: { user: "local", org: "local" }, scope: { kind: "source", sourceId }, auth: {} };
}

/** The view of `s`, which must also pass the check of the harness with no drop. */
function viewOf(s: ViewSession, asked?: readonly string[]): ProjectView {
    const ask = asked === undefined ? undefined : { analysisIds: asked };
    const view = projectViewOf(s, ask, OPTS)._unsafeUnwrap();
    expect(checkProjectView(view, s.scope, ask, createNoopLogger())._unsafeUnwrap()).toEqual(view);
    return view;
}

let nextId = 0;
/** An id that sorts after each earlier id of the test, thus a tie of a time keeps the order of the seed. */
function orderedId(prefix: string): string {
    nextId += 1;
    return `${prefix}-${String(nextId).padStart(6, "0")}`;
}

function project(name: string): string {
    return createProject({ name: asStr256(name), description: null, tags: [] })._unsafeUnwrap().id;
}

/** An analysis of `projectId` whose newest activity is at `activity`. */
function analysis(projectId: string, activity: number, name = orderedId("a")): string {
    const id = name;
    insertTestAnalysis({ id, createdAt: 1, updatedAt: 1, name: asStr256(id), slug: id, anchorId: "anchor-1", projectId });
    recordAnalysisActivity(id, activity)._unsafeUnwrap();
    return id;
}

/** The Local files source of `projectId` with the item `path`, with a pass unless `passed` is false. */
function source(projectId: string, path: string, passed = true): string {
    const outcome = addItems(projectId, [{ id: orderedId("i"), path, isDir: true }], orderedId("s"))._unsafeUnwrap();
    if (outcome.sourceId === null) throw new Error(`no add of ${path}`);
    if (passed) writeSourceState(outcome.sourceId, { stagedBytes: 1, reportJson: "{}", items: [] })._unsafeUnwrap();
    return outcome.sourceId;
}

function mark(analysisIds: readonly string[]): void {
    const insert = db()._unsafeUnwrap().query("INSERT INTO legacy_input_moves (analysis_id) VALUES (?)");
    for (const id of analysisIds) insert.run(id);
}

beforeEach(() => {
    freshDb();
    nextId = 0;
    insertAnchor({ id: "anchor-1", createdAt: 1, updatedAt: 1, cachedPath: "/data/trial", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
});

describe("the view of an analysis", () => {
    test("scenario: Many items are one mount: the view of an analysis gives the one Local files source with its root, and the siblings by activity", () => {
        const p1 = project("trial");
        const s1 = source(p1, "/data/trial/counts");
        expect(source(p1, "/data/trial/meta")).toBe(s1);
        const a1 = analysis(p1, 10);
        const a2 = analysis(p1, 20);
        const a3 = analysis(p1, 30);

        expect(viewOf(session(a1, p1))).toEqual({
            project: { sources: [{ sourceId: s1, name: "Local files", root: { hostPath: `/data-root/sources/${s1}` } }] },
            siblings: [
                { analysisId: a3, name: a3 },
                { analysisId: a2, name: a2 },
            ],
            readable: { kind: "all" },
        });
    });

    test("scenario: a sibling with an old input tree is not listed and not readable", () => {
        const p1 = project("trial");
        const a1 = analysis(p1, 10);
        const a2 = analysis(p1, 20);
        mark([a2]);

        expect(viewOf(session(a1, p1))).toEqual({ project: { sources: [] }, siblings: [], readable: { kind: "allExcept", analysisIds: [a2] } });
    });

    test("scenario: a session with a replaced project fails closed", () => {
        const p1 = project("trial");
        const p2 = project("cohort");
        const a1 = analysis(p2, 10);

        expect(projectViewOf(session(a1, p1), undefined, OPTS)._unsafeUnwrapErr()).toEqual({
            type: "project_replaced",
            analysisId: a1,
            sessionProjectId: p1,
            projectId: p2,
        });
    });

    test("scenario: a source before its first pass mounts nothing", () => {
        const p1 = project("trial");
        source(p1, "/data/trial/fresh", false);
        const a1 = analysis(p1, 10);

        expect(viewOf(session(a1, p1)).project).toEqual({ sources: [] });
    });

    test("an analysis that SQLite does not hold has the empty view", () => {
        expect(viewOf(session("gone", "p-gone"))).toEqual(EMPTY_PROJECT_VIEW);
    });

    test("the list holds the newest siblings up to the bound, and each asked sibling of the project past it", () => {
        const p1 = project("trial");
        const p2 = project("cohort");
        const own = analysis(p1, 0);
        const siblings = Array.from({ length: MAX_LISTED_SIBLINGS + 5 }, (_, index) => analysis(p1, 100 + index));
        const oldest = siblings[0] ?? "";
        const stranger = analysis(p2, 1);
        const marked = analysis(p1, 5);
        mark([marked]);

        const plain = viewOf(session(own, p1));
        expect(plain.siblings).toHaveLength(MAX_LISTED_SIBLINGS);
        expect(plain.siblings.map((sibling) => sibling.analysisId)).toEqual(siblings.toReversed().slice(0, MAX_LISTED_SIBLINGS));

        const asked = viewOf(session(own, p1), [oldest, stranger, marked, own]);
        expect(asked.siblings).toHaveLength(MAX_LISTED_SIBLINGS + 1);
        expect(asked.siblings.at(-1)).toEqual({ analysisId: oldest, name: oldest });
        expect(asked.siblings.map((sibling) => sibling.analysisId)).not.toContain(stranger);
        expect(asked.siblings.map((sibling) => sibling.analysisId)).not.toContain(marked);
    });

    test("past the bound of marks, the readable set names the newest unmarked analyses, and the server logs the narrowing", async () => {
        const p1 = project("trial");
        const own = analysis(p1, 0);
        const unmarked = [analysis(p1, 50), analysis(p1, 60)];
        const conn = db()._unsafeUnwrap();
        const insert = conn.query(
            "INSERT INTO analyses (id, created_at, updated_at, name, slug, last_activity_at, anchor_id, project_id) VALUES (?, 1, 1, ?, ?, 1, 'anchor-1', ?)",
        );
        const marked = Array.from({ length: MAX_READABLE_IDS + 1 }, () => {
            const id = orderedId("m");
            insert.run(id, id, id, p1);
            return id;
        });
        mark(marked);
        const log = captureLog();

        expect(viewOf(session(own, p1)).readable).toEqual({ kind: "only", analysisIds: unmarked.toReversed() });
        await log.stop();
        const lines = log.lines.map((text) => parsedJson(text, z.looseObject({ level: z.number(), msg: z.string() })));
        expect(lines.find((entry) => entry.msg.startsWith("the readable set"))).toMatchObject({
            level: 40,
            projectId: p1,
            readableIds: 2,
            bound: MAX_READABLE_IDS,
        });
    });
});

describe("the view of a source scope", () => {
    test("holds its source and no sibling while the source has a pass", () => {
        const p1 = project("trial");
        const s1 = source(p1, "/data/trial/counts");
        analysis(p1, 10);

        expect(viewOf(sourceSession(s1))).toEqual({
            project: { sources: [{ sourceId: s1, name: "Local files", root: { hostPath: `/data-root/sources/${s1}` } }] },
            siblings: [],
            readable: EMPTY_PROJECT_VIEW.readable,
        });
    });

    test("scenario: a source whose project went rejects, and so does a source with no pass", () => {
        const p1 = project("trial");
        const s1 = source(p1, "/data/trial/counts");
        deleteProject(p1)._unsafeUnwrap();
        const fresh = source(project("cohort"), "/data/trial/fresh", false);

        expect(projectViewOf(sourceSession(s1), undefined, OPTS)._unsafeUnwrapErr()).toEqual({ type: "source_not_viewable", sourceId: s1 });
        expect(projectViewOf(sourceSession(fresh), undefined, OPTS)._unsafeUnwrapErr()).toEqual({ type: "source_not_viewable", sourceId: fresh });
    });

    test("both scopes omit a source while it holds a tombstone", () => {
        const p1 = project("trial");
        const added = addItems(p1, [{ id: orderedId("i"), path: "/data/trial/counts", isDir: true }], orderedId("s"))._unsafeUnwrap();
        const s1 = added.sourceId;
        const itemId = added.items[0]?.id;
        if (s1 === null || itemId === undefined) throw new Error("expected source and item");
        writeSourceState(s1, { stagedBytes: 1, reportJson: "{}", items: [] })._unsafeUnwrap();
        const a1 = analysis(p1, 10);

        removeItem(p1, itemId, Date.now())._unsafeUnwrap();

        expect(viewOf(session(a1, p1)).project).toEqual({ sources: [] });
        expect(projectViewOf(sourceSession(s1), undefined, OPTS)._unsafeUnwrapErr()).toEqual({ type: "source_not_viewable", sourceId: s1 });
    });
});
