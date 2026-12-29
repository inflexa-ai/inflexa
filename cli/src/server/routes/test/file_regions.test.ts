import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { RegionFile } from "@inflexa-ai/harness";
import { MAX_FILE_REGIONS, type FileRegion } from "@inflexa-ai/harness/contracts/file-regions.js";
import { randomUUIDv7 } from "bun";
import { Hono } from "hono";
import { errAsync, okAsync } from "neverthrow";
import { z } from "zod";

import { createProject, insertAnchor, writeStagedFiles } from "../../../db/primary_mutation.ts";
import { listFileKeys, listLiveItemPaths } from "../../../db/primary_query.ts";
import { present } from "../../../lib/present.ts";
import { asStr256 } from "../../../lib/types.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import { writeMarker } from "../../../modules/anchor/marker.ts";
import { findFileKeys, stagedDirIn } from "../../../modules/project/file_keys.ts";
import { lastingIdentityOf } from "../../../modules/staging/staging.ts";
import { attachTestSource, freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { fakeTransactionalPool } from "../../../test_support/fake_pool.ts";
import { writeOldFile } from "../../../test_support/old_file.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { idleBoot } from "../../../test_support/server.ts";
import { fileRegionRoutes, type FileRegionRouteOpts } from "../file_regions.ts";

const CORNERS = [
    [0, 0],
    [10.5, 2],
    [3, 7],
];
const REGION = { versionTag: '"1f-2a-3b"', name: "Tumor", place: { kind: "image", image: null, layers: null, corners: CORNERS } };

type Stored = { file: RegionFile; region: FileRegion };
let stored: Stored[];
/** The store refuses each write as too large. */
let tooLarge: boolean;

/** The functions of the harness over an array. The database of the harness has its own tests. */
const store: Omit<FileRegionRouteOpts, "sourcesDir"> = {
    list: (_q, file) => okAsync(stored.filter((row) => Bun.deepEquals(row.file, file)).map((row) => row.region)),
    make: (_q, file, { author, byAgent, region }) => {
        if (tooLarge) return errAsync({ type: "region_size_limit_reached" });
        if (stored.filter((row) => Bun.deepEquals(row.file, file)).length >= MAX_FILE_REGIONS) return errAsync({ type: "region_limit_reached" });
        const at = "2026-12-26T10:00:00.000Z";
        const made: FileRegion = { ...region, id: randomUUIDv7(), author, byAgent, createdAt: at, updatedAt: at };
        stored.push({ file, region: made });
        return okAsync(made);
    },
    update: (_q, { projectId, regionId, updatedAt, name, place, versionTag }) => {
        const row = stored.find((r) => r.file.projectId === projectId && r.region.id === regionId);
        if (row === undefined) return okAsync(null);
        if (updatedAt !== row.region.updatedAt) return errAsync({ type: "stale_revision", region: row.region });
        if (tooLarge) return errAsync({ type: "region_size_limit_reached" });
        if (place !== undefined && place.kind !== row.region.place.kind) return errAsync({ type: "region_kind_fixed" });
        row.region = {
            ...row.region,
            name: name ?? row.region.name,
            place: place ?? row.region.place,
            versionTag: versionTag === undefined ? row.region.versionTag : versionTag,
            updatedAt: new Date(Date.parse(updatedAt) + 1).toISOString(),
        };
        return okAsync(row.region);
    },
    remove: (_q, { projectId, regionId }) => {
        stored = stored.filter((r) => r.file.projectId !== projectId || r.region.id !== regionId);
        return okAsync(undefined);
    },
};

const pool = fakeTransactionalPool(() => {
    throw new Error("the store of the test answers");
});

let app: Hono;
let home: string;
let folder: string;
let sourceId: string;
/** The staged entries of the source, which an agent reads. */
let staged: string;
let p1: string;
let p2: string;

beforeEach(async () => {
    freshDb();
    stored = [];
    tooLarge = false;
    home = realpathSync(mkdtempSync(join(tmpdir(), "regions-")));
    folder = join(home, "slides");
    mkdirSync(folder);
    insertAnchor({ id: "n1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    (await writeMarker(home, "n1"))._unsafeUnwrap();
    p1 = createProject({ name: asStr256("P1"), description: null, tags: [] })._unsafeUnwrap().id;
    p2 = createProject({ name: asStr256("P2"), description: null, tags: [] })._unsafeUnwrap().id;
    insertTestAnalysis(buildAnalysis({ id: "a1", name: asStr256("A1"), slug: "a1", anchorId: "n1", projectId: p1 }));
    insertTestAnalysis(buildAnalysis({ id: "b1", name: asStr256("B1"), slug: "b1", anchorId: "n1", projectId: p2 }));
    attachTestSource("a1", folder, true);
    sourceId = present(listLiveItemPaths(p1, [folder])._unsafeUnwrap().get(folder), "the item of the folder").sourceId;
    staged = stagedDirIn(join(home, "sources"), sourceId);
    app = new Hono().route(
        "/projects/:projectId/files/regions",
        fileRegionRoutes({ ...idleBoot(), runtime: () => ({ pool, reads: pool }) }, { ...store, sourcesDir: join(home, "sources") }),
    );
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

/** A file of the person, with bytes of its own. */
function file(...parts: string[]): string {
    const path = join(...parts);
    mkdirSync(dirname(path), { recursive: true });
    writeOldFile(path, path);
    return path;
}

/** The entry and the record that a pass makes of a file. */
function stage(path: string, entry: string): void {
    mkdirSync(dirname(join(staged, entry)), { recursive: true });
    linkSync(path, join(staged, entry));
    const identity = lastingIdentityOf(statSync(path, { bigint: true }));
    writeStagedFiles(sourceId, [{ path: entry, versionTag: "1:1:1", sizeBytes: 1, sha256: "a".repeat(64), identity }])._unsafeUnwrap();
}

function call(method: string, project: string, rest: string, body?: unknown): Promise<Response> | Response {
    return app.request(`/projects/${project}/files/regions${rest}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}

async function add(path: string, project = p1, change: Record<string, unknown> = {}): Promise<Response> {
    return call("POST", project, "", { ...REGION, path, ...change });
}

type Shown = { id: string; name: string; updatedAt: string };
const shownShape = z.looseObject({ id: z.string(), name: z.string(), updatedAt: z.string() });

async function added(path: string, project = p1, change: Record<string, unknown> = {}): Promise<Shown> {
    const response = await add(path, project, change);
    expect(response.status).toBe(201);
    return shownShape.parse(await jsonBody(response));
}

/** Change a region as the list gives it now. */
async function change(path: string, id: string, body: Record<string, unknown>): Promise<Response> {
    const { updatedAt } = present(
        (await regionsOf(path)).find((region) => region.id === id),
        "the region in the list",
    );
    return call("PATCH", p1, `/${id}`, { updatedAt, ...body });
}

async function regionsOf(path: string, project = p1): Promise<Shown[]> {
    const response = await call("GET", project, `?path=${encodeURIComponent(path)}`);
    expect(response.status).toBe(200);
    return z.strictObject({ regions: z.array(shownShape) }).parse(await jsonBody(response)).regions;
}

async function refusal(response: Response): Promise<[number, string]> {
    return [response.status, (await errorBody(response)).error];
}

describe("the path of a person names the file of a region", () => {
    test("a file in a source folder has the key that an agent gets for its entry (scenario: The person and the agent name one file)", async () => {
        const path = file(folder, "de & co", "größe #1.ome.tiff");
        const entry = "slides/de & co/größe #1.ome.tiff";
        stage(path, entry);
        await added(path);
        const [key] = (await findFileKeys({ kind: "index_root", id: sourceId }, [entry]))._unsafeUnwrap();
        expect(stored.map((row) => row.file)).toEqual([{ projectId: p1, fileKey: present(key, "the key of the entry") }]);
    });

    test("a file of an analysis has a key of that analysis, although a source folder holds the workspace", async () => {
        attachTestSource("b1", home, true);
        const workspace = join(home, ".inflexa", "analyses", "b1");
        const path = file(workspace, "runs", "r1", "plot.png");
        await added(path, p2);
        expect(
            listFileKeys({ kind: "analysis", id: "b1" })
                ._unsafeUnwrap()
                .map((row) => row.path),
        ).toEqual(["runs/r1/plot.png"]);
        const [key] = (await findFileKeys({ kind: "analysis", id: "b1", directory: workspace }, ["runs/r1/plot.png"]))._unsafeUnwrap();
        expect(stored.map((row) => row.file)).toEqual([{ projectId: p2, fileKey: present(key, "the key of the output") }]);
    });

    test("a renamed file shows its regions, and a new file at its old path shows none", async () => {
        const old = file(folder, "a.png");
        stage(old, "slides/a.png");
        const region = await added(old);
        renameSync(old, join(folder, "b.png"));
        file(folder, "a.png");
        expect(await regionsOf(join(folder, "b.png"))).toEqual([region]);
        expect(await regionsOf(old)).toEqual([]);
    });

    test("a file that is gone lists its regions and takes no first one (scenarios: A file that is gone, A new region on a file that is gone)", async () => {
        const path = file(folder, "a.png");
        const region = await added(path);
        rmSync(path);
        expect(await regionsOf(path)).toEqual([region]);
        expect(await refusal(await add(path))).toEqual([404, "not_found"]);
        const never = join(folder, "never.png");
        expect(await regionsOf(never)).toEqual([]);
        expect(await refusal(await add(never))).toEqual([404, "not_found"]);
        expect(stored).toHaveLength(1);
    });

    test("a private file of the workspace and a file behind a link take no region", async () => {
        const hidden = file(home, ".inflexa", "analyses", "b1", ".sandbox", "a.png");
        expect(await refusal(await add(hidden, p2))).toEqual([409, "conflict"]);
        symlinkSync(dirname(hidden), join(home, ".inflexa", "analyses", "b1", "seen"));
        expect(await refusal(await add(join(home, ".inflexa", "analyses", "b1", "seen", "a.png"), p2))).toEqual([404, "not_found"]);
        file(home, "other.png");
        symlinkSync(home, join(folder, "out"));
        const behind = join(folder, "out", "other.png");
        expect(await refusal(await add(behind))).toEqual([404, "not_found"]);
        expect(await regionsOf(behind)).toEqual([]);
        expect(stored).toEqual([]);
    });

    test("a file outside the project has an empty list and takes no region (scenario: A file outside the project)", async () => {
        const outside = [
            file(home, "other.png"),
            file(`${folder}-2`, "a.png"),
            file(folder, ".hidden", "a.png"),
            file(home, ".inflexa", "analyses", "b1", "plot.png"),
            join(home, ".inflexa", "analyses", "a1"),
            "/",
            "relative.png",
        ];
        for (const path of outside) {
            expect([path, await regionsOf(path)]).toEqual([path, []]);
            const response = await add(path);
            expect([path, response.status, await errorBody(response)]).toMatchObject([path, 409, { error: "conflict", details: { reason: "not_in_project" } }]);
        }
        expect(stored).toEqual([]);
    });
});

describe("the routes", () => {
    test("the regions of one file, the oldest first, and none of another file (scenario: Two regions of a file)", async () => {
        const a = file(folder, "a.png");
        const first = await added(a);
        const second = await added(a, p1, { name: "Stroma", versionTag: null });
        await added(file(folder, "b.png"));
        expect(first).toMatchObject({ ...REGION, author: null, byAgent: false });
        expect(await regionsOf(a)).toEqual([first, second]);
        expect(await regionsOf(a, "P1")).toEqual([first, second]);
    });

    test("a body that the contract refuses gives 400 and stores nothing", async () => {
        const path = file(folder, "a.png");
        for (const change of [{ name: "" }, { name: "a\nb" }, { place: { ...REGION.place, corners: CORNERS.slice(0, 2) } }, { place: { kind: "text" } }]) {
            expect(await refusal(await add(path, p1, change))).toEqual([400, "validation_error"]);
        }
        for (const query of ["", "?path="]) expect(await refusal(await call("GET", p1, query))).toEqual([400, "validation_error"]);
        expect(stored).toEqual([]);
    });

    test("a full file refuses one more (scenario: A full file)", async () => {
        const path = file(folder, "a.png");
        for (let i = 0; i < MAX_FILE_REGIONS; i++) await added(path);
        const response = await add(path);
        expect([response.status, await errorBody(response)]).toMatchObject([409, { error: "conflict", details: { reason: "region_limit_reached" } }]);
        await added(file(folder, "b.png"));
    });

    test("scenario: A region of a table", async () => {
        const path = file(folder, "de.csv");
        const genes = { kind: "table", sheet: null, nameColumn: "gene", rule: { kind: "values", column: "gene", values: ["TP53", "MYC"] } };
        const region = await added(path, p1, { place: genes });
        expect(region).toMatchObject({ place: genes });
        expect(await regionsOf(path)).toEqual([region]);
    });

    test("scenario: The regions of a file are too large", async () => {
        const path = file(folder, "de.csv");
        const region = await added(path);
        tooLarge = true;
        const refused = [await add(path), await change(path, region.id, { place: REGION.place, versionTag: null })];
        for (const response of refused) {
            const body = await errorBody(response);
            expect([response.status, body]).toMatchObject([409, { error: "conflict", details: { reason: "region_size_limit_reached" } }]);
            expect(body.message).toContain("names and outlines");
        }
        expect(await regionsOf(path)).toEqual([region]);
    });

    test("a rename gives the region with its new name, and 404 for one that is gone", async () => {
        const path = file(folder, "a.png");
        const region = await added(path);
        const response = await change(path, region.id, { name: "Margin" });
        const renamed = shownShape.parse(await jsonBody(response));
        expect([response.status, renamed]).toEqual([200, { ...region, name: "Margin", updatedAt: renamed.updatedAt }]);
        const { updatedAt } = renamed;
        expect(await refusal(await call("PATCH", p1, "/gone", { name: "Margin", updatedAt }))).toEqual([404, "not_found"]);
        expect(await refusal(await call("PATCH", p1, `/${region.id}`, { name: "", updatedAt }))).toEqual([400, "validation_error"]);
        expect(await regionsOf(path)).toEqual([renamed]);
    });

    test("scenario: Two windows with one region", async () => {
        const path = file(folder, "a.png");
        await added(path);
        stored = stored.map((row) => ({ ...row, region: { ...row.region, author: "local" } }));
        const [open] = await regionsOf(path);
        const { id, updatedAt } = present(open, "the region that each window opened");
        expect((await call("PATCH", p1, `/${id}`, { name: "Margin", updatedAt })).status).toBe(200);

        const second = await call("PATCH", p1, `/${id}`, { name: "Edge", updatedAt });

        const [now] = await regionsOf(path);
        expect(now).toMatchObject({ name: "Margin", author: null });
        expect([second.status, await jsonBody(second)]).toEqual([
            409,
            { error: "stale_revision", message: "Somebody changed this region. Load it again.", region: now },
        ]);
    });

    test("scenario: A page from before the update of the server", async () => {
        const path = file(folder, "a.png");
        const region = await added(path);
        const response = await call("PATCH", p1, `/${region.id}`, { name: "Margin" });
        expect([response.status, await errorBody(response)]).toMatchObject([400, { error: "validation_error", message: "Reload the page" }]);
        const other = await change(path, region.id, { name: "" });
        expect([other.status, await errorBody(other)]).toMatchObject([400, { message: "A field of the body is not correct." }]);
        expect(await regionsOf(path)).toEqual([region]);
    });

    test("scenario: A new place on a new version of the file", async () => {
        const path = file(folder, "a.png");
        const region = await added(path);
        const place = { ...REGION.place, corners: [...CORNERS, [1, 9]] };
        const moved = await change(path, region.id, { place, versionTag: '"2"' });
        const { updatedAt } = shownShape.parse(await jsonBody(moved.clone()));
        expect([moved.status, await jsonBody(moved)]).toEqual([200, { ...region, place, versionTag: '"2"', updatedAt }]);
        const { versionTag } = REGION;
        const both = await change(path, region.id, { name: "Margin", place: REGION.place, versionTag });
        const now = shownShape.parse(await jsonBody(both));
        expect([both.status, now]).toEqual([200, { ...region, name: "Margin", updatedAt: now.updatedAt }]);
        const broken = { ...REGION.place, corners: CORNERS.slice(0, 2) };
        for (const body of [{}, { place: broken, versionTag }, { place }, { versionTag }]) {
            expect([body, await refusal(await change(path, region.id, body))]).toEqual([body, [400, "validation_error"]]);
        }
        const cells = await change(path, region.id, { place: { kind: "cells", map: "umap", corners: CORNERS }, versionTag: null });
        expect([cells.status, await errorBody(cells)]).toMatchObject([
            400,
            { error: "validation_error", details: { fieldErrors: { place: ["The kind cannot change."] } } },
        ]);
        expect(await regionsOf(path)).toEqual([now]);
    });

    test("a change and a delete take the path of the file in the query, as the apps send it", async () => {
        const path = file(folder, "a.png");
        const region = await added(path);
        const query = `/${region.id}?path=${encodeURIComponent(path)}`;
        expect((await call("PATCH", p1, query, { name: "Margin", updatedAt: region.updatedAt })).status).toBe(200);
        expect((await call("DELETE", p1, query)).status).toBe(204);
        expect(await regionsOf(path)).toEqual([]);
    });

    test("a delete gives 204, also a second time", async () => {
        const path = file(folder, "a.png");
        const region = await added(path);
        for (let i = 0; i < 2; i++) expect((await call("DELETE", p1, `/${region.id}`)).status).toBe(204);
        expect(await regionsOf(path)).toEqual([]);
    });

    test("a region of another project is gone to each route (scenario: A region of another project)", async () => {
        const path = file(home, ".inflexa", "analyses", "b1", "plot.png");
        const theirs = await added(path, p2);
        expect(await regionsOf(path)).toEqual([]);
        expect(await refusal(await call("PATCH", p1, `/${theirs.id}`, { name: "Mine", updatedAt: theirs.updatedAt }))).toEqual([404, "not_found"]);
        expect((await call("DELETE", p1, `/${theirs.id}`)).status).toBe(204);
        expect(await regionsOf(path, p2)).toEqual([theirs]);
    });

    test("the person of the local app shows on no region, also of an agent", async () => {
        const path = file(folder, "a.png");
        await added(path);
        stored = stored.map((row) => ({ ...row, region: { ...row.region, author: "local", byAgent: true } }));
        expect(await regionsOf(path)).toMatchObject([{ author: null, byAgent: true }]);
    });

    test("each route gives 503 while the runtime is not ready", async () => {
        app = new Hono().route(
            "/projects/:projectId/files/regions",
            fileRegionRoutes(idleBoot<{ pool: typeof pool; reads: typeof pool }>(), { ...store, sourcesDir: home }),
        );
        for (const response of [
            await call("GET", p1, "?path=/a"),
            await add("/a"),
            await call("PATCH", p1, "/x", { name: "a" }),
            await call("DELETE", p1, "/x"),
        ]) {
            expect(await refusal(response)).toEqual([503, "unavailable"]);
        }
    });

    test("an unknown project gives 404 from each route", async () => {
        for (const response of [
            await call("GET", "gone", "?path=/a"),
            await add("/a", "gone"),
            await call("PATCH", "gone", "/x", { name: "a" }),
            await call("DELETE", "gone", "/x"),
        ]) {
            expect(await refusal(response)).toEqual([404, "not_found"]);
        }
    });
});
