import { beforeEach, describe, expect, setSystemTime, test, afterEach } from "bun:test";
import { z } from "zod";

import { createProject, deleteAnalysis, EVIDENCE_PIN_LIMIT, insertAnchor, updateAnalysisProject } from "../../../db/primary_mutation.ts";
import { asStr256 } from "../../../lib/types.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { idleAppDeps } from "../../../test_support/server.ts";
import { buildApp } from "../../app.ts";

const pinShape = z.looseObject({ id: z.string() });
const TOKEN = "t".repeat(64);
// The boot of these deps gives no runtime, thus each answer proves that the routes need none.
const app = buildApp(idleAppDeps(TOKEN));

let p1: string;
let p2: string;

beforeEach(() => {
    freshDb();
    insertAnchor({ id: "n1", createdAt: 1, updatedAt: 1, cachedPath: "/a", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    p1 = createProject({ name: asStr256("P1"), description: null, tags: [] })._unsafeUnwrap().id;
    p2 = createProject({ name: asStr256("P2"), description: null, tags: [] })._unsafeUnwrap().id;
    for (const [id, projectId] of [
        ["a1", p1],
        ["a2", p1],
        ["b1", p2],
    ] as const) {
        insertTestAnalysis(buildAnalysis({ id, name: asStr256(id), slug: id, anchorId: "n1", projectId }));
    }
});

afterEach(() => {
    setSystemTime();
});

async function call(method: string, project: string, rest = "", body?: unknown): Promise<Response> {
    return app.request(`/api/v1/projects/${project}/evidence-pins${rest}`, {
        method,
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}

function pin(project: string, analysisId: string, evidenceId: string, kind = "finding"): Promise<Response> {
    return call("POST", project, "", { analysisId, kind, evidenceId });
}

async function pinsOf(project: string): Promise<{ id: string }[]> {
    const response = await call("GET", project);
    expect(response.status).toBe(200);
    return z.strictObject({ pins: z.array(pinShape) }).parse(await jsonBody(response)).pins;
}

async function pinned(project: string, analysisId: string, evidenceId: string, kind = "finding"): Promise<{ id: string }> {
    const response = await pin(project, analysisId, evidenceId, kind);
    expect(response.status).toBe(201);
    return pinShape.parse(await jsonBody(response));
}

describe("GET /projects/:projectId/evidence-pins", () => {
    test("the pins of two analyses, the newest first, with their five fields (scenario: Pins of two analyses)", async () => {
        setSystemTime(new Date("2026-12-25T10:00:00.000Z"));
        const finding = await pinned(p1, "a1", "mem-42");
        setSystemTime(new Date("2026-12-25T11:00:00.000Z"));
        const file = await pinned("P1", "a2", "runs/1/volcano.png", "file");

        const expected = [
            { id: file.id, analysisId: "a2", kind: "file", evidenceId: "runs/1/volcano.png", pinnedAt: "2026-12-25T11:00:00.000Z" },
            { id: finding.id, analysisId: "a1", kind: "finding", evidenceId: "mem-42", pinnedAt: "2026-12-25T10:00:00.000Z" },
        ];
        expect([file, finding]).toEqual(expected);
        expect(await pinsOf(p1)).toEqual(expected);
        expect(await pinsOf("P1")).toEqual(expected);
        expect(await pinsOf(p2)).toEqual([]);
    });

    test("the pins go with their analysis to another project, and away with its delete (scenarios: An analysis moves, An analysis is deleted)", async () => {
        const kept = await pinned(p1, "a1", "mem-42");
        updateAnalysisProject("a1", p2)._unsafeUnwrap();
        expect([await pinsOf(p1), await pinsOf(p2)]).toEqual([[], [kept]]);
        deleteAnalysis("a1", "any")._unsafeUnwrap();
        expect(await pinsOf(p2)).toEqual([]);
    });
});

describe("POST /projects/:projectId/evidence-pins", () => {
    test("a second pin gives 200 with the first one and its time (scenario: A second pin of the same file)", async () => {
        setSystemTime(new Date("2026-12-25T10:00:00.000Z"));
        const first = await pinned(p1, "a1", "runs/1/volcano.png", "file");
        setSystemTime(new Date("2026-12-25T11:00:00.000Z"));
        const again = await pin(p1, "a1", "runs/1/volcano.png", "file");
        expect([again.status, await jsonBody(again)]).toEqual([200, first]);
        expect(await pinsOf(p1)).toEqual([first]);
    });

    test.each([
        ["file", "../a.png"],
        ["file", "/a.png"],
        ["file", "runs//a.png"],
        ["file", "./a.png"],
        ["file", "runs/../a.png"],
        ["file", "runs/"],
        ["file", "runs/."],
        ["file", "."],
        ["file", ""],
        ["file", "é".repeat(513)],
        ["file", "runs\\..\\a.png"],
        ["file", "a\nb.png"],
        ["file", "a\u202egnp.exe"],
        ["file", "a\ud800.png"],
        ["finding", ""],
        ["finding", "a\nb"],
        ["finding", "x".repeat(129)],
        ["run", "r1"],
    ])("an id that its kind does not permit gives 400: %s %j (scenario: A path that is not canonical)", async (kind, evidenceId) => {
        const response = await pin(p1, "a1", evidenceId, kind);
        expect([response.status, (await errorBody(response)).error]).toEqual([400, "validation_error"]);
        expect(await pinsOf(p1)).toEqual([]);
    });

    test("the longest ids are permitted", async () => {
        await pinned(p1, "a1", "x".repeat(128));
        await pinned(p1, "a1", "é".repeat(512), "file");
    });

    test("an analysis of another project gives 404, also with a pin (scenario: An analysis of another project)", async () => {
        await pinned(p2, "b1", "mem-42");
        for (const analysisId of ["b1", "gone"]) {
            const response = await pin(p1, analysisId, "mem-42");
            expect([response.status, (await errorBody(response)).error]).toEqual([404, "not_found"]);
        }
    });

    test("a full project refuses a new pin, and still gives one that exists (scenario: A full project)", async () => {
        for (let i = 0; i < EVIDENCE_PIN_LIMIT; i++) await pinned(p1, "a1", `mem-${i}`);
        const response = await pin(p1, "a2", "one-more");
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toMatchObject({ error: "conflict", details: { reason: "pin_limit_reached" } });
        expect((await pin(p1, "a1", "mem-0")).status).toBe(200);
        expect(await pinsOf(p1)).toHaveLength(EVIDENCE_PIN_LIMIT);
    });
});

describe("DELETE /projects/:projectId/evidence-pins/:pinId", () => {
    test("removes the pin, and 204 again for a pin that is gone", async () => {
        const { id } = await pinned(p1, "a1", "mem-42");
        expect((await call("DELETE", p1, `/${id}`)).status).toBe(204);
        expect(await pinsOf(p1)).toEqual([]);
        expect((await call("DELETE", p1, `/${id}`)).status).toBe(204);
    });

    test("a pin of another project stays (scenario: A pin of another project)", async () => {
        const theirs = await pinned(p2, "b1", "mem-42");
        expect((await call("DELETE", p1, `/${theirs.id}`)).status).toBe(204);
        expect(await pinsOf(p2)).toEqual([theirs]);
    });
});

test("an unknown project gives 404 from each route", async () => {
    for (const response of [await call("GET", "gone"), await pin("gone", "a1", "mem-42"), await call("DELETE", "gone", "/x")]) {
        expect([response.status, (await errorBody(response)).error]).toEqual([404, "not_found"]);
    }
});
