import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { okAsync } from "neverthrow";
import type { AnalysisPurgeOutcome, DbError as PgError } from "@inflexa-ai/harness";

import type { BusyReason } from "../../../api/analyses.ts";
import type { ServerBootState } from "../../../api/server.ts";
import { insertAnchor, setDownloadDir } from "../../../db/primary_mutation.ts";
import { getAnchor, getProjectDownloads, listAnalysesByAnchor } from "../../../db/primary_query.ts";
import { asStr256 } from "../../../lib/types.ts";
import { readMarker, writeMarker } from "../../../modules/anchor/marker.ts";
import { attachTestSource, freshDb, insertTestAnalysis, itemsOf } from "../../../test_support/db.ts";
import { hungMarker, releaseHungMarker } from "../../../test_support/hung_marker.ts";
import { stringContaining } from "../../../test_support/matchers.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { idleBoot } from "../../../test_support/server.ts";
import type { ServerBoot } from "../../boot.ts";
import { anchorRoutes, type AnchorRouteOpts } from "../anchors.ts";

// The routes alone, with no app and no bearer check: `app.test.ts` covers those. The purge and the busy gate
// are fakes, because each needs Postgres. The routes only give the runtime handle to those two fakes, thus any
// small value stands in for the runtime.

type Handle = { readonly tag: string };
const runtime: Handle = { tag: "runtime" };
const readyBoot: ServerBoot<Handle> = {
    state: (): ServerBootState => ({
        version: "0.0.0-test",
        apiVersion: 1,
        startedAt: "2026-10-02T00:00:00.000Z",
        phase: "ready",
        connection: { provider: "a", mode: "cliproxy", model: "m" },
    }),
    runtime: () => runtime,
    start: () => Promise.resolve(),
};
const PURGED: AnalysisPurgeOutcome = { threads: 0, messages: 0, workflows: 0, vectorIndexDropped: false };

function opts(busy: (analysisId: string) => BusyReason[] = () => []): { opts: AnchorRouteOpts<Handle>; purged: string[] } {
    const purged: string[] = [];
    return {
        purged,
        opts: {
            busyReasons: (analysisId) => Promise.try(busy, analysisId),
            purgeFor: () => (analysisId) => {
                purged.push(analysisId);
                return okAsync<AnalysisPurgeOutcome, PgError>(PURGED);
            },
        },
    };
}

function post(routes: ReturnType<typeof anchorRoutes<Handle>>, path: string, body: unknown): Promise<Response> {
    return Promise.resolve(routes.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
}

const created: string[] = [];

function tmp(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-anchors-")));
    created.push(dir);
    return dir;
}

/** A dead anchor: it wrote a marker, and its folder is gone. */
function seedDead(id: string, analyses: string[] = []): void {
    insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath: `/gone/${id}`, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    for (const analysisId of analyses) {
        insertTestAnalysis({
            id: analysisId,
            createdAt: 1,
            updatedAt: 1,
            name: asStr256(analysisId),
            slug: analysisId,
            anchorId: id,
            projectId: "p1",
        });
    }
}

beforeEach(() => {
    freshDb();
});

afterEach(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
    created.length = 0;
});

describe("POST /api/v1/anchors/repair", () => {
    test("points the anchor of the marker at the folder, then reports nothing to repair", async () => {
        const dir = tmp();
        (await writeMarker(dir, "A1"))._unsafeUnwrap();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: "/stale", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const routes = anchorRoutes(idleBoot<Handle>(), opts().opts);

        expect(await jsonBody(post(routes, "/repair", { path: dir }))).toEqual({ outcome: "repaired", anchorId: "A1", before: "/stale", after: dir });
        expect(await jsonBody(post(routes, "/repair", { path: dir }))).toHaveProperty("outcome", "unchanged");
    });

    test("404 with no marker, and 400 for a relative path", async () => {
        const dir = tmp();
        const routes = anchorRoutes(idleBoot<Handle>(), opts().opts);
        const none = await post(routes, "/repair", { path: dir });
        expect(none.status).toBe(404);
        expect(await errorBody(none)).toHaveProperty("message", `No marker at ${dir}. Nothing to repair.`);
        expect((await post(routes, "/repair", { path: "here" })).status).toBe(400);
    });
});

describe("a duplicated project folder", () => {
    /** `cp -r original copy`: the copy carries the marker of the original, and the row points at the original. */
    async function duplicate(): Promise<{ original: string; copy: string }> {
        const original = tmp();
        const copy = tmp();
        (await writeMarker(original, "A1"))._unsafeUnwrap();
        (await writeMarker(copy, "A1"))._unsafeUnwrap();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: original, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        return { original, copy };
    }

    test("a repair of the copy is refused with 409, and the anchor stays at the original", async () => {
        const { original, copy } = await duplicate();
        const routes = anchorRoutes(idleBoot<Handle>(), opts().opts);
        const refused = await post(routes, "/repair", { path: copy });
        expect(refused.status).toBe(409);
        const body = await errorBody(refused);
        expect(body.error).toBe("conflict");
        expect(body.message).toContain(`${copy} is a copy of ${original}`);
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(original);
    });

    test("a new identity gives the copy its own anchor, and a second call is refused with 409", async () => {
        const { original, copy } = await duplicate();
        const routes = anchorRoutes(idleBoot<Handle>(), opts().opts);
        const outcome = await jsonBody(post(routes, "/new-identity", { path: copy }));
        expect(outcome).toMatchObject({ previousAnchorId: "A1", path: copy, original });
        const anchorId = (await readMarker(copy))._unsafeUnwrap()?.anchorId;
        expect(outcome).toHaveProperty("anchorId", anchorId);
        expect(getAnchor(anchorId ?? "")._unsafeUnwrap()?.cachedPath).toBe(copy);
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(original);

        const again = await post(routes, "/new-identity", { path: copy });
        expect(again.status).toBe(409);
        expect(await errorBody(again)).toHaveProperty("message", `${copy} is not a copy of a tracked folder. Nothing was changed.`);
    });
});

describe("a folder whose original does not answer", () => {
    test("a repair and a new identity are refused with 409, and nothing changes", async () => {
        const original = tmp();
        const pipe = hungMarker(original);
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: original, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const copy = tmp();
        (await writeMarker(copy, "A1"))._unsafeUnwrap();
        const routes = anchorRoutes(idleBoot<Handle>(), opts().opts);
        try {
            for (const path of ["/repair", "/new-identity"]) {
                const refused = await post(routes, path, { path: copy });
                expect(refused.status).toBe(409);
                expect((await errorBody(refused)).message).toContain(`${original} does not answer`);
            }
            expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(original);
            expect((await readMarker(copy))._unsafeUnwrap()?.anchorId).toBe("A1");
        } finally {
            releaseHungMarker(pipe);
        }
    }, 10_000);
});

describe("POST /api/v1/anchors/relocate", () => {
    test("one folder: a dry run reports the missing marker and changes nothing, then the change applies", async () => {
        const target = tmp();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: "/old/place", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const routes = anchorRoutes(idleBoot<Handle>(), opts().opts);

        const preview = await jsonBody(post(routes, "/relocate", { fromPath: "/old/place", toPath: target, dryRun: true }));
        expect(preview).toEqual({ dryRun: true, relocated: [{ anchorId: "A1", before: "/old/place", after: target }], items: 0, markerMissing: true });
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe("/old/place");

        await post(routes, "/relocate", { fromPath: "/old/place", toPath: target });
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(target);
    });

    test("one folder: 404 when no anchor is tracked there", async () => {
        const response = await post(anchorRoutes(idleBoot<Handle>(), opts().opts), "/relocate", { fromPath: "/nowhere", toPath: tmp() });
        expect(response.status).toBe(404);
    });

    test("a prefix: each anchor under the tree, and each item under it (scenario: Batch rewrite a moved prefix)", async () => {
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: "/old/tree/a", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertAnchor({ id: "A2", createdAt: 1, updatedAt: 1, cachedPath: "/elsewhere", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "X", createdAt: 1, updatedAt: 1, name: asStr256("x"), slug: "x", anchorId: "A2", projectId: "p1" });
        const sourceId = attachTestSource("X", "/old/tree/raw.csv", false);
        const routes = anchorRoutes(idleBoot<Handle>(), opts().opts);

        const preview = await jsonBody(post(routes, "/relocate", { from: "/old/tree", to: "/new/tree", dryRun: true }));
        expect(preview).toMatchObject({ relocated: [{ anchorId: "A1", before: "/old/tree/a", after: "/new/tree/a" }], items: 1 });
        expect(itemsOf("p1")).toMatchObject([{ id: sourceId, path: "/old/tree/raw.csv", isDir: false }]);

        const applied = await jsonBody(post(routes, "/relocate", { from: "/old/tree", to: "/new/tree" }));
        expect(applied).toHaveProperty("items", 1);
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe("/new/tree/a");
        expect(itemsOf("p1")).toMatchObject([{ id: sourceId, path: "/new/tree/raw.csv", isDir: false }]);
    });

    test("a prefix with no anchor under it moves the items under it (scenario: A relocate after a passive heal moves the items)", async () => {
        insertAnchor({ id: "A2", createdAt: 1, updatedAt: 1, cachedPath: "/archive/trial", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "X", createdAt: 1, updatedAt: 1, name: asStr256("x"), slug: "x", anchorId: "A2", projectId: "p1" });
        attachTestSource("X", "/data/trial/counts", true);

        const applied = await jsonBody(post(anchorRoutes(idleBoot<Handle>(), opts().opts), "/relocate", { from: "/data/trial", to: "/archive/trial" }));

        expect(applied).toMatchObject({ relocated: [], items: 1 });
        expect(getAnchor("A2")._unsafeUnwrap()?.cachedPath).toBe("/archive/trial");
        expect(itemsOf("p1").map((item) => item.path)).toEqual(["/archive/trial/counts"]);
    });

    test("each form refuses the root folder before the dry run, and changes nothing (scenario: The root folder is refused as a prefix)", async () => {
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: "/data", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "X", createdAt: 1, updatedAt: 1, name: asStr256("x"), slug: "x", anchorId: "A1", projectId: "p1" });
        attachTestSource("X", "/data/counts", true);
        const routes = anchorRoutes(idleBoot<Handle>(), opts().opts);

        for (const body of [
            { from: "/data", to: "/", dryRun: true },
            { from: "/", to: "/data" },
            { fromPath: "/data", toPath: "/" },
        ]) {
            const response = await post(routes, "/relocate", body);
            expect(response.status).toBe(400);
            expect(await errorBody(response)).toMatchObject({
                error: "validation_error",
                message: 'relocate cannot move "/" or move a folder to "/"; name the folder that moved',
            });
        }
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe("/data");
        expect(itemsOf("p1").map((item) => item.path)).toEqual(["/data/counts"]);
    });

    test("a prefix that is not canonical is refused with 400, and names the prefix", async () => {
        const response = await post(anchorRoutes(idleBoot<Handle>(), opts().opts), "/relocate", { from: "/data/", to: "/archive" });
        expect(response.status).toBe(400);
        expect(await errorBody(response)).toMatchObject({ error: "validation_error", message: stringContaining("/data/") });
    });

    test("a prefix with no anchor and no source relocates nothing (scenario: Empty prefix set is a no-op)", async () => {
        const preview = await jsonBody(post(anchorRoutes(idleBoot<Handle>(), opts().opts), "/relocate", { from: "/nothing", to: "/else", dryRun: true }));
        expect(preview).toMatchObject({ relocated: [], items: 0 });
    });

    test("B4-DB3: refuses a live relocate with 409 busy when an affected project has live work, leaving anchors and items untouched", async () => {
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: "/old/tree", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "X", createdAt: 1, updatedAt: 1, name: asStr256("x"), slug: "x", anchorId: "A1", projectId: "p1" });
        attachTestSource("X", "/old/tree/raw.csv", false);
        const t = opts((id) => (id === "X" ? ["run"] : []));
        const routes = anchorRoutes(readyBoot, t.opts);

        const refused = await post(routes, "/relocate", { from: "/old/tree", to: "/new/tree" });

        expect(refused.status).toBe(409);
        expect(await errorBody(refused)).toMatchObject({ error: "busy", details: { reasons: ["run"] } });
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe("/old/tree");
        expect(itemsOf("p1").map((item) => item.path)).toEqual(["/old/tree/raw.csv"]);

        // Dry run still succeeds without taking the busy refusal.
        const preview = await post(routes, "/relocate", { from: "/old/tree", to: "/new/tree", dryRun: true });
        expect(preview.status).toBe(200);
    });
});

describe("POST /api/v1/anchors/relocate with a download folder", () => {
    test("refuses with 409 busy when a project has only its download folder under the prefix", async () => {
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: "/elsewhere", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "X", createdAt: 1, updatedAt: 1, name: asStr256("x"), slug: "x", anchorId: "A1", projectId: "p1" });
        setDownloadDir("p1", "/old/tree/downloads")._unsafeUnwrap();
        const routes = anchorRoutes(readyBoot, opts(() => ["run"]).opts);

        const refused = await post(routes, "/relocate", { from: "/old/tree", to: "/new/tree" });

        expect(refused.status).toBe(409);
        expect(await errorBody(refused)).toMatchObject({ error: "busy", details: { reasons: ["run"] } });
        expect(getProjectDownloads("p1")._unsafeUnwrap()?.downloadDir).toBe("/old/tree/downloads");
    });
});

describe("POST /api/v1/anchors/prune", () => {
    test("a dry run lists the dead anchors with their analysis counts and changes nothing", async () => {
        seedDead("D1", ["a1", "a2"]);
        const t = opts();
        const response = await jsonBody(post(anchorRoutes(readyBoot, t.opts), "/prune", { dryRun: true }));
        expect(response).toEqual({ dryRun: true, dead: [{ anchorId: "D1", path: "/gone/D1", analysisCount: 2 }], pruned: [], skipped: [], purged: 0 });
        expect(t.purged).toEqual([]);
        expect(getAnchor("D1")._unsafeUnwrap()).not.toBeNull();
    });

    test("an anchor folder that moved under the folder of the client is not dead", async () => {
        const moved = tmp();
        (await writeMarker(moved, "M1"))._unsafeUnwrap();
        insertAnchor({ id: "M1", createdAt: 1, updatedAt: 1, cachedPath: "/gone/M1", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();

        const response = await jsonBody(post(anchorRoutes(readyBoot, opts().opts), "/prune", { dryRun: true, cwd: moved }));
        expect(response).toHaveProperty("dead", []);
    });

    test("prunes only the named anchors, and keeps an anchor whose analysis is busy", async () => {
        seedDead("D1", ["a1"]);
        seedDead("D2", ["b1"]);
        seedDead("D3", ["c1"]);
        const t = opts((analysisId) => (analysisId === "b1" ? ["chat_turn"] : []));
        const response = await jsonBody(post(anchorRoutes(readyBoot, t.opts), "/prune", { anchorIds: ["D1", "D2"] }));

        expect(response).toHaveProperty("pruned", ["D1"]);
        expect(response).toHaveProperty("skipped", [{ anchorId: "D2", analysisId: "b1", reasons: ["chat_turn"] }]);
        expect(response).toHaveProperty("purged", 1);
        expect(t.purged).toEqual(["a1"]);
        expect(getAnchor("D1")._unsafeUnwrap()).toBeNull();
        expect(
            listAnalysesByAnchor("D2")
                ._unsafeUnwrap()
                .map((a) => a.id),
        ).toEqual(["b1"]);
        expect(getAnchor("D3")._unsafeUnwrap()).not.toBeNull();
    });

    test("work that starts after the check stops the prune before the purge of its analysis, with each row present", async () => {
        seedDead("D1", ["a1", "a2"]);
        // The purge of the first analysis starts a chat turn on the other one: the check of each analysis
        // passed before the first purge, thus only a check again before each purge can see the turn.
        const busyNow = new Set<string>();
        const purged: string[] = [];
        const raceOpts: AnchorRouteOpts<Handle> = {
            busyReasons: (analysisId) => Promise.resolve(busyNow.has(analysisId) ? ["chat_turn"] : []),
            purgeFor: () => (analysisId) => {
                purged.push(analysisId);
                for (const other of ["a1", "a2"]) if (other !== analysisId) busyNow.add(other);
                return okAsync<AnalysisPurgeOutcome, PgError>(PURGED);
            },
        };

        const response = await post(anchorRoutes(readyBoot, raceOpts), "/prune", { anchorIds: ["D1"] });

        expect(response.status).toBe(409);
        const body = await errorBody(response);
        expect(body.error).toBe("busy");
        expect(purged).toHaveLength(1);
        expect(body.message).toContain(purged[0] === "a1" ? "a2" : "a1");
        expect(
            listAnalysesByAnchor("D1")
                ._unsafeUnwrap()
                .map((a) => a.id)
                .toSorted(),
        ).toEqual(["a1", "a2"]);
        expect(getAnchor("D1")._unsafeUnwrap()).not.toBeNull();
    });

    test("503 `unavailable` with no runtime when a purge is necessary; an anchor with no analyses still goes", async () => {
        seedDead("D1", ["a1"]);
        const t = opts();
        const refused = await post(anchorRoutes(idleBoot<Handle>(), t.opts), "/prune", { anchorIds: ["D1"] });
        expect(refused.status).toBe(503);
        expect(getAnchor("D1")._unsafeUnwrap()).not.toBeNull();

        seedDead("D2");
        const empty = await jsonBody(post(anchorRoutes(idleBoot<Handle>(), t.opts), "/prune", { anchorIds: ["D2"] }));
        expect(empty).toHaveProperty("pruned", ["D2"]);
        expect(t.purged).toEqual([]);
    });

    test("the 503 names the step that runs, beside the phase", async () => {
        seedDead("D1", ["a1"]);
        const running: ServerBoot<Handle> = {
            ...idleBoot<Handle>(),
            state: (): ServerBootState => ({
                version: "0.0.0-test",
                apiVersion: 1,
                startedAt: "2026-10-02T00:00:00.000Z",
                phase: "starting",
                boot: { attemptStartedAt: "2026-10-02T00:00:00.000Z", step: { id: "images", startedAt: "2026-10-02T00:00:01.000Z" }, done: [] },
            }),
        };

        const refused = await post(anchorRoutes(running, opts().opts), "/prune", { anchorIds: ["D1"] });

        expect(refused.status).toBe(503);
        expect(await refused.json()).toMatchObject({ error: "unavailable", details: { phase: "starting", step: "images" } });
    });
});
