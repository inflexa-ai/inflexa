import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { err, errAsync, okAsync, ResultAsync } from "neverthrow";
import type { AnalysisPurgeOutcome, DbError as PgError } from "@inflexa-ai/harness";

import type { BusyReason } from "../../../api/analyses.ts";
import type { ServerBootState } from "../../../api/server.ts";
import { db } from "../../../db/primary.ts";
import {
    deleteAnalysis,
    insertAnchor,
    setDownloadDir,
    updateAnalysisProject,
    updateAnalysisProvenance,
    updateAnchorCachedPath,
} from "../../../db/primary_mutation.ts";
import { getAnalysis, getAnchor, getProjectDownloads, listAnalysesByAnchor } from "../../../db/primary_query.ts";
import { present } from "../../../lib/present.ts";
import * as fs from "../../../lib/fs.ts";
import { lookAtPath, type PathLook } from "../../../lib/fs.ts";
import { asStr256 } from "../../../lib/types.ts";
import { MARKER_READ_LIMIT_MS } from "../../../modules/anchor/anchor.ts";
import { repairAnchorAt } from "../../../modules/anchor/backstop.ts";
import { readMarker, writeMarker } from "../../../modules/anchor/marker.ts";
import { resolveWorkspaceRootPort } from "../../../modules/project/legacy_inputs.ts";
import { lockProjectOfAnalysis, lockProjects } from "../../../modules/project/project.ts";
import { deletedAnalysesDir, keepHistory, type KeptHistory } from "../../../modules/prov/bundle.ts";
import { provLog } from "../../../modules/prov/log_store.ts";
import { resetSigningForTests } from "../../../modules/prov/signing.ts";
import { attachTestSource, freshDb, insertTestAnalysis, itemsOf } from "../../../test_support/db.ts";
import { hungMarker, releaseHungMarker } from "../../../test_support/hung_marker.ts";
import { arrayContaining, stringContaining } from "../../../test_support/matchers.ts";
import { appendTestEntry } from "../../../test_support/prov_log.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { idleBoot } from "../../../test_support/server.ts";
import { shortenLimit, until } from "../../../test_support/until.ts";
import type { ServerBoot } from "../../boot.ts";
import { planTextCleanup } from "../../text_cleanup.ts";
import { anchorRoutes, DEFAULT_ANCHOR_ROUTE_OPTS, type AnchorRouteOpts } from "../anchors.ts";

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
const PURGED: AnalysisPurgeOutcome = { threads: 0, messages: 0, workflows: 0 };

function opts(busy: (analysisId: string) => BusyReason[] = () => []): { opts: AnchorRouteOpts<Handle>; purged: string[] } {
    const purged: string[] = [];
    return {
        purged,
        opts: {
            busyReasons: (analysisIds) => Promise.try(() => analysisIds.flatMap(busy)),
            runningProfiles: () => Promise.resolve([]),
            purgeFor: () => (analysisId) => {
                purged.push(analysisId);
                return okAsync<AnalysisPurgeOutcome, PgError>(PURGED);
            },
            provLog,
            keepHistory: DEFAULT_ANCHOR_ROUTE_OPTS.keepHistory,
            planTextCleanup: () => undefined,
            lockProjects,
            lookAt: (path) => lookAtPath(path),
        },
    };
}

/** `base`, and a promise that settles when the prune asks for its locks. */
function atLock(base: AnchorRouteOpts<Handle>): { opts: AnchorRouteOpts<Handle>; asked: Promise<null> } {
    const asked = Promise.withResolvers<null>();
    return {
        asked: asked.promise,
        opts: {
            ...base,
            lockProjects: (ids) => {
                asked.resolve(null);
                return lockProjects(ids);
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
function seedDead(id: string, analyses: string[] = [], projectId = "p1"): void {
    insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath: `/gone/${id}`, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    for (const analysisId of analyses) {
        insertTestAnalysis({
            id: analysisId,
            createdAt: 1,
            updatedAt: 1,
            name: asStr256(analysisId),
            slug: analysisId,
            anchorId: id,
            projectId,
        });
    }
}

beforeEach(() => {
    freshDb();
});

afterEach(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
    created.length = 0;
    resetSigningForTests(null);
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
        shortenLimit(MARKER_READ_LIMIT_MS);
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
                expect((await errorBody(refused)).message).toContain(`${original}, which cannot be read now`);
            }
            expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(original);
            expect((await readMarker(copy))._unsafeUnwrap()?.anchorId).toBe("A1");
        } finally {
            releaseHungMarker(pipe);
        }
    }, 10_000);

    test("the message gives a command that relocates the folder and reads no original (scenario: An original that cannot be read)", async () => {
        const original = tmp();
        const pipe = hungMarker(original);
        const link = join(tmp(), "share");
        symlinkSync(original, link);
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: link, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const copy = join(tmp(), "my study");
        mkdirSync(copy);
        (await writeMarker(copy, "A1"))._unsafeUnwrap();
        const routes = anchorRoutes(idleBoot<Handle>(), opts().opts);
        try {
            const refused = await post(routes, "/repair", { path: copy });
            expect(refused.status).toBe(409);
            expect((await errorBody(refused)).message).toContain("`inflexa relocate --from <old> --to <new>`");

            await jsonBody(post(routes, "/relocate", { from: link, to: copy }));
            expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(copy);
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

describe("a change of the folder of an analysis that works", () => {
    /** An anchor `A1` at `before` with the analysis `QC`, whose project has no file and no download folder there, and a copy of the folder at `after`. */
    async function folderWithCopy(): Promise<{ before: string; after: string }> {
        const [before, after] = [tmp(), tmp()];
        for (const dir of [before, after]) (await writeMarker(dir, "A1"))._unsafeUnwrap();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: before, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "a-qc", createdAt: 1, updatedAt: 1, name: asStr256("QC"), slug: "qc", anchorId: "A1", projectId: "p1" });
        insertTestAnalysis({ id: "a-old", createdAt: 1, updatedAt: 1, name: asStr256("Old"), slug: "old", anchorId: "A1", projectId: "p1" });
        return { before, after };
    }

    test("scenario: Work that runs during a relocate: the results of a step stay in the folder that the later reads use", async () => {
        const { before, after } = await folderWithCopy();
        const routes = anchorRoutes(readyBoot, opts((id) => (id === "a-qc" ? ["run"] : [])).opts);
        const atStart = join(await resolveWorkspaceRootPort("a-qc"), "runs", "r1", "s1", "work");

        await post(routes, "/relocate", { fromPath: before, toPath: after });
        mkdirSync(atStart, { recursive: true });
        writeFileSync(join(atStart, "de.csv"), "gene\n");

        expect(existsSync(join(await resolveWorkspaceRootPort("a-qc"), "runs", "r1", "s1", "work", "de.csv"))).toBe(true);
    });

    test("scenario: Work that runs during a relocate: each form is refused, and the refusal names the work and the way out", async () => {
        const { before, after } = await folderWithCopy();
        const routes = anchorRoutes(readyBoot, opts((id) => (id === "a-qc" ? ["run"] : [])).opts);

        for (const body of [
            { fromPath: before, toPath: after },
            { from: before, to: after },
        ]) {
            const refused = await post(routes, "/relocate", body);
            expect(refused.status).toBe(409);
            expect(await errorBody(refused)).toMatchObject({
                error: "busy",
                message: 'Cannot relocate the folder: a run is in flight in the analysis "QC". Wait until it ends, or stop it. Then try again.',
                details: { reasons: ["run"] },
            });
        }
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(before);
        expect((await post(routes, "/relocate", { fromPath: before, toPath: after, dryRun: true })).status).toBe(200);
    });

    test("scenario: Work that runs during a repair: the repair is refused, and it works after the work ended", async () => {
        const { before, after } = await folderWithCopy();
        rmSync(before, { recursive: true });
        let runs = true;
        const routes = anchorRoutes(readyBoot, opts((id) => (runs && id === "a-qc" ? ["chat_turn"] : [])).opts);

        const refused = await post(routes, "/repair", { path: after });
        expect(refused.status).toBe(409);
        expect(await errorBody(refused)).toMatchObject({
            error: "busy",
            message: 'Cannot repair the folder: a chat turn is running or paused in the analysis "QC". Wait until it ends, or stop it. Then try again.',
            details: { reasons: ["chat_turn"] },
        });
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(before);

        runs = false;
        expect(await jsonBody(post(routes, "/repair", { path: after }))).toMatchObject({ outcome: "repaired", after });
        runs = true;
        expect(await jsonBody(post(routes, "/repair", { path: after }))).toMatchObject({ outcome: "unchanged" });
    });

    test("scenario: A profile that runs refuses a relocate and a repair", async () => {
        const { before, after } = await folderWithCopy();
        const base = opts().opts;
        const routes = anchorRoutes(readyBoot, { ...base, runningProfiles: (projectIds) => Promise.resolve(projectIds.filter((id) => id === "p1")) });
        const relocate = await post(routes, "/relocate", { fromPath: before, toPath: after });
        // The earlier folder stays without its marker, thus the repair takes the new one.
        rmSync(join(before, ".inflexa"), { recursive: true });
        const repair = await post(routes, "/repair", { path: after });

        for (const refused of [relocate, repair]) {
            expect(refused.status).toBe(409);
            const { error, message, details } = await errorBody(refused);
            expect({ error, details }).toEqual({ error: "busy", details: { reasons: ["profile"] } });
            expect(message).toContain("a profile of the files of the project");
            expect(message).toContain("Wait until it ends. Then try again.");
        }
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(before);
    });
});

describe("a repair during a profile that does not end", () => {
    /** The routes with a profile of `p1` that runs, over the anchor `A1` at `before` and its marker at `after`. */
    async function duringProfile(
        before: string,
        lookAt: AnchorRouteOpts<Handle>["lookAt"],
        busy: BusyReason[] = [],
    ): Promise<{ after: string; repair: () => Promise<Response> }> {
        const after = tmp();
        (await writeMarker(after, "A1"))._unsafeUnwrap();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: before, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "a-qc", createdAt: 1, updatedAt: 1, name: asStr256("QC"), slug: "qc", anchorId: "A1", projectId: "p1" });
        const routes = anchorRoutes(readyBoot, { ...opts(() => busy).opts, runningProfiles: () => Promise.resolve(["p1"]), lookAt });
        return { after, repair: () => post(routes, "/repair", { path: after }) };
    }

    test("scenario: The earlier folder is gone during a profile: the repair works", async () => {
        const { after, repair } = await duringProfile(join(tmp(), "gone"), (path) => lookAtPath(path));

        expect(await jsonBody(repair())).toMatchObject({ outcome: "repaired", after });
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(after);
    });

    test("an earlier folder that does not answer is not gone, thus the repair waits for the profile", async () => {
        const { repair } = await duringProfile(join(tmp(), "gone"), () => Promise.resolve("unreadable"));

        expect((await repair()).status).toBe(409);
    });

    test("a run refuses the repair also when the earlier folder is gone", async () => {
        const { repair } = await duringProfile(join(tmp(), "gone"), (path) => lookAtPath(path), ["run"]);

        const refused = await repair();
        expect(refused.status).toBe(409);
        expect(await errorBody(refused)).toMatchObject({ details: { reasons: ["run"] } });
    });
});

describe("a relocate during a profile that does not end", () => {
    /** The routes with a profile of `p1` that runs, over the anchors `A1` at `{old}/one` and `A2` at `{old}/two`, which is a tree that does not exist yet. */
    function duringProfile(lookAt: AnchorRouteOpts<Handle>["lookAt"], busy: BusyReason[] = []): { old: string; relocate: (body: object) => Promise<Response> } {
        const old = join(tmp(), "old");
        for (const [id, folder] of [
            ["A1", "one"],
            ["A2", "two"],
        ] as const) {
            insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath: join(old, folder), markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
            insertTestAnalysis({ id: `a-${folder}`, createdAt: 1, updatedAt: 1, name: asStr256(folder), slug: folder, anchorId: id, projectId: "p1" });
        }
        attachTestSource("a-one", join(old, "one", "raw.csv"), false);
        const routes = anchorRoutes(readyBoot, { ...opts(() => busy).opts, runningProfiles: () => Promise.resolve(["p1"]), lookAt });
        return { old, relocate: (body) => post(routes, "/relocate", body) };
    }

    test("scenario: Each earlier folder is gone during a profile: each form of the relocate works, and moves the paths of the files", async () => {
        const { old, relocate } = duringProfile((path) => lookAtPath(path));

        expect((await relocate({ fromPath: join(old, "one"), toPath: "/new/one" })).status).toBe(200);
        expect(itemsOf("p1").map((item) => item.path)).toEqual(["/new/one/raw.csv"]);
        expect((await relocate({ from: old, to: "/new" })).status).toBe(200);
        expect(getAnchor("A2")._unsafeUnwrap()?.cachedPath).toBe("/new/two");
    });

    test("one earlier folder that is there refuses the relocate of the tree", async () => {
        const { old, relocate } = duringProfile((path) => lookAtPath(path));
        mkdirSync(join(old, "two"), { recursive: true });

        const refused = await relocate({ from: old, to: "/new" });

        expect(refused.status).toBe(409);
        const { message, details } = await errorBody(refused);
        expect(details).toEqual({ reasons: ["profile"] });
        expect(message).toEndWith("Wait until it ends. Then try again.");
        expect(getAnchor("A1")._unsafeUnwrap()?.cachedPath).toBe(join(old, "one"));
    });

    test("a tree that does not answer in time is not gone", async () => {
        shortenLimit(MARKER_READ_LIMIT_MS);
        const { old, relocate } = duringProfile(() => new Promise<PathLook>(() => undefined));

        expect((await relocate({ from: old, to: "/new" })).status).toBe(409);
    }, 10_000);

    test("a run refuses the relocate also when each earlier folder is gone", async () => {
        const { old, relocate } = duringProfile((path) => lookAtPath(path), ["run"]);

        const refused = await relocate({ from: old, to: "/new" });
        expect(refused.status).toBe(409);
        expect(await errorBody(refused)).toMatchObject({ details: { reasons: ["run"] } });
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

    test("an analysis whose entries the provenance log cannot erase stops the prune before the first purge (scenario: A damaged key and a prune)", async () => {
        const key = join(tmp(), "prov_key.json");
        resetSigningForTests(key);
        seedDead("D1", ["a1"]);
        const logged = "0190a000-0000-7000-8000-00000000000b";
        // The analysis with entries is not the first one of its anchor, because the prune must ask for each one.
        seedDead("D2", ["b1", logged]);
        await appendTestEntry(logged);
        const t = opts();
        const prune = async (): Promise<Response> => post(anchorRoutes(readyBoot, t.opts), "/prune", {});
        const good = readFileSync(key);
        resetSigningForTests(key);
        writeFileSync(key, "not json");

        const refused = await prune();
        expect(refused.status).toBe(409);
        const { message } = await errorBody(refused);
        expect(message).toStartWith(`Nothing was pruned, because the provenance log cannot erase the entries of analysis ${logged} now.`);
        expect(message).toContain(`${key} is damaged`);
        expect([t.purged, getAnchor("D1")._unsafeUnwrap()?.id]).toEqual([[], "D1"]);

        writeFileSync(key, good);
        expect(await jsonBody(prune())).toMatchObject({ pruned: ["D1", "D2"], purged: 3 });
    });

    describe("the history of the analyses", () => {
        const plain = "0190a000-0000-7000-8000-00000000000c";
        const logged = "0190a000-0000-7000-8000-00000000000d";
        const OLD_DOCUMENT = JSON.stringify({ prefix: { inflexa: "https://inflexa.ai/prov#" } });
        const exportsNow = (): string[] => (existsSync(deletedAnalysesDir()) ? readdirSync(deletedAnalysesDir()) : []);
        /** The folder of the only export of the analysis. Its slug is its id. */
        const exportOf = (id: string): string => {
            const [name = "", ...more] = exportsNow().filter((found) => found.startsWith(`${id}-${id}.`));
            expect(more).toEqual([]);
            return join(deletedAnalysesDir(), name);
        };

        beforeEach(() => {
            resetSigningForTests(join(tmp(), "prov_key.json"));
            rmSync(deletedAnalysesDir(), { recursive: true, force: true });
            seedDead("D1", [plain, logged]);
        });
        afterEach(() => {
            resetSigningForTests(null);
            rmSync(deletedAnalysesDir(), { recursive: true, force: true });
        });

        test("scenario: A prune keeps the history", async () => {
            await appendTestEntry(logged);
            const old = "0190a000-0000-7000-8000-00000000000e";
            seedDead("D2", [old]);
            updateAnalysisProvenance(old, OLD_DOCUMENT, "chain", "signature")._unsafeUnwrap();
            const answer = await jsonBody(post(anchorRoutes(readyBoot, opts().opts), "/prune", {}));
            const [bundle, document] = [exportOf(logged), exportOf(old)];
            const histories = [
                { analysisId: logged, path: bundle, hasGaps: false },
                { analysisId: old, path: document, hasGaps: false },
            ];
            expect(answer).toMatchObject({ pruned: ["D1", "D2"], purged: 3, histories });
            expect(exportsNow().sort()).toEqual([basename(bundle), basename(document)]);
            expect(existsSync(join(bundle, "head.intoto.json"))).toBe(true);
            expect(readFileSync(join(document, "provenance.json"), "utf8")).toBe(OLD_DOCUMENT);
            expect([plain, logged].map((id) => getAnalysis(id)._unsafeUnwrap())).toEqual([null, null]);
        });

        test("scenario: A first entry during a prune", async () => {
            const t = opts();
            let version = 0;
            const purgeFor: AnchorRouteOpts<Handle>["purgeFor"] = (handle) => (id) => {
                if (id === plain && ++version > 1) updateAnalysisProvenance(plain, OLD_DOCUMENT, `version ${String(version)}`, "signature")._unsafeUnwrap();
                return ResultAsync.fromSafePromise(id === plain && version === 1 ? appendTestEntry(plain) : Promise.resolve()).andThen(() =>
                    t.opts.purgeFor(handle)(id),
                );
            };
            // The analysis stays for sure, thus no try leaves a history of it, and no message calls it deleted.
            for (let tried = 0; tried < 3; tried++) {
                const stopped = await post(anchorRoutes(readyBoot, { ...t.opts, purgeFor }), "/prune", {});
                expect([stopped.status, (await errorBody(stopped)).message]).toEqual([
                    500,
                    `The prune stopped at analysis ${plain}: a record of the analysis came after its export, thus the export does not have it. ` +
                        "Deleted analyses: 0. Each anchor and each other analysis stays. Run `inflexa prune` again once the cause is fixed.",
                ]);
                expect(exportsNow()).toEqual([]);
            }
            expect([getAnalysis(plain)._unsafeUnwrap()?.id, getAnchor("D1")._unsafeUnwrap()?.id]).toEqual([plain, "D1"]);
        });

        test("scenario: A stopped prune and the history of another process", async () => {
            await appendTestEntry(logged);
            const analysis = present(getAnalysis(logged)._unsafeUnwrap());
            const t = opts();
            const other = Promise.withResolvers<KeptHistory | "absent">();
            // The other process deletes the exports with the files, stops, and then keeps the files.
            const purgeFor: AnchorRouteOpts<Handle>["purgeFor"] = () => () => {
                rmSync(deletedAnalysesDir(), { recursive: true });
                return ResultAsync.fromSafePromise(awaitOk(keepHistory(analysis, null)))
                    .andTee(other.resolve)
                    .andThen(() => errAsync<AnalysisPurgeOutcome, PgError>({ type: "query_failed", op: "test", cause: new Error("the database is down") }));
            };

            const stopped = await post(anchorRoutes(readyBoot, { ...t.opts, purgeFor }), "/prune", {});

            const kept = await other.promise;
            if (kept === "absent") throw new Error("no such analysis");
            expect([stopped.status, await awaitOk(provLog.deleteAnalysis(logged, kept))]).toEqual([500, "deleted"]);
            expect(exportsNow()).toEqual([basename(kept.path ?? "")]);
        });

        test("scenario: Another process deletes an analysis during a prune", async () => {
            await appendTestEntry(logged);
            const t = opts();
            const keepHistory: typeof t.opts.keepHistory = (analysis) => {
                if (analysis.id === plain) deleteAnalysis(plain, "any")._unsafeUnwrap();
                return t.opts.keepHistory(analysis);
            };
            const answer = await jsonBody(post(anchorRoutes(readyBoot, { ...t.opts, keepHistory }), "/prune", {}));
            expect(answer).toMatchObject({ pruned: ["D1"], purged: 1, histories: [{ analysisId: logged }] });
        });

        test("a prune that skips an anchor, or that does not delete the anchors, names only the histories of the deleted analyses", async () => {
            const third = "0190a000-0000-7000-8000-000000000012";
            seedDead("D3", [third]);
            for (const id of [logged, third]) await appendTestEntry(id);
            const conn = db()._unsafeUnwrap();
            const t = opts();
            const purgeFor: AnchorRouteOpts<Handle>["purgeFor"] = (handle) => (id) => {
                if (id === logged) conn.run("UPDATE anchors SET cached_path = '/back' WHERE id = 'D3'");
                return t.opts.purgeFor(handle)(id);
            };
            const answer = await jsonBody(post(anchorRoutes(readyBoot, { ...t.opts, purgeFor }), "/prune", {}));
            expect(answer).toHaveProperty("histories", [{ analysisId: logged, path: exportOf(logged), hasGaps: false }]);

            conn.run("CREATE TEMP TRIGGER fault BEFORE DELETE ON anchors BEGIN SELECT RAISE(ABORT, 'a fault'); END");
            const withGaps: typeof t.opts.keepHistory = (analysis) =>
                t.opts.keepHistory(analysis).map((kept) => (kept === "absent" ? kept : { ...kept, outcome: "written_with_gaps" as const }));
            const stopped = await errorBody(await post(anchorRoutes(readyBoot, { ...t.opts, keepHistory: withGaps }), "/prune", {}));
            conn.run("DROP TRIGGER fault");
            expect(stopped.message).toBe(
                `The analyses are deleted, but their anchors stay. The signed provenance that this prune wrote is in ${deletedAnalysesDir()}. ` +
                    `The provenance of these analyses is possibly not complete: ${third}. Run \`inflexa prune\` again once the cause is fixed.`,
            );
        });

        test("scenario: A damaged key and an old document", async () => {
            updateAnalysisProvenance(plain, OLD_DOCUMENT, "chain", "signature")._unsafeUnwrap();
            const key = join(tmp(), "prov_key.json");
            writeFileSync(key, "not json");
            resetSigningForTests(key);
            const t = opts();
            const refused = await post(anchorRoutes(readyBoot, t.opts), "/prune", {});
            expect(refused.status).toBe(409);
            const { message } = await errorBody(refused);
            expect(message).toStartWith(`Nothing was pruned, because the provenance of analysis ${plain} could not be exported.`);
            expect(message).toContain(`${key} is damaged`);
            expect([t.purged, exportsNow(), getAnchor("D1")._unsafeUnwrap()?.id]).toEqual([[], [], "D1"]);
        });

        test("scenario: A history of a prune cannot be written (a damaged entry of the second analysis, three tries)", async () => {
            const damaged = "0190a000-0000-7000-8000-00000000000f";
            seedDead("D2", [damaged]);
            await appendTestEntry(logged);
            await appendTestEntry(damaged);
            const conn = db()._unsafeUnwrap();
            for (const { name } of conn
                .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name LIKE 'prov_log%'")
                .all())
                conn.run(`DROP TRIGGER ${name}`);
            conn.run("UPDATE prov_log_payloads SET nonce = zeroblob(32) WHERE leaf_index = 1");
            const t = opts();
            for (let tried = 0; tried < 3; tried++) {
                const refused = await post(anchorRoutes(readyBoot, t.opts), "/prune", {});
                expect(refused.status).toBe(409);
                expect((await errorBody(refused)).message).toStartWith(
                    `Nothing was pruned, because the provenance of analysis ${damaged} could not be exported.`,
                );
                expect([t.purged, exportsNow()]).toEqual([[], []]);
            }
        });

        test("a prune that stops at a delete, or that skips an anchor, leaves only the histories of the analyses that are gone", async () => {
            const [second, third] = ["0190a000-0000-7000-8000-000000000011", "0190a000-0000-7000-8000-000000000012"];
            seedDead("D2", [second]);
            seedDead("D3", [third]);
            for (const id of [logged, second, third]) await appendTestEntry(id);
            const conn = db()._unsafeUnwrap();
            const t = opts();
            // A person repairs the third anchor while the purges run. The fault comes here too, because the trial of the erase finds it before.
            const fault = `CREATE TEMP TRIGGER fault BEFORE DELETE ON analyses WHEN OLD.id = '${second}' BEGIN SELECT RAISE(ABORT, 'a fault'); END`;
            const purgeFor: AnchorRouteOpts<Handle>["purgeFor"] = (handle) => (id) => {
                if (id === logged) for (const sql of ["UPDATE anchors SET cached_path = '/back' WHERE id = 'D3'", fault]) conn.run(sql);
                return t.opts.purgeFor(handle)(id);
            };

            const stopped = await post(anchorRoutes(readyBoot, { ...t.opts, purgeFor }), "/prune", {});

            expect(stopped.status).toBe(500);
            const { message } = await errorBody(stopped);
            expect(message).toStartWith(`The prune stopped at analysis ${second}: `);
            expect(message).toContain(`The signed provenance that this prune wrote is in ${deletedAnalysesDir()}.`);
            expect(exportsNow().sort()).toEqual([logged, second].map((id) => basename(exportOf(id))).sort());

            conn.run("DROP TRIGGER fault");
            const answer = await jsonBody(post(anchorRoutes(readyBoot, t.opts), "/prune", {}));
            expect(answer).toMatchObject({ pruned: ["D1", "D2", "D3"], histories: [{ analysisId: second }, { analysisId: third }] });
        });

        test("scenario: A disk that takes no history of a prune", async () => {
            await appendTestEntry(logged);
            const sync = spyOn(fs, "syncFolderResult").mockImplementation((_dir, op) => err({ type: "io_failed", op, cause: new Error("the disk is full") }));
            const t = opts();
            const refused = await post(anchorRoutes(readyBoot, t.opts), "/prune", {});
            sync.mockRestore();
            expect([refused.status, (await errorBody(refused)).message]).toEqual([
                409,
                `Nothing was pruned, because the provenance of analysis ${logged} could not be exported. The disk did not take it: the disk is full. If you cannot repair the cause, delete this analysis with its files. Then run \`inflexa prune\` again.`,
            ]);
            expect([t.purged, exportsNow(), getAnalysis(plain)._unsafeUnwrap()?.id]).toEqual([[], [], plain]);
        });
    });

    test("a prune that stops at a delete names the analysis, the reason, and the count of the deleted analyses", async () => {
        seedDead("D1", ["a1", "a2"]);
        const unflushed = { ...provLog, deleteAnalysis: () => okAsync({ unflushed: "the disk is full." }) };

        const response = await post(anchorRoutes(readyBoot, { ...opts().opts, provLog: unflushed }), "/prune", {});

        expect(response.status).toBe(500);
        expect((await errorBody(response)).message).toBe(
            "The prune stopped at analysis a1: its delete is not on the disk, and a loss of power can bring it back, because the disk is full. " +
                "Deleted analyses: 1. Each anchor and each other analysis stays. Run `inflexa prune` again once the cause is fixed.",
        );
    });

    test("a prune plans the cleanup of the old text, and not one with no analysis", async () => {
        let cleanups = 0;
        const routes = anchorRoutes(readyBoot, { ...opts().opts, planTextCleanup: () => (cleanups += 1) });
        seedDead("D1");
        await jsonBody(post(routes, "/prune", {}));
        seedDead("D2", ["b1"]);

        const response = await post(routes, "/prune", {});

        expect([response.status, cleanups]).toEqual([200, 1]);
        expect(DEFAULT_ANCHOR_ROUTE_OPTS.planTextCleanup).toBe(planTextCleanup);
    });

    test("work that starts after the check stops the prune before the purge of its analysis, with each row present", async () => {
        seedDead("D1", ["a1", "a2"]);
        // The purge of the first analysis starts a chat turn on the other one: the check of each analysis
        // passed before the first purge, thus only a check again before each purge can see the turn.
        const busyNow = new Set<string>();
        const purged: string[] = [];
        const raceOpts: AnchorRouteOpts<Handle> = {
            ...opts().opts,
            busyReasons: (analysisIds) => Promise.resolve(analysisIds.some((id) => busyNow.has(id)) ? ["chat_turn"] : []),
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

    test("a prune holds the lock of each of its projects until the rows are gone (scenario: A write waits for a prune)", async () => {
        seedDead("D1", ["a1"], "p2");
        seedDead("D2", ["b1"], "p1");
        const waiting: ReturnType<typeof lockProjectOfAnalysis>[] = [];
        const purged = Promise.withResolvers<null>();
        const waitingOpts: AnchorRouteOpts<Handle> = {
            ...opts().opts,
            busyReasons: () => Promise.resolve([]),
            purgeFor: () => () => {
                if (waiting.length === 0) waiting.push(lockProjectOfAnalysis("a1"), lockProjectOfAnalysis("b1"));
                return ResultAsync.fromSafePromise(purged.promise.then(() => PURGED));
            },
        };
        const prune = post(anchorRoutes(readyBoot, waitingOpts), "/prune", {});
        await until(() => waiting.length > 0);
        // A free lock goes to its waiter in less time than this.
        await Promise.sleep(20);
        purged.resolve(null);

        expect(await jsonBody(prune)).toHaveProperty("pruned", ["D1", "D2"]);
        expect((await Promise.all(waiting)).map((held) => held._unsafeUnwrap())).toEqual([null, null]);
    });

    test("a folder that comes back while the prune waits for the lock stays (scenario: A folder that comes back during the wait)", async () => {
        seedDead("D1", ["a1"]);
        const held = present((await lockProjectOfAnalysis("a1"))._unsafeUnwrap());
        const t = opts();
        const waits = atLock(t.opts);
        const prune = post(anchorRoutes(readyBoot, waits.opts), "/prune", { anchorIds: ["D1"] });
        await waits.asked;
        const back = tmp();
        (await writeMarker(back, "D1"))._unsafeUnwrap();
        (await repairAnchorAt(back, { dryRun: false }))._unsafeUnwrap();
        held.release();

        expect(await jsonBody(prune)).toMatchObject({ dead: [], pruned: [], purged: 0 });
        expect(t.purged).toEqual([]);
        expect(getAnchor("D1")._unsafeUnwrap()).toHaveProperty("cachedPath", back);
    });

    test("a folder that stops to answer keeps its anchor, and the prune frees its locks (scenario: A folder that does not answer under the locks)", async () => {
        shortenLimit(MARKER_READ_LIMIT_MS);
        seedDead("D1", ["a1"]);
        seedDead("D2", ["b1"]);
        const t = opts();
        const waits = atLock(t.opts);
        let underLocks = false;
        void waits.asked.then(() => (underLocks = true));
        const lookAt = (path: string): Promise<PathLook> => (underLocks && path === "/gone/D1" ? new Promise<PathLook>(() => undefined) : lookAtPath(path));

        const response = await jsonBody(post(anchorRoutes(readyBoot, { ...waits.opts, lookAt }), "/prune", {}));

        expect(response).toHaveProperty("kept", [{ anchorId: "D1", path: "/gone/D1", places: [{ path: "/gone/D1", reason: "no_answer" }] }]);
        expect(response).toMatchObject({ pruned: ["D2"], purged: 1 });
        expect(t.purged).toEqual(["b1"]);
        const held = present((await lockProjectOfAnalysis("a1"))._unsafeUnwrap());
        held.release();
    });

    test("an anchor that gets a new folder during the purge stays, and no other analysis of it is purged (scenario: A repair during the purge)", async () => {
        seedDead("D1", ["a1", "a2"]);
        seedDead("D2");
        const purged: string[] = [];
        const repairs: AnchorRouteOpts<Handle> = {
            ...opts().opts,
            // Work starts in the new folder: it is no reason to stop the prune of the other anchors.
            busyReasons: () => Promise.resolve(purged.length > 0 ? ["chat_turn"] : []),
            purgeFor: () => (analysisId) => {
                purged.push(analysisId);
                updateAnchorCachedPath("D1", "/gone/D1", "/back/D1")._unsafeUnwrap();
                return okAsync<AnalysisPurgeOutcome, PgError>(PURGED);
            },
        };

        const response = await jsonBody(post(anchorRoutes(readyBoot, repairs), "/prune", {}));

        expect(response).toMatchObject({ pruned: ["D2"], purged: 1 });
        const left = listAnalysesByAnchor("D1")._unsafeUnwrap();
        expect([...left.map((a) => a.id), ...purged].toSorted()).toEqual(["a1", "a2"]);
        expect(getAnchor("D1")._unsafeUnwrap()).toHaveProperty("cachedPath", "/back/D1");
    });

    test("an anchor whose marker is in more than one folder is not gone (scenario: A search with no clear answer)", async () => {
        seedDead("D1", ["a1"]);
        for (const id of ["K1", "K2"]) {
            const copy = tmp();
            (await writeMarker(copy, "D1"))._unsafeUnwrap();
            insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath: copy, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        }
        const routes = anchorRoutes(readyBoot, opts().opts);
        expect(await jsonBody(post(routes, "/prune", { cwd: tmp() }))).toMatchObject({ dead: [], pruned: [] });
        expect(getAnchor("D1")._unsafeUnwrap()).not.toBeNull();
    });

    test("a folder that comes back after the list stays (scenario: A folder that comes back after the list)", async () => {
        seedDead("D1", ["a1"]);
        const other = tmp();
        insertAnchor({ id: "K1", createdAt: 1, updatedAt: 1, cachedPath: other, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const routes = anchorRoutes(readyBoot, opts().opts);
        const cwd = tmp();
        expect(await jsonBody(post(routes, "/prune", { dryRun: true, cwd }))).toMatchObject({ dead: [{ anchorId: "D1" }] });

        (await writeMarker(other, "D1"))._unsafeUnwrap();

        expect(await jsonBody(post(routes, "/prune", { anchorIds: ["D1"], cwd }))).toMatchObject({ dead: [], pruned: [], purged: 0 });
        expect(getAnchor("D1")._unsafeUnwrap()).toHaveProperty("cachedPath", other);
        expect(listAnalysesByAnchor("D1")._unsafeUnwrap()).toHaveLength(1);
    });

    test("an analysis that a person makes during the purge stays, with its anchor (scenario: A new analysis during the purge)", async () => {
        seedDead("D1", ["a1"]);
        const row = { createdAt: 1, updatedAt: 1, name: asStr256("new"), slug: "new", anchorId: "D1", projectId: "p2" };
        const makesOne: AnchorRouteOpts<Handle> = {
            ...opts().opts,
            busyReasons: () => Promise.resolve([]),
            purgeFor: () => () => {
                insertTestAnalysis({ id: "new", ...row });
                return okAsync<AnalysisPurgeOutcome, PgError>(PURGED);
            },
        };

        const response = await jsonBody(post(anchorRoutes(readyBoot, makesOne), "/prune", { anchorIds: ["D1"] }));

        expect(response).toMatchObject({ pruned: [], purged: 1 });
        expect(
            listAnalysesByAnchor("D1")
                ._unsafeUnwrap()
                .map((a) => a.id),
        ).toEqual(["new"]);
        expect(getAnchor("D1")._unsafeUnwrap()).not.toBeNull();
    });

    /** A tracked folder at a place of the search: the folder of another anchor. */
    function searchPlace(id: string): string {
        const dir = tmp();
        insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath: dir, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        return dir;
    }

    test("a recorded folder with no permission keeps its anchor only (scenario: A folder that gives an error)", async () => {
        const locked = tmp();
        const cachedPath = join(locked, "study");
        mkdirSync(cachedPath);
        insertAnchor({ id: "D1", createdAt: 1, updatedAt: 1, cachedPath, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        seedDead("D2");
        const routes = anchorRoutes(readyBoot, opts().opts);
        chmodSync(locked, 0o000);
        try {
            const places = [{ path: cachedPath, reason: "unreadable" }];
            const preview = await jsonBody(post(routes, "/prune", { dryRun: true }));
            expect(preview).toMatchObject({ dead: [{ anchorId: "D2", warnings: places }], kept: [{ anchorId: "D1", path: cachedPath, places }] });
            const response = await jsonBody(
                post(routes, "/prune", { anchorIds: ["D1", "D2"], accepted: ["D1", "D2"].map((anchorId) => ({ anchorId, warnings: places })) }),
            );
            expect(response).toMatchObject({ pruned: ["D2"], kept: [{ anchorId: "D1" }] });
        } finally {
            chmodSync(locked, 0o700);
        }
        expect(getAnchor("D1")._unsafeUnwrap()).not.toBeNull();
    });

    test("a recorded folder that does not answer keeps its anchor only (scenario: A folder that does not answer)", async () => {
        shortenLimit(MARKER_READ_LIMIT_MS);
        seedDead("D1", ["a1"]);
        seedDead("D2", ["b1"]);
        const t = opts();
        const lookAt = (path: string): Promise<PathLook> => (path === "/gone/D1" ? new Promise<PathLook>(() => undefined) : lookAtPath(path));

        const response = await jsonBody(post(anchorRoutes(readyBoot, { ...t.opts, lookAt }), "/prune", {}));

        expect(response).toMatchObject({ pruned: ["D2"], kept: [{ anchorId: "D1", places: [{ path: "/gone/D1", reason: "no_answer" }] }] });
        expect(t.purged).toEqual(["b1"]);
    }, 10_000);

    // Each kind spoils a place of the search, where the folder of D1 now is, and gives the end of the spoil.
    const unclearKinds: [name: string, reason: string, spoil: (dir: string) => () => void][] = [
        [
            "a folder with no permission",
            "unreadable",
            (dir) => {
                chmodSync(dir, 0o000);
                return () => chmodSync(dir, 0o700);
            },
        ],
        [
            "a marker with no permission",
            "unreadable",
            (dir) => {
                chmodSync(join(dir, ".inflexa", "id"), 0o000);
                return () => undefined;
            },
        ],
        [
            "a damaged marker",
            "unreadable",
            (dir) => {
                writeFileSync(join(dir, ".inflexa", "id"), "{");
                return () => undefined;
            },
        ],
        [
            "a marker that does not answer",
            "no_answer",
            (dir) => {
                shortenLimit(MARKER_READ_LIMIT_MS);
                rmSync(join(dir, ".inflexa", "id"));
                const pipe = hungMarker(dir);
                return () => releaseHungMarker(pipe);
            },
        ],
    ];
    for (const [name, reason, spoil] of unclearKinds) {
        test(`${name} at a place of the search is a warning, and the prune takes the anchor only when the person accepts it (scenario: A search with an unclear place)`, async () => {
            seedDead("D1", ["a1"]);
            const place = searchPlace("K1");
            (await writeMarker(place, "D1"))._unsafeUnwrap();
            const end = spoil(place);
            const t = opts();
            const routes = anchorRoutes(readyBoot, t.opts);
            const cwd = tmp();
            const warnings = [{ path: place, reason }];
            try {
                expect(await jsonBody(post(routes, "/prune", { dryRun: true, cwd, anchorIds: ["D1"] }))).toMatchObject({
                    dead: [{ anchorId: "D1", analysisCount: 1, warnings }],
                });
                for (const body of [{ cwd }, { cwd, anchorIds: ["D1"], accepted: [{ anchorId: "D2", warnings }] }]) {
                    const kept = await jsonBody(post(routes, "/prune", body));
                    expect(kept).toMatchObject({ dead: [], pruned: [] });
                    expect(kept).toHaveProperty("kept", arrayContaining([{ anchorId: "D1", path: "/gone/D1", places: warnings }]));
                }
                expect(t.purged).toEqual([]);
                expect(listAnalysesByAnchor("D1")._unsafeUnwrap()).toHaveLength(1);

                expect(await jsonBody(post(routes, "/prune", { cwd, anchorIds: ["D1"], accepted: [{ anchorId: "D1", warnings }] }))).toMatchObject({
                    pruned: ["D1"],
                    purged: 1,
                });
                expect(getAnchor("D1")._unsafeUnwrap()).toBeNull();
            } finally {
                end();
            }
        }, 30_000);
    }

    test("a folder whose parent is empty has a warning, and one beside another folder has none (scenario: A drive that is not connected)", async () => {
        const mountPoint = tmp();
        const lived = tmp();
        mkdirSync(join(lived, "other"));
        for (const [id, cachedPath] of [
            ["D1", join(mountPoint, "lab", "study")],
            ["D2", join(lived, "study")],
        ] as const)
            insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const routes = anchorRoutes(readyBoot, opts().opts);

        const preview = await jsonBody(post(routes, "/prune", { dryRun: true, cwd: tmp() }));
        expect(preview).toHaveProperty("dead", [
            { anchorId: "D1", path: join(mountPoint, "lab", "study"), analysisCount: 0, warnings: [{ path: mountPoint, reason: "drive" }] },
            { anchorId: "D2", path: join(lived, "study"), analysisCount: 0 },
        ]);
        expect(await jsonBody(post(routes, "/prune", {}))).toMatchObject({ pruned: ["D2"], kept: [{ anchorId: "D1" }] });
        // The empty folder stays: the person only accepts the warning.
        expect(
            await jsonBody(post(routes, "/prune", { anchorIds: ["D1"], accepted: [{ anchorId: "D1", warnings: [{ path: mountPoint, reason: "drive" }] }] })),
        ).toMatchObject({ pruned: ["D1"] });
    });

    test("a warning that is new since the list keeps the anchor (scenario: A warning that is new since the list)", async () => {
        const mountPoint = tmp();
        insertAnchor({ id: "D1", createdAt: 1, updatedAt: 1, cachedPath: join(mountPoint, "study"), markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const place = searchPlace("K1");
        const routes = anchorRoutes(readyBoot, opts().opts);
        const seen = [{ path: mountPoint, reason: "drive" }];
        expect(await jsonBody(post(routes, "/prune", { dryRun: true }))).toMatchObject({ dead: [{ anchorId: "D1", warnings: seen }] });

        (await writeMarker(place, "D1"))._unsafeUnwrap();
        writeFileSync(join(place, ".inflexa", "id"), "{");
        const response = await jsonBody(post(routes, "/prune", { anchorIds: ["D1"], accepted: [{ anchorId: "D1", warnings: seen }] }));

        expect(response).toMatchObject({ pruned: [], kept: [{ anchorId: "D1", places: [...seen, { path: place, reason: "unreadable" }] }] });
        expect(getAnchor("D1")._unsafeUnwrap()).not.toBeNull();
    });

    test("a recorded folder that is a link to nothing, or is below one, has a warning (scenario: A link to a drive that is not connected)", async () => {
        const base = tmp();
        const link = join(base, "study");
        symlinkSync(join(base, "drive", "study"), link);
        for (const [id, cachedPath] of [
            ["D1", link],
            ["D2", join(link, "below")],
        ] as const)
            insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();

        const preview = await jsonBody(post(anchorRoutes(readyBoot, opts().opts), "/prune", { dryRun: true }));

        const warnings = [{ path: link, reason: "drive" }];
        expect(preview).toMatchObject({
            dead: [
                { anchorId: "D1", warnings },
                { anchorId: "D2", warnings },
            ],
        });
    });

    // `at` is the nearest folder that is not gone. No path of this table is on the disk of the test.
    const above: [name: string, path: string, at: string, look: () => Promise<PathLook>, reason: string][] = [
        ["the folder of drives of macOS", "/Volumes/no-such-usb/study", "/Volumes", () => Promise.resolve("there"), "drive"],
        ["the folder of drives of a person", "/run/media/no-such-person/usb/study", "/run/media/no-such-person", () => Promise.resolve("there"), "drive"],
        ["a folder that the server cannot read", "/no-such-lab/a/study", "/no-such-lab/a", () => Promise.resolve("unreadable"), "unreadable"],
        ["a folder that does not answer", "/no-such-lab/b/c/study", "/no-such-lab/b", () => new Promise<PathLook>(() => undefined), "no_answer"],
    ];
    for (const [name, cachedPath, at, look, reason] of above) {
        test(`${name} above the recorded folder is a warning (scenario: A drive that is not connected)`, async () => {
            if (reason === "no_answer") shortenLimit(MARKER_READ_LIMIT_MS);
            insertAnchor({ id: "D1", createdAt: 1, updatedAt: 1, cachedPath, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
            const lookAt = (path: string): Promise<PathLook> => (path === at ? look() : Promise.resolve("gone"));

            const preview = await jsonBody(post(anchorRoutes(readyBoot, { ...opts().opts, lookAt }), "/prune", { dryRun: true }));

            expect(preview).toMatchObject({ dead: [{ anchorId: "D1", warnings: [{ path: at, reason }] }] });
        }, 10_000);
    }

    test("a folder above that the search reads too is one warning", async () => {
        shortenLimit(MARKER_READ_LIMIT_MS);
        const place = searchPlace("K1");
        const pipe = hungMarker(place);
        insertAnchor({ id: "D1", createdAt: 1, updatedAt: 1, cachedPath: join(place, "study"), markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const lookAt = (path: string): Promise<PathLook> => (path === place ? new Promise<PathLook>(() => undefined) : lookAtPath(path));
        try {
            const preview = await jsonBody(post(anchorRoutes(readyBoot, { ...opts().opts, lookAt }), "/prune", { dryRun: true, anchorIds: ["D1"] }));
            expect(preview).toMatchObject({ dead: [{ anchorId: "D1", warnings: [{ path: place, reason: "no_answer" }] }] });
        } finally {
            releaseHungMarker(pipe);
        }
    }, 10_000);

    test("a prune of named anchors looks at no recorded folder of another anchor", async () => {
        seedDead("D1");
        seedDead("D2");
        const looked: string[] = [];
        const lookAt = (path: string): Promise<PathLook> => {
            looked.push(path);
            return lookAtPath(path);
        };
        expect(await jsonBody(post(anchorRoutes(readyBoot, { ...opts().opts, lookAt }), "/prune", { anchorIds: ["D1"] }))).toMatchObject({ pruned: ["D1"] });
        expect(looked).toContain("/gone/D1");
        expect(looked).not.toContain("/gone/D2");
    });

    test("a folder that goes away between two looks does not end the walk up (scenario: A drive that is not connected)", async () => {
        const mountPoint = tmp();
        const unmounted = join(mountPoint, "usb");
        insertAnchor({ id: "D1", createdAt: 1, updatedAt: 1, cachedPath: join(unmounted, "study"), markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        // The look saw the folder, and it is not on the disk any more.
        const lookAt = (path: string): Promise<PathLook> => (path === unmounted ? Promise.resolve("there") : lookAtPath(path));

        const preview = await jsonBody(post(anchorRoutes(readyBoot, { ...opts().opts, lookAt }), "/prune", { dryRun: true }));

        expect(preview).toMatchObject({ dead: [{ anchorId: "D1", warnings: [{ path: mountPoint, reason: "drive" }] }] });
    });

    test("an analysis that moves to another project during the wait keeps its anchor (scenario: An analysis that moves during the wait)", async () => {
        seedDead("D1", ["a1"], "p1");
        seedDead("D2", ["b1"], "p1");
        seedDead("D3", ["c1"], "p2");
        const held = present((await lockProjectOfAnalysis("a1"))._unsafeUnwrap());
        const t = opts();
        const waits = atLock(t.opts);
        const prune = post(anchorRoutes(readyBoot, waits.opts), "/prune", { anchorIds: ["D1", "D2"] });
        await waits.asked;
        updateAnalysisProject("a1", "p2")._unsafeUnwrap();
        held.release();

        expect(await jsonBody(prune)).toMatchObject({ pruned: ["D2"] });
        expect(t.purged).toEqual(["b1"]);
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
