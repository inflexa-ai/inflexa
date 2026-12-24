import { describe, expect, test } from "bun:test";
import type { CatchingUpView, EvidenceView, MemoryPort, MemoryReadViewInput } from "@inflexa-ai/harness/memory/port.js";
import { TIMELINE_KINDS, type TimelinePage } from "@inflexa-ai/harness/state/timeline.js";
import { Hono } from "hono";
import { errAsync, okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { jsonBody } from "../../../test_support/response_body.ts";
import { readRuntime } from "../../../test_support/fake_pool.ts";
import { idleBoot } from "../../../test_support/server.ts";
import type { ServerBoot } from "../../boot.ts";
import { evidenceRoutes, type EvidenceRouteOpts, type EvidenceRuntime } from "../evidence.ts";

const GOAL = {
    id: "g1",
    rootId: "g1",
    rootText: "Find the resistance genes",
    currentText: "Find the resistance genes",
    refined: false,
    state: "active",
    at: "2026-12-20T09:00:00.000Z",
} as const;
const EVIDENCE: EvidenceView = { view: "evidence", analysisId: "a1", goals: [GOAL], openQuestions: [], confirmedFindings: [], contestedPairs: [] };
const DIGEST: CatchingUpView = {
    view: "catching-up",
    analysisId: "a1",
    goalChain: GOAL,
    runCount: 2,
    confirmedCount: 1,
    openQuestionCount: 0,
    newEntriesSince: 1,
    latestConfirmed: null,
};
const RUN_STARTED = {
    kind: "runStarted",
    id: "runStarted:r1",
    at: "2026-12-20T09:00:00.000000Z",
    userId: "local",
    runId: "r1",
    planId: null,
    title: null,
} as const;
const PAGE: TimelinePage = { events: [RUN_STARTED], nextCursor: "bmV4dA" };
/** The handle of a runtime with this memory view and no row. A spread would call the getter of `pool`. */
function withMemory(readView: MemoryPort["readView"]): EvidenceRuntime {
    return Object.assign(readRuntime({ query: () => Promise.resolve({ rows: [], rowCount: 0 }) }), { memory: { readView } });
}
const pageBody = z.object({ events: z.array(z.looseObject({ id: z.string() })), nextCursor: z.string().nullable() });

function failingView(): never {
    throw new Error("the timeline reads no view");
}

type TimelineQuery = Parameters<EvidenceRouteOpts["readTimeline"]>[2];
type Failure = { readonly type: "query_failed"; readonly op: string; readonly cause: unknown };

/** The routes over fakes that record each read. A `failure` makes each read fail. */
function appOf(failure?: Failure): { app: Hono; views: MemoryReadViewInput[]; pages: { analysisId: string; query: TimelineQuery }[] } {
    const views: MemoryReadViewInput[] = [];
    const pages: { analysisId: string; query: TimelineQuery }[] = [];
    function readView(input: MemoryReadViewInput): ResultAsync<EvidenceView | CatchingUpView, Failure> {
        views.push(input);
        if (failure !== undefined) return errAsync(failure);
        return okAsync(input.view === "evidence" ? EVIDENCE : DIGEST);
    }
    // SAFETY: each overload of the port ties the view of the answer to the view of the input, and the fake does the same.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one function cannot state the overloads (see SAFETY)
    const runtime: EvidenceRuntime = withMemory(readView as MemoryPort["readView"]);
    const boot: ServerBoot<EvidenceRuntime> = { ...idleBoot<EvidenceRuntime>(), runtime: () => runtime };
    const routes = evidenceRoutes(boot, {
        readTimeline: (_pool, analysisId, query) => {
            pages.push({ analysisId, query });
            if (failure !== undefined) return errAsync(failure);
            return query.cursor === "bad" ? errAsync({ type: "invalid_cursor" }) : okAsync(PAGE);
        },
    });
    return { app: new Hono().route("/:analysisId", routes), views, pages };
}

describe("GET {A}/evidence", () => {
    test("gives the evidence view of the analysis under the local viewer", async () => {
        const { app, views } = appOf();
        const response = await app.request("/a1/evidence");
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual(EVIDENCE);
        expect(views).toEqual([{ view: "evidence", scope: { kind: "analysis", analysisId: "a1" }, viewer: { userId: "local", orgId: "local" } }]);
    });
});

describe("GET {A}/evidence/catching-up", () => {
    test("gives the digest, and passes the time of the request to the memory", async () => {
        const { app, views } = appOf();
        const response = await app.request("/a1/evidence/catching-up?since=2026-12-20T10:00:00%2B02:00");
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual(DIGEST);
        expect(views).toMatchObject([{ view: "catching-up", scope: { analysisId: "a1" }, since: "2026-12-20T10:00:00+02:00" }]);
    });

    test("400 for a `since` that is not a date-time with an offset, and no read", async () => {
        const { app, views } = appOf();
        for (const since of ["yesterday", "", "2026-12-20", "2026-12-20T10:00:00"]) {
            const response = await app.request(`/a1/evidence/catching-up?since=${since}`);
            expect(response.status).toBe(400);
            expect(await jsonBody(response)).toMatchObject({ error: "validation_error" });
        }
        expect(views).toEqual([]);
    });
});

describe("GET {A}/timeline", () => {
    test("gives the page of the harness, with each kind and 50 events by default", async () => {
        const { app, pages } = appOf();
        const response = await app.request("/a1/timeline");
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual(PAGE);
        expect(pages).toEqual([{ analysisId: "a1", query: { limit: 50, kinds: new Set(TIMELINE_KINDS) } }]);
    });

    test("passes the kinds, the limit, and the cursor, and bounds the limit at 100", async () => {
        const { app, pages } = appOf();
        await app.request("/a1/timeline?kinds=figureSaved,reportDrafted&limit=2&cursor=bmV4dA");
        for (const limit of ["100", "101", "0", "-5", "many"]) await app.request(`/a1/timeline?limit=${limit}`);
        expect(pages[0]?.query).toEqual({ limit: 2, kinds: new Set(["figureSaved", "reportDrafted"]), cursor: "bmV4dA" });
        expect(pages.slice(1).map(({ query }) => query.limit)).toEqual([100, 100, 50, 50, 50]);
    });

    test("Two pages: the cursor of the first body gives the last event, and the last page has no cursor", async () => {
        const events = ["r3", "r2", "r1"].map((runId) => ({ ...RUN_STARTED, id: `runStarted:${runId}`, runId }));
        const boot: ServerBoot<EvidenceRuntime> = { ...idleBoot<EvidenceRuntime>(), runtime: () => withMemory(failingView) };
        const routes = evidenceRoutes(boot, {
            readTimeline: (_pool, _analysisId, { limit, cursor }) => {
                const start = cursor === undefined ? 0 : Number(cursor);
                const end = start + limit;
                return okAsync({ events: events.slice(start, end), nextCursor: end < events.length ? String(end) : null });
            },
        });
        const app = new Hono().route("/:analysisId", routes);

        const first = await app.request("/a1/timeline?limit=2");
        expect(first.status).toBe(200);
        const page = pageBody.parse(await jsonBody(first));
        expect(page.events.map(({ id }) => id)).toEqual(["runStarted:r3", "runStarted:r2"]);

        const second = await app.request(`/a1/timeline?limit=2&cursor=${page.nextCursor ?? ""}`);
        expect(second.status).toBe(200);
        expect(await jsonBody(second)).toEqual({ events: [events[2]], nextCursor: null });
    });

    test("gives the approval of a plan, the pause of a run, and the file of a chat for a request with no kinds", async () => {
        const base = { at: "2026-12-20T09:00:00.000000Z", userId: "local" } as const;
        const run = { runId: "r1", planId: "pln-0000000a", title: "Liver DE" } as const;
        const events: TimelinePage["events"] = [
            { ...base, id: "fileWritten:notes/a.md", kind: "fileWritten", path: "notes/a.md", threadId: "t1" },
            { ...base, ...run, id: "runPaused:p1", kind: "runPaused", cause: "credential" },
            { ...base, ...run, id: "planApproved:r1", kind: "planApproved" },
        ];
        const boot: ServerBoot<EvidenceRuntime> = { ...idleBoot<EvidenceRuntime>(), runtime: () => withMemory(failingView) };
        const routes = evidenceRoutes(boot, {
            readTimeline: (_pool, _analysisId, { kinds }) => okAsync({ events: events.filter(({ kind }) => kinds.has(kind)), nextCursor: null }),
        });

        const response = await new Hono().route("/:analysisId", routes).request("/a1/timeline");

        expect(await jsonBody(response)).toEqual({ events, nextCursor: null });
    });

    test("400 for an unknown or empty kind, and no read", async () => {
        const { app, pages } = appOf();
        for (const kinds of ["runResumed", "", "runStarted,,figureSaved"]) {
            const response = await app.request(`/a1/timeline?kinds=${kinds}`);
            expect(response.status).toBe(400);
            expect(await jsonBody(response)).toMatchObject({ error: "validation_error" });
        }
        expect(pages).toEqual([]);
    });

    test("400 for a cursor that the harness refuses", async () => {
        const response = await appOf().app.request("/a1/timeline?cursor=bad");
        expect(response.status).toBe(400);
        expect(await jsonBody(response)).toMatchObject({ error: "validation_error" });
    });
});

describe("a read that cannot answer", () => {
    const paths = ["/a1/evidence", "/a1/evidence/catching-up", "/a1/timeline"];

    test("500 with no cause in the body for a failed query", async () => {
        const { app } = appOf({ type: "query_failed", op: "memory.load", cause: new Error("secret store detail") });
        for (const path of paths) {
            const response = await app.request(path);
            expect(response.status).toBe(500);
            const text = await response.text();
            expect(text).toContain("internal_error");
            expect(text).not.toContain("secret");
        }
    });

    test("503 `unavailable` before the runtime is ready", async () => {
        const app = new Hono().route("/:analysisId", evidenceRoutes(idleBoot<EvidenceRuntime>()));
        for (const path of paths) {
            const response = await app.request(path);
            expect(response.status).toBe(503);
            expect(await jsonBody(response)).toMatchObject({ error: "unavailable", details: { phase: "starting" } });
        }
    });
});
