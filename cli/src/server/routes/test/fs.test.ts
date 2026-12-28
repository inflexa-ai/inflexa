import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ArtifactOrigin, Dataset } from "@inflexa-ai/harness";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import { err, errAsync, ok, okAsync } from "neverthrow";
import { z } from "zod";

import type { ApiError } from "../../../api/common.ts";
import { addPin, deleteAnalysis, insertAnchor, recordAnalysisActivity, recordRecentFile } from "../../../db/primary_mutation.ts";
import { db } from "../../../db/primary.ts";
import { entryDetails } from "../../../lib/folder_listing.ts";
import { subsequenceScore } from "../../../lib/fuzzy.ts";
import type { LockOutcome } from "../../../lib/lock.ts";
import { asStr256 } from "../../../lib/types.ts";
import { invalidateWorkspaceRoot, workspaceRootForAnalysisId } from "../../../modules/analysis/output.ts";
import { writeMarker } from "../../../modules/anchor/marker.ts";
import { DEFAULT_SEARCH_LIMITS, spawnWalkChildWith, type SearchIndexCache, type SearchLimits, type WalkSpawner } from "../../../modules/fs/search_index.ts";
import { readFolderEntries } from "../../../modules/fs/walk_child.ts";
import { attachTestSource, freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { SPEC_FILE_TYPES } from "../../../test_support/file_types.ts";
import { idleBoot } from "../../../test_support/server.ts";
import { inProcessSpawner } from "../../../test_support/walk_spawner.ts";
import type { ServerBoot } from "../../boot.ts";
import type { PoolRuntime } from "../../http.ts";
import { DEFAULT_FS_ROUTE_OPTS, fsRoutes, type FsRouteOpts } from "../fs.ts";
import { readRuntime } from "../../../test_support/fake_pool.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { present } from "../../../lib/present.ts";

// The routes alone, with no app and no bearer check: `app.test.ts` covers those. A test reads a body as `unknown`.
// It asserts the body with `toEqual` or `toHaveProperty`, or it parses a schema below that names only the fields that
// the test computes on. The schemas are loose, thus each other field stays on the parsed value.
const maybe = z.json().optional();
const entryBody = z.looseObject({
    name: z.string(),
    path: z.string(),
    type: maybe,
    kind: maybe,
    language: maybe,
    hidden: maybe,
    mode: maybe,
    modifiedAt: z.string().nullish(),
    itemCount: maybe,
    isSource: maybe,
    origin: maybe,
    dataset: maybe,
});
const folderListBody = z.looseObject({ entries: z.array(entryBody), folder: z.looseObject({ path: z.string(), readable: maybe }), total: z.number() });
const searchResultBody = z.looseObject({ truncated: z.boolean(), hits: z.array(z.looseObject({ subpath: z.string(), entry: entryBody })) });
const pinBody = z.looseObject({ id: z.string(), path: z.string() });
const pinListBody = z.looseObject({ pins: z.array(pinBody) });
const recentsBody = z.looseObject({ entries: z.array(entryBody) });
const placeItemBody = z.union([
    z.looseObject({ kind: z.literal("sources"), label: z.string(), count: z.number(), entries: z.array(entryBody) }),
    z.looseObject({
        kind: z.enum(["workspace", "run", "step", "home", "desktop", "documents", "downloads", "analysis", "drive", "pin"]),
        label: z.string(),
        path: z.string(),
    }),
]);
const tableHead = z.looseObject({ kind: z.literal("table"), text: z.string() });
const folderNames = z.looseObject({ kind: z.literal("folder"), names: z.array(z.looseObject({ name: z.string() })) });
const placesBody = z.looseObject({ sections: z.array(z.looseObject({ id: z.string(), items: z.array(placeItemBody) })) });

/** The pool of the booted runtime of a route test. The route only passes it to the injected reads, thus a stand-in that rejects each query is enough. */
const standInPool: Querier = { query: () => Promise.reject(new Error("the route must not query the pool")) };
const routes = fsRoutes(idleBoot());

let root = "";
const searchCaches: SearchIndexCache[] = [];

/**
 * Routes whose search cache the cleanup stops, thus no walk and no TTL timer outlives its test. The walk runs in the test
 * process unless the test gives its own spawner.
 */
function searchRoutes(boot: ServerBoot<PoolRuntime>, opts: Partial<FsRouteOpts> = {}): ReturnType<typeof fsRoutes> {
    return fsRoutes(boot, {
        ...DEFAULT_FS_ROUTE_OPTS,
        spawnWalk: inProcessSpawner().spawn,
        ...opts,
        onSearchCache: (cache) => searchCaches.push(cache),
    });
}

function searchLimits(limits: Partial<SearchLimits>): SearchLimits {
    return { ...DEFAULT_SEARCH_LIMITS, ...limits };
}

async function searchBody(app: ReturnType<typeof fsRoutes>, path: string, query: string): Promise<z.infer<typeof searchResultBody>> {
    const response = await app.request(`/search?path=${encodeURIComponent(path)}${query}`);
    expect(response.status).toBe(200);
    return searchResultBody.parse(await jsonBody(response));
}

beforeEach(() => {
    // realpath so path assertions match the canonical paths of the listing (macOS /var -> /private/var).
    root = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-fs-routes-")));
});

afterEach(() => {
    for (const cache of searchCaches.splice(0)) cache.stop();
    rmSync(root, { recursive: true, force: true });
});

function list(path: string, query = ""): Promise<Response> {
    return Promise.resolve(routes.request(`/list?path=${encodeURIComponent(path)}${query}`));
}

async function listBody(path: string, query = ""): Promise<z.infer<typeof folderListBody>> {
    const response = await list(path, query);
    expect(response.status).toBe(200);
    return folderListBody.parse(await jsonBody(response));
}

/** The standard folder of the sort scenarios: the folder `beta`, the files `alpha.txt` and `Zeta.txt`, and the file `.env`. */
function seedSortFolder(): void {
    mkdirSync(join(root, "beta"));
    writeFileSync(join(root, "alpha.txt"), "12345");
    writeFileSync(join(root, "Zeta.txt"), "x");
    writeFileSync(join(root, ".env"), "x");
}

describe("GET /api/v1/fs/home", () => {
    test("gives the canonical home folder of the server user", async () => {
        const response = await routes.request("/home");
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ path: realpathSync(homedir()) });
    });

    test("gives the real path of a home folder behind a link", async () => {
        const real = join(root, "real-home");
        mkdirSync(real);
        symlinkSync(real, join(root, "home-link"));
        const linked = fsRoutes(idleBoot(), { ...DEFAULT_FS_ROUTE_OPTS, homedir: () => join(root, "home-link") });
        const response = await linked.request("/home");
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ path: real });
    });

    test("gives the home path as the operating system gives it when the server cannot resolve it", async () => {
        const missing = join(root, "no-such-home");
        const missingHome = fsRoutes(idleBoot(), { ...DEFAULT_FS_ROUTE_OPTS, homedir: () => missing });
        const response = await missingHome.request("/home");
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ path: missing });
    });
});

describe("the analysis guard of the fs routes", () => {
    let acquired: string[] = [];
    let outcome: LockOutcome = { acquired: true };
    let guarded = fsRoutes(idleBoot());

    beforeEach(() => {
        freshDb();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: root, markerWritten: false, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "a1", createdAt: 1, updatedAt: 1, name: asStr256("Study"), slug: "study", anchorId: "A1", projectId: "p1" });
        acquired = [];
        outcome = { acquired: true };
        guarded = fsRoutes(idleBoot(), {
            ...DEFAULT_FS_ROUTE_OPTS,
            acquireLock: (analysisId) => {
                acquired.push(analysisId);
                return outcome;
            },
        });
    });

    function guardedList(analysisId: string): Promise<Response> {
        return Promise.resolve(guarded.request(`/list?path=${encodeURIComponent(root)}&analysisId=${encodeURIComponent(analysisId)}`));
    }

    test("404 `not_found` for an unknown analysis on /list, with no lock call", async () => {
        const response = await guardedList("nope");
        expect(response.status).toBe(404);
        const body = await errorBody(response);
        expect(body.error).toBe("not_found");
        expect(body.message).toContain("nope");
        expect(acquired).toEqual([]);
    });

    test("404 `not_found` for an unknown analysis on /home", async () => {
        const response = await guarded.request("/home?analysisId=nope");
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
    });

    test("409 `locked` with the pid of the holder from a different live process", async () => {
        outcome = { acquired: false, holderPid: 4242 };
        const response = await guardedList("a1");
        expect(response.status).toBe(409);
        const body = await errorBody(response);
        expect(body.error).toBe("locked");
        expect(body.details).toEqual({ holderPid: 4242 });
        expect(acquired).toEqual(["a1"]);
    });

    test("takes no lock for an absent or an empty analysis id", async () => {
        expect((await guarded.request(`/list?path=${encodeURIComponent(root)}`)).status).toBe(200);
        expect((await guardedList("")).status).toBe(200);
        expect(acquired).toEqual([]);
    });

    test("takes one lock for a known analysis", async () => {
        const response = await guardedList("a1");
        expect(response.status).toBe(200);
        expect(acquired).toEqual(["a1"]);
    });

    test("404 `not_found` for an unknown analysis on /search, with no lock call and no folder read", async () => {
        const read: string[] = [];
        // The cache reads the clock at each search, thus a clock with no read shows that no search, and no walk, started.
        let clockReads = 0;
        const counted = searchRoutes(idleBoot(), {
            now: () => {
                clockReads += 1;
                return Date.now();
            },
            acquireLock: (analysisId) => {
                acquired.push(analysisId);
                return outcome;
            },
            entryDetails: (entry, identity) => {
                read.push(entry.path);
                return entryDetails(entry, identity);
            },
        });
        writeFileSync(join(root, "a.csv"), "x");
        const response = await counted.request(`/search?path=${encodeURIComponent(root)}&q=a&analysisId=nope`);
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
        expect(acquired).toEqual([]);
        expect(read).toEqual([]);
        expect(clockReads).toBe(0);
    });

    test("404 `not_found` for an unknown analysis on /preview, with no lock call", async () => {
        const response = await guarded.request(`/preview?path=${encodeURIComponent(root)}&analysisId=nope`);
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
        expect(acquired).toEqual([]);
    });
});

describe("GET /api/v1/fs/list", () => {
    test("lists the folders first, then the files in case-insensitive order, and hides the dot-entries", async () => {
        seedSortFolder();
        const body = await listBody(root);
        expect(body.entries.map((e) => e.name)).toEqual(["beta", "alpha.txt", "Zeta.txt"]);
        expect(body).toMatchObject({ total: 3, page: 0, perPage: 100, hasMore: false });
        expect(body.folder.path).toBe(root);

        const [beta, alpha] = body.entries;
        expect(beta).toMatchObject({ type: "folder", kind: null, size: null, link: null, hidden: false, path: join(root, "beta") });
        expect(alpha).toMatchObject({ type: "file", kind: "doc", size: 5, readable: true, link: null, hidden: false });
        expect(typeof alpha?.mode).toBe("number");
        expect(new Date(alpha?.modifiedAt ?? "").toISOString()).toBe(alpha?.modifiedAt ?? "");
    });

    test("shows the hidden entries on request", async () => {
        seedSortFolder();
        const body = await listBody(root, "&hidden=true");
        expect(body.entries.map((e) => [e.name, e.hidden])).toEqual([
            ["beta", false],
            [".env", true],
            ["alpha.txt", false],
            ["Zeta.txt", false],
        ]);
        expect(body.total).toBe(4);
    });

    test("gives the stored target and the target kind of a link, and sorts the links after the folders", async () => {
        mkdirSync(join(root, "real"));
        mkdirSync(join(root, "z-folder"));
        symlinkSync("real", join(root, "data"));
        symlinkSync(join(root, "missing"), join(root, "gone"));
        const body = await listBody(root);
        expect(body.entries.map((e) => e.name)).toEqual(["real", "z-folder", "data", "gone"]);
        const [, , data, gone] = body.entries;
        expect(data).toMatchObject({ type: "symlink", kind: null, size: null, link: { target: "real", broken: false, targetKind: "folder" } });
        expect(gone).toEqual({
            name: "gone",
            path: join(root, "gone"),
            type: "symlink",
            kind: null,
            language: "text",
            link: { target: join(root, "missing"), broken: true, targetKind: null },
            size: null,
            modifiedAt: null,
            mode: null,
            readable: null,
            writable: null,
            hidden: false,
            itemCount: null,
            isSource: false,
            origin: null,
            dataset: null,
        });
    });

    test("pages a large folder", async () => {
        for (let i = 0; i < 250; i += 1) writeFileSync(join(root, `f${String(i).padStart(3, "0")}.txt`), "x");
        const body = await listBody(root, "&page=1&perPage=100");
        expect(body.entries.map((e) => e.name)).toEqual(Array.from({ length: 100 }, (_, i) => `f${String(i + 100).padStart(3, "0")}.txt`));
        expect(body).toMatchObject({ total: 250, page: 1, perPage: 100, hasMore: true });
    });

    test("reads the facts of the entries of the returned page only", async () => {
        for (let i = 0; i < 250; i += 1) writeFileSync(join(root, `f${String(i).padStart(3, "0")}.txt`), "x");
        const read: string[] = [];
        const counted = fsRoutes(idleBoot(), {
            ...DEFAULT_FS_ROUTE_OPTS,
            entryDetails: (entry, identity) => {
                read.push(entry.name);
                return entryDetails(entry, identity);
            },
        });
        const response = await counted.request(`/list?path=${encodeURIComponent(root)}&page=2&perPage=100`);
        expect(await jsonBody(response)).toHaveProperty(["entries", "length"], 50);
        expect(read).toHaveLength(50);
        expect(read[0]).toBe("f200.txt");
    });

    test("a read that does not end stops only its own request", async () => {
        writeFileSync(join(root, "f.txt"), "x");
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const hung = fsRoutes(idleBoot(), {
            ...DEFAULT_FS_ROUTE_OPTS,
            entryDetails: async (entry, identity) => {
                await held;
                return entryDetails(entry, identity);
            },
        });
        const pending = Promise.resolve(hung.request(`/list?path=${encodeURIComponent(root)}`));
        const home = await hung.request("/home");
        expect(home.status).toBe(200);

        release();
        expect((await pending).status).toBe(200);
    });

    test("gives the canonical path of a folder reached through a link", async () => {
        const real = join(root, "real");
        mkdirSync(real);
        writeFileSync(join(real, "f.txt"), "x");
        symlinkSync(real, join(root, "l"));
        const body = await listBody(join(root, "l"));
        expect(body.folder.path).toBe(real);
        expect(body.entries[0]?.path).toBe(join(real, "f.txt"));
        expect(body.folder.readable).toBe(true);
    });

    test("removes a `..` segment of the path as text", async () => {
        mkdirSync(join(root, "a"));
        mkdirSync(join(root, "b"));
        const body = await listBody(join(root, "a", "..", "b"));
        expect(body.folder.path).toBe(join(root, "b"));
    });

    test("gives the kind of each file from the kind map, and null for an unknown name", async () => {
        for (const name of ["a.csv", "b.png", "c.py", "d.log", "e.json", "f.md", "g.unknown", "README"]) writeFileSync(join(root, name), "x");
        const body = await listBody(root);
        expect(body.entries.map((e) => [e.name, e.kind])).toEqual([
            ["a.csv", "table"],
            ["b.png", "figure"],
            ["c.py", "code"],
            ["d.log", "log"],
            ["e.json", "data"],
            ["f.md", "doc"],
            ["g.unknown", null],
            ["README", null],
        ]);
    });

    test("gives the kind and the language of each key of the map, and null and text for a name that the map does not know", async () => {
        const expected = [...SPEC_FILE_TYPES, ["g.unknown", null, "text"] as const];
        for (const [name] of expected) writeFileSync(join(root, name), "x");
        const body = await listBody(root, "&hidden=true&perPage=200");
        const byName = new Map(body.entries.map((entry) => [entry.name, [entry.kind, entry.language]] as const));
        for (const [name, kind, language] of expected) expect([name, ...(byName.get(name) ?? [])]).toEqual([name, kind, language]);
    });

    test("gives the language null for a folder and for a link to a folder", async () => {
        mkdirSync(join(root, "sub.py"));
        symlinkSync(join(root, "sub.py"), join(root, "link.py"));
        const body = await listBody(root);
        expect(body.entries.map((e) => [e.name, e.kind, e.language])).toEqual([
            ["sub.py", null, null],
            ["link.py", null, null],
        ]);
    });

    test("gives the item count of a folder and of a link to a folder, and null for a file", async () => {
        mkdirSync(join(root, "sub"));
        writeFileSync(join(root, "sub", "a.csv"), "x");
        writeFileSync(join(root, "sub", ".hidden"), "x");
        writeFileSync(join(root, "b.csv"), "x");
        symlinkSync("sub", join(root, "link"));
        symlinkSync(join(root, "b.csv"), join(root, "filelink"));

        const count = (body: z.infer<typeof folderListBody>, name: string): unknown => body.entries.find((e) => e.name === name)?.itemCount;
        const shown = await listBody(root);
        expect(count(shown, "sub")).toBe(1);
        expect(count(shown, "link")).toBe(1);
        expect(count(shown, "b.csv")).toBeNull();
        expect(count(shown, "filelink")).toBeNull();

        const withHidden = await listBody(root, "&hidden=true");
        expect(count(withHidden, "sub")).toBe(2);
        // The count of a folder equals the `total` of a list of that folder with the same `hidden` value.
        expect((await listBody(join(root, "sub"), "&hidden=true")).total).toBe(2);
        expect((await listBody(join(root, "sub"))).total).toBe(1);
    });

    test.skipIf(process.getuid?.() === 0)("keeps a folder that the server cannot read in the list with a null item count", async () => {
        const locked = join(root, "locked");
        mkdirSync(locked);
        chmodSync(locked, 0o000);
        try {
            const body = await listBody(root);
            expect(body.entries[0]).toMatchObject({ name: "locked", type: "folder", itemCount: null });
        } finally {
            chmodSync(locked, 0o755);
        }
    });

    test("reads the facts in a queue of fixed width", async () => {
        for (let i = 0; i < 60; i += 1) writeFileSync(join(root, `f${String(i).padStart(2, "0")}.txt`), "x");
        let inFlight = 0;
        let peak = 0;
        const measured = fsRoutes(idleBoot(), {
            ...DEFAULT_FS_ROUTE_OPTS,
            entryDetails: async (entry, identity) => {
                inFlight += 1;
                peak = Math.max(peak, inFlight);
                await Bun.sleep(2);
                inFlight -= 1;
                return entryDetails(entry, identity);
            },
        });
        const response = await measured.request(`/list?path=${encodeURIComponent(root)}`);
        expect(response.status).toBe(200);
        expect(peak).toBeGreaterThan(1);
        expect(peak).toBeLessThanOrEqual(16);
    });

    test("lists the root of the disk, with no entry that carries the content of a file", async () => {
        const body = await listBody("/");
        expect(body.folder.path).toBe("/");
        for (const entry of body.entries) {
            expect(Object.keys(entry).sort()).toEqual([
                "dataset",
                "hidden",
                "isSource",
                "itemCount",
                "kind",
                "language",
                "link",
                "mode",
                "modifiedAt",
                "name",
                "origin",
                "path",
                "readable",
                "size",
                "type",
                "writable",
            ]);
        }
    });
});

describe("GET /api/v1/fs/list namePrefix", () => {
    function seedPrefixFolder(): void {
        for (const name of ["Counts.csv", "counts-raw.csv", "meta.json", ".counts"]) writeFileSync(join(root, name), "x");
    }

    test("selects the entries whose name starts with the prefix, with no regard to case", async () => {
        seedPrefixFolder();
        const body = await listBody(root, "&namePrefix=cou");
        expect(body.entries.map((e) => e.name)).toEqual(["counts-raw.csv", "Counts.csv"]);
        expect(body.total).toBe(2);
    });

    test("gives a hidden entry only for a prefix that starts with a dot", async () => {
        seedPrefixFolder();
        const body = await listBody(root, "&namePrefix=.c");
        expect(body.entries.map((e) => e.name)).toEqual([".counts"]);
        expect(body.total).toBe(1);
    });

    test("does not let `hidden` change which entries a prefix selects", async () => {
        seedPrefixFolder();
        expect((await listBody(root, "&namePrefix=cou&hidden=true")).entries.map((e) => e.name)).toEqual(["counts-raw.csv", "Counts.csv"]);
        expect((await listBody(root, "&namePrefix=.c&hidden=false")).entries.map((e) => e.name)).toEqual([".counts"]);
    });

    test("treats an empty prefix as no prefix, and keeps the hidden rule of the request", async () => {
        seedPrefixFolder();
        const hiddenOff = await listBody(root, "&namePrefix=");
        expect(hiddenOff.entries.map((e) => e.name)).toEqual(["counts-raw.csv", "Counts.csv", "meta.json"]);
        expect(hiddenOff.total).toBe(3);
        expect((await listBody(root, "&namePrefix=&hidden=true")).total).toBe(4);
    });

    test("counts the total after the prefix filter and pages over the selected entries", async () => {
        for (let i = 0; i < 30; i += 1) writeFileSync(join(root, `a${String(i).padStart(2, "0")}.txt`), "x");
        for (let i = 0; i < 5; i += 1) writeFileSync(join(root, `b${i}.txt`), "x");
        const body = await listBody(root, "&namePrefix=A&page=1&perPage=10");
        expect(body).toMatchObject({ total: 30, page: 1, perPage: 10, hasMore: true });
        expect(body.entries.map((e) => e.name)).toEqual(Array.from({ length: 10 }, (_, i) => `a${String(i + 10).padStart(2, "0")}.txt`));
    });

    test("gives an empty page for a prefix that no name has", async () => {
        seedPrefixFolder();
        expect(await listBody(root, "&namePrefix=zzz")).toMatchObject({ entries: [], total: 0, hasMore: false });
    });
});

describe("GET /api/v1/fs/list isSource and origin", () => {
    const identity = { version: "0.0.0-test", apiVersion: 1, startedAt: "2026-10-02T00:00:00.000Z" } as const;
    const runtime = readRuntime(standInPool);
    const readyBoot: ServerBoot<PoolRuntime> = {
        state: () => ({ ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "m" } }),
        runtime: () => runtime,
        start: () => Promise.resolve(),
    };

    type OriginCall = { analysisId: string; paths: readonly string[] };
    let home = "";
    let outside = "";
    let workspace = "";
    let calls: OriginCall[] = [];
    let rows: ArtifactOrigin[] = [];
    let failing = false;

    function listWith(boot: ServerBoot<PoolRuntime>): ReturnType<typeof fsRoutes> {
        return fsRoutes(boot, {
            ...DEFAULT_FS_ROUTE_OPTS,
            acquireLock: () => ({ acquired: true }),
            artifactOrigins: (_pool, analysisId, paths): ReturnType<FsRouteOpts["artifactOrigins"]> => {
                calls.push({ analysisId, paths });
                return failing ? errAsync({ type: "query_failed", op: "test", cause: "down" }) : okAsync(rows);
            },
        });
    }

    async function listAs(boot: ServerBoot<PoolRuntime>, path: string, query: string): Promise<z.infer<typeof folderListBody>> {
        const response = await listWith(boot).request(`/list?path=${encodeURIComponent(path)}${query}`);
        expect(response.status).toBe(200);
        return folderListBody.parse(await jsonBody(response));
    }

    beforeEach(async () => {
        freshDb();
        // The workspace-root memo is process state that outlives freshDb().
        invalidateWorkspaceRoot();
        calls = [];
        rows = [];
        failing = false;
        // realpath so the paths match the canonical paths of the route (macOS /var -> /private/var).
        home = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-fs-analysis-")));
        outside = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-fs-outside-")));
        (await writeMarker(home, "A1"))._unsafeUnwrap();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "a1", createdAt: 1, updatedAt: 1, name: asStr256("Study"), slug: "study", anchorId: "A1", projectId: "p1" });
        workspace = (await workspaceRootForAnalysisId("a1"))._unsafeUnwrap();
    });

    afterEach(() => {
        invalidateWorkspaceRoot();
        rmSync(home, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
    });

    function declareSource(path: string, isDir: boolean): void {
        attachTestSource("a1", path, isDir);
    }

    function seedOutput(): string {
        const output = join(workspace, "runs", "r1", "s1", "output");
        mkdirSync(output, { recursive: true });
        writeFileSync(join(output, "de.csv"), "x");
        writeFileSync(join(output, "other.csv"), "x");
        return output;
    }

    test("gives isSource false and origin null for each entry without an analysis id (scenario: No analysis)", async () => {
        const output = seedOutput();
        declareSource(output, true);
        rows = [{ path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1", size: 1 }];
        const body = await listAs(readyBoot, output, "");
        expect(body.entries.map((e) => [e.name, e.isSource, e.origin])).toEqual([
            ["de.csv", false, null],
            ["other.csv", false, null],
        ]);
        expect(calls).toEqual([]);
    });

    test("marks an entry that is a folder source, with a boundary-safe test (scenario: A declared input folder)", async () => {
        mkdirSync(join(outside, "study"));
        mkdirSync(join(outside, "study-old"));
        writeFileSync(join(outside, "study", "counts.csv"), "x");
        declareSource(join(outside, "study"), true);

        const parent = await listAs(readyBoot, outside, "&analysisId=a1");
        expect(parent.entries.map((e) => [e.name, e.isSource])).toEqual([
            ["study", true],
            ["study-old", false],
        ]);
        const inside = await listAs(readyBoot, join(outside, "study"), "&analysisId=a1");
        expect(inside.entries.map((e) => [e.name, e.isSource])).toEqual([["counts.csv", true]]);
    });

    test("marks no result of an analysis whose workspace is in its folder source (scenario: A workspace inside a folder item)", async () => {
        seedOutput();
        writeFileSync(join(home, "counts.csv"), "x");
        declareSource(home, true);

        const parent = await listAs(readyBoot, home, "&analysisId=a1");
        expect(parent.entries.map((e) => [e.name, e.isSource])).toEqual([["counts.csv", true]]);
        const inside = await listAs(readyBoot, workspace, "&analysisId=a1");
        expect(inside.entries.map((e) => [e.name, e.isSource])).toEqual([["runs", false]]);
    });

    test("marks the metadata file of a Zarr store of a folder source, and no other hidden entry", async () => {
        mkdirSync(join(outside, "cells.zarr", ".cache"), { recursive: true });
        mkdirSync(join(outside, "cells.zarr", ".zgroup"));
        writeFileSync(join(outside, "cells.zarr", ".zattrs"), "{}");
        declareSource(outside, true);
        const body = await listAs(readyBoot, join(outside, "cells.zarr"), "&analysisId=a1&hidden=true");
        expect(body.entries.map((e) => [e.name, e.isSource]).sort()).toEqual([
            [".cache", false],
            [".zattrs", true],
            [".zgroup", false],
        ]);
    });

    test("marks an entry that is a file source", async () => {
        writeFileSync(join(outside, "counts.csv"), "x");
        writeFileSync(join(outside, "other.csv"), "x");
        declareSource(join(outside, "counts.csv"), false);
        const body = await listAs(readyBoot, outside, "&analysisId=a1");
        expect(body.entries.map((e) => [e.name, e.isSource])).toEqual([
            ["counts.csv", true],
            ["other.csv", false],
        ]);
    });

    test("marks only the path of a file source, and not a sibling or a path inside it", async () => {
        mkdirSync(join(outside, "sub"));
        writeFileSync(join(outside, "sub", "x.csv"), "x");
        writeFileSync(join(outside, "sub.bak"), "x");
        // The row says file while the disk holds a folder: a file source never marks a path inside it.
        declareSource(join(outside, "sub"), false);

        const parent = await listAs(readyBoot, outside, "&analysisId=a1");
        expect(parent.entries.map((e) => [e.name, e.isSource])).toEqual([
            ["sub", true],
            ["sub.bak", false],
        ]);
        const inside = await listAs(readyBoot, join(outside, "sub"), "&analysisId=a1");
        expect(inside.entries.map((e) => [e.name, e.isSource])).toEqual([["x.csv", false]]);
    });

    test("gives the kind and the item count of each entry with an analysis id as without one", async () => {
        mkdirSync(join(outside, "sub"));
        writeFileSync(join(outside, "sub", "a.csv"), "x");
        writeFileSync(join(outside, "sub", "b.csv"), "x");
        writeFileSync(join(outside, "plot.png"), "x");
        symlinkSync("sub", join(outside, "link"));

        const without = await listAs(readyBoot, outside, "");
        const withAnalysis = await listAs(readyBoot, outside, "&analysisId=a1");
        const facts = (body: z.infer<typeof folderListBody>): unknown[][] => body.entries.map((e) => [e.name, e.kind, e.itemCount]);
        expect(facts(withAnalysis)).toEqual([
            ["sub", null, 2],
            ["link", null, 2],
            ["plot.png", "figure", null],
        ]);
        expect(facts(without)).toEqual(facts(withAnalysis));
    });

    test("500 `internal_error` when the read of the items of the project fails, with no ledger read", async () => {
        writeFileSync(join(outside, "a.csv"), "x");
        db()._unsafeUnwrap().run("ALTER TABLE sources RENAME TO sources_unreadable");
        const response = await listWith(readyBoot).request(`/list?path=${encodeURIComponent(outside)}&analysisId=a1`);
        expect(response.status).toBe(500);
        expect(await errorBody(response)).toHaveProperty("error", "internal_error");
        expect(calls).toEqual([]);
    });

    test("500 `internal_error` when the read of the anchor for the workspace folder fails, with no ledger read", async () => {
        db()._unsafeUnwrap().run("ALTER TABLE anchors RENAME TO anchors_unreadable");
        const response = await listWith(readyBoot).request(`/list?path=${encodeURIComponent(outside)}&analysisId=a1`);
        expect(response.status).toBe(500);
        expect(await errorBody(response)).toHaveProperty("error", "internal_error");
        expect(calls).toEqual([]);
    });

    test("gives the step that wrote a file, and null for a file with no ledger row", async () => {
        const output = seedOutput();
        rows = [{ path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1", size: 1 }];
        const body = await listAs(readyBoot, output, "&analysisId=a1");
        expect(body.entries.map((e) => [e.name, e.origin])).toEqual([
            ["de.csv", { runId: "r1", stepId: "s1" }],
            ["other.csv", null],
        ]);
    });

    test("gives a null origin for a ledger row that has no run or no step", async () => {
        const output = seedOutput();
        rows = [
            { path: "runs/r1/s1/output/de.csv", runId: null, stepId: null, size: 1 },
            { path: "runs/r1/s1/output/other.csv", runId: "r1", stepId: null, size: 1 },
        ];
        const body = await listAs(readyBoot, output, "&analysisId=a1");
        expect(body.entries.map((e) => e.origin)).toEqual([null, null]);
    });

    test("sends one ledger read for a page, with the relative paths of the page", async () => {
        const output = join(workspace, "big");
        mkdirSync(output, { recursive: true });
        for (let i = 0; i < 150; i += 1) writeFileSync(join(output, `f${String(i).padStart(3, "0")}.txt`), "x");
        await listAs(readyBoot, output, "&analysisId=a1&perPage=100");
        expect(calls).toHaveLength(1);
        expect(calls[0]?.analysisId).toBe("a1");
        expect(calls[0]?.paths).toEqual(Array.from({ length: 100 }, (_, i) => `big/f${String(i).padStart(3, "0")}.txt`));
    });

    test("sends one ledger read for the hits of a search, and gives the origin of each hit", async () => {
        mkdirSync(join(workspace, "out"), { recursive: true });
        for (let i = 0; i < 5; i += 1) writeFileSync(join(workspace, "out", `hit${i}.csv`), "x");
        for (let i = 0; i < 20; i += 1) writeFileSync(join(workspace, `other${i}.txt`), "x");
        rows = [{ path: "out/hit0.csv", runId: "r1", stepId: "s1", size: 1 }];
        const app = searchRoutes(readyBoot, {
            acquireLock: () => ({ acquired: true }),
            artifactOrigins: (_pool, analysisId, paths): ReturnType<FsRouteOpts["artifactOrigins"]> => {
                calls.push({ analysisId, paths });
                return okAsync(rows);
            },
        });
        const body = await searchBody(app, workspace, "&q=hit.csv&analysisId=a1");
        expect(body.hits).toHaveLength(5);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.analysisId).toBe("a1");
        expect([...(calls[0]?.paths ?? [])].sort()).toEqual(Array.from({ length: 5 }, (_, i) => `out/hit${i}.csv`));
        expect(body.hits.map((hit) => [hit.entry.name, hit.entry.origin])).toEqual([
            ["hit0.csv", { runId: "r1", stepId: "s1" }],
            ["hit1.csv", null],
            ["hit2.csv", null],
            ["hit3.csv", null],
            ["hit4.csv", null],
        ]);
    });

    test("gives the dataset of a folder of a source and of a step, from the items of each owner", async () => {
        const store = { kind: "zarr", files: 501, sizeBytes: 9000, otherFiles: false } as const;
        const matrix = { kind: "10x", files: 3, sizeBytes: 45, otherFiles: true } as const;
        const known: Record<string, ReadonlyMap<string, Dataset>> = {
            analysis: new Map([["runs/r1/s1/output/cells.zarr", store]]),
            index_root: new Map([[`${basename(outside)}/s1`, matrix]]),
        };
        const asked: { owner: string; paths: readonly string[] }[] = [];
        const app = (boot: ServerBoot<PoolRuntime>): ReturnType<typeof fsRoutes> =>
            fsRoutes(boot, {
                ...DEFAULT_FS_ROUTE_OPTS,
                acquireLock: () => ({ acquired: true }),
                artifactOrigins: () => okAsync([]),
                datasets: (_pool, owner, paths) => {
                    asked.push({ owner: owner.kind, paths });
                    return okAsync(known[owner.kind] ?? new Map());
                },
            });
        const datasetsOf = async (boot: ServerBoot<PoolRuntime>, path: string, query = "&analysisId=a1"): Promise<unknown[][]> => {
            const response = await app(boot).request(`/list?path=${encodeURIComponent(path)}${query}`);
            return folderListBody.parse(await jsonBody(response)).entries.map((e) => [e.name, e.dataset]);
        };
        mkdirSync(join(outside, "s1"));
        mkdirSync(join(outside, "raw"));
        writeFileSync(join(outside, "meta.csv"), "x");
        declareSource(outside, true);
        const output = seedOutput();
        mkdirSync(join(output, "cells.zarr"));

        expect(await datasetsOf(readyBoot, outside)).toEqual([
            ["raw", null],
            ["s1", matrix],
            ["meta.csv", null],
        ]);
        expect(await datasetsOf(readyBoot, output)).toEqual([
            ["cells.zarr", store],
            ["de.csv", null],
            ["other.csv", null],
        ]);
        expect(asked).toEqual([
            { owner: "index_root", paths: [`${basename(outside)}/raw`, `${basename(outside)}/s1`] },
            { owner: "analysis", paths: ["runs/r1/s1/output/cells.zarr"] },
        ]);

        expect(await datasetsOf(idleBoot(), output)).toEqual([
            ["cells.zarr", null],
            ["de.csv", null],
            ["other.csv", null],
        ]);
        expect(await datasetsOf(readyBoot, output, "")).toEqual([
            ["cells.zarr", null],
            ["de.csv", null],
            ["other.csv", null],
        ]);
        expect(asked).toHaveLength(2);
    });

    test("sends no ledger read for a folder outside the workspace, and gives null origins", async () => {
        writeFileSync(join(outside, "f.csv"), "x");
        const body = await listAs(readyBoot, outside, "&analysisId=a1");
        expect(calls).toEqual([]);
        expect(body.entries.map((e) => e.origin)).toEqual([null]);
    });

    test("gives no origin to the workspace folder itself, and sends no ledger read for it", async () => {
        mkdirSync(workspace, { recursive: true });
        const body = await listAs(readyBoot, dirname(workspace), "&analysisId=a1&hidden=true");
        expect(body.entries.find((e) => e.path === workspace)?.origin).toBeNull();
        expect(calls).toEqual([]);
    });

    test("answers with null origins and sends no ledger read before the runtime boot is ready", async () => {
        const output = seedOutput();
        rows = [{ path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1", size: 1 }];
        const body = await listAs(idleBoot(), output, "&analysisId=a1");
        expect(body.entries.map((e) => e.origin)).toEqual([null, null]);
        expect(calls).toEqual([]);
    });

    test("answers with null origins when the ledger read fails", async () => {
        const output = seedOutput();
        failing = true;
        const body = await listAs(readyBoot, output, "&analysisId=a1");
        expect(calls).toHaveLength(1);
        expect(body.entries.map((e) => e.origin)).toEqual([null, null]);
        expect(body.total).toBe(2);
    });
});

describe("GET /api/v1/fs/list errors", () => {
    async function expectError(response: Response, status: number, code: ApiError["error"]): Promise<ApiError> {
        expect(response.status).toBe(status);
        const body = await errorBody(response);
        expect(body.error).toBe(code);
        return body;
    }

    test("400 `validation_error` for no path", async () => {
        const body = await expectError(await routes.request("/list"), 400, "validation_error");
        expect(body.details).toEqual({ formErrors: [], fieldErrors: { path: ["The path must be absolute."] } });
    });

    test("400 `validation_error` for a relative path", async () => {
        const body = await expectError(await list("data"), 400, "validation_error");
        expect(body.details).toEqual({ formErrors: [], fieldErrors: { path: ["The path must be absolute."] } });
    });

    test("400 `validation_error` for a path that holds a NUL byte", async () => {
        const body = await expectError(await list(`${root}/a\0b`), 400, "validation_error");
        expect(body.details).toEqual({ formErrors: [], fieldErrors: { path: ["The path must be absolute."] } });
    });

    test("400 `validation_error` for a `hidden` value that is not `true` or `false`", async () => {
        const body = await expectError(await list(root, "&hidden=yes"), 400, "validation_error");
        expect(body.details).toEqual({ formErrors: [], fieldErrors: { hidden: ["must be true or false"] } });
    });

    test("404 `not_found` for a folder that does not exist", async () => {
        await expectError(await list(join(root, "missing")), 404, "not_found");
    });

    test("400 `validation_error` for the path of a file", async () => {
        writeFileSync(join(root, "f.txt"), "x");
        const body = await expectError(await list(join(root, "f.txt")), 400, "validation_error");
        expect(body.details).toEqual({ formErrors: [], fieldErrors: { path: ["The path is not a folder."] } });
    });

    test.skipIf(process.getuid?.() === 0)("403 `forbidden` for a folder with mode 000, with the cause", async () => {
        const locked = join(root, "locked");
        mkdirSync(locked);
        chmodSync(locked, 0o000);
        try {
            const body = await expectError(await list(locked), 403, "forbidden");
            expect(body.message).toContain("EACCES");
            expect(body.details).toEqual({ code: "EACCES" });
        } finally {
            chmodSync(locked, 0o755);
        }
    });
});

describe("GET /api/v1/fs/preview", () => {
    function previewWith(opts: Partial<FsRouteOpts>): ReturnType<typeof fsRoutes> {
        return fsRoutes(idleBoot(), { ...DEFAULT_FS_ROUTE_OPTS, ...opts });
    }

    function preview(path: string, app: ReturnType<typeof fsRoutes> = routes): Promise<Response> {
        return Promise.resolve(app.request(`/preview?path=${encodeURIComponent(path)}`));
    }

    async function previewBody(path: string, app: ReturnType<typeof fsRoutes> = routes): Promise<unknown> {
        const response = await preview(path, app);
        expect(response.status).toBe(200);
        return jsonBody(response);
    }

    describe("the members", () => {
        test("gives a table with the full text, the separator, the column count, and the row count", async () => {
            const text = 'gene,"a,b",c\nTP53,1,2\nEGFR,3,4\n';
            writeFileSync(join(root, "counts.csv"), text);
            expect(await previewBody(join(root, "counts.csv"))).toEqual({ kind: "table", text, separator: ",", columnCount: 3, rowCount: 2 });
        });

        test("gives a table from a head that is cut, with the text to its last line end and a null row count", async () => {
            const text = `g\tv\n${"x\t1\n".repeat(20)}`;
            writeFileSync(join(root, "counts.tsv"), text);
            const body = await previewBody(join(root, "counts.tsv"), previewWith({ previewBytes: 32 }));
            expect(body).toMatchObject({ kind: "table", separator: "\t", columnCount: 2, rowCount: null });
            const head = tableHead.parse(body).text;
            expect(head.endsWith("\n")).toBe(true);
            expect(head.length).toBeLessThanOrEqual(32);
            expect(text.startsWith(head)).toBe(true);
        });

        test("chooses the tab when the header holds a tab and a comma", async () => {
            writeFileSync(join(root, "mixed.csv"), "a,b\tc\n1,2\n");
            expect(await previewBody(join(root, "mixed.csv"))).toMatchObject({ kind: "table", separator: "\t", columnCount: 2 });
        });

        test("does not end the header record at a line end inside double quotes", async () => {
            writeFileSync(join(root, "h.csv"), 'name,"unit\nlabel"\nA,1\nB,2\n');
            expect(await previewBody(join(root, "h.csv"))).toMatchObject({ kind: "table", separator: ",", columnCount: 2, rowCount: 2 });
        });

        test("gives text for a cut head whose only line end is inside double quotes in the header", async () => {
            writeFileSync(join(root, "cut.csv"), 'name,"unit\nlabel"\nA,1\nB,2\n');
            expect(await previewBody(join(root, "cut.csv"), previewWith({ previewBytes: 12 }))).toMatchObject({ kind: "text", language: "csv" });
        });

        test("does not count a line end inside double quotes as the end of a record", async () => {
            writeFileSync(join(root, "q.csv"), 'h1,h2\n"a\nb",1\nc,2\n');
            expect(await previewBody(join(root, "q.csv"))).toMatchObject({ kind: "table", columnCount: 2, rowCount: 2 });
        });

        test("counts a last record that has no line end, and handles CRLF line ends", async () => {
            writeFileSync(join(root, "a.csv"), "h1,h2\r\n1,2\r\n3,4");
            expect(await previewBody(join(root, "a.csv"))).toMatchObject({ kind: "table", columnCount: 2, rowCount: 2 });
            writeFileSync(join(root, "b.csv"), "h1,h2\r\n");
            expect(await previewBody(join(root, "b.csv"))).toMatchObject({ kind: "table", columnCount: 2, rowCount: 0 });
        });

        test("gives text for a table file whose header holds no tab and no comma", async () => {
            writeFileSync(join(root, "counts.tsv"), "hello\nworld\n");
            expect(await previewBody(join(root, "counts.tsv"))).toEqual({ kind: "text", language: "tsv", code: "hello\nworld\n" });
        });

        test("gives text for a text note", async () => {
            writeFileSync(join(root, "notes.txt"), "hello\nworld\n");
            expect(await previewBody(join(root, "notes.txt"))).toEqual({ kind: "text", language: "text", code: "hello\nworld\n" });
        });

        test("gives code, and not a table, for a .txt file whose whole name makes it code", async () => {
            const text = "project(demo LANGUAGES C, CXX)\n";
            writeFileSync(join(root, "CMakeLists.txt"), text);
            expect(await previewBody(join(root, "CMakeLists.txt"))).toEqual({ kind: "text", language: "cmake", code: text });
        });

        test("gives a table for a .txt file whose header holds a separator", async () => {
            const text = "gene\tS1\tS2\nTP53\t1\t2\n";
            writeFileSync(join(root, "GSE78220_counts.txt"), text);
            expect(await previewBody(join(root, "GSE78220_counts.txt"))).toEqual({ kind: "table", text, separator: "\t", columnCount: 3, rowCount: 1 });
        });

        test("gives text, and not a table, for a head that holds no line end", async () => {
            writeFileSync(join(root, "wide.csv"), "aaaa,bbbb,cccc,dddd");
            expect(await previewBody(join(root, "wide.csv"), previewWith({ previewBytes: 8 }))).toEqual({
                kind: "text",
                language: "csv",
                code: "aaaa,bbb",
            });
        });

        test("keeps the whole decoded text of a cut head with no line end, and drops a character that the cut splits", async () => {
            writeFileSync(join(root, "wide.txt"), "é".repeat(10));
            expect(await previewBody(join(root, "wide.txt"), previewWith({ previewBytes: 5 }))).toEqual({ kind: "text", language: "text", code: "éé" });
        });

        test("gives the text of a source file with the language of its extension", async () => {
            writeFileSync(join(root, "analysis.py"), "print(1)\n");
            writeFileSync(join(root, "run.sh"), "echo 1\n");
            writeFileSync(join(root, "view.ipynb"), "{}");
            writeFileSync(join(root, "odd.xyz"), "x");
            expect(await previewBody(join(root, "analysis.py"))).toEqual({ kind: "text", language: "python", code: "print(1)\n" });
            expect(await previewBody(join(root, "run.sh"))).toMatchObject({ language: "bash" });
            expect(await previewBody(join(root, "view.ipynb"))).toMatchObject({ language: "json" });
            expect(await previewBody(join(root, "odd.xyz"))).toMatchObject({ kind: "text", language: "text" });
        });

        test("gives the language of a name entry of the map", async () => {
            writeFileSync(join(root, "Snakefile"), "rule all:\n");
            expect(await previewBody(join(root, "Snakefile"))).toEqual({ kind: "text", language: "python", code: "rule all:\n" });
        });

        test("gives an empty file as text", async () => {
            writeFileSync(join(root, "empty.py"), "");
            expect(await previewBody(join(root, "empty.py"))).toEqual({ kind: "text", language: "python", code: "" });
        });

        test("gives a figure with the read URL of the real path, and reads no byte of it", async () => {
            writeFileSync(join(root, "volcano.png"), "not an image");
            writeFileSync(join(root, "note.py"), "x");
            const readSpies: { mock: { calls: unknown[] } }[] = [];
            const counted = previewWith({
                open: async (path, flags) => {
                    const handle = await open(path, flags);
                    // The spy calls through, thus it counts the reads of the handle and changes none.
                    readSpies.push(spyOn(handle, "read"));
                    return handle;
                },
            });
            const readCount = (): number => readSpies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);

            // A text file reads its head with the same handle, thus the count can move.
            await previewBody(join(root, "note.py"), counted);
            expect(readCount()).toBeGreaterThan(0);

            const before = readCount();
            const body = await previewBody(join(root, "volcano.png"), counted);
            expect(body).toEqual({ kind: "figure", src: `/api/v1/fs/read?path=${encodeURIComponent(join(root, "volcano.png"))}`, alt: "volcano.png" });
            expect(readSpies).toHaveLength(2);
            expect(readCount()).toBe(before);
        });

        test("gives a card for a head that holds a NUL byte, with the extension in lower case as the format", async () => {
            writeFileSync(join(root, "matrix.H5AD"), Buffer.from([0x89, 0x48, 0x00, 0x46]));
            writeFileSync(join(root, "blob"), Buffer.from([0x00]));
            expect(await previewBody(join(root, "matrix.H5AD"))).toEqual({ kind: "card", format: "h5ad", mediaType: "application/octet-stream" });
            expect(await previewBody(join(root, "blob"))).toEqual({ kind: "card", format: null, mediaType: "application/octet-stream" });
        });

        test("gives a card for a head that is not UTF-8, with no NUL byte", async () => {
            writeFileSync(join(root, "latin.csv"), Buffer.from([0x63, 0xe9, 0x0a]));
            expect(await previewBody(join(root, "latin.csv"))).toEqual({ kind: "card", format: "csv", mediaType: "text/csv; charset=utf-8" });
        });

        test("gives a card for a PDF file with the media type of the read route", async () => {
            writeFileSync(join(root, "paper.pdf"), Buffer.from([0x25, 0x50, 0x44, 0x46, 0xe2, 0xe3, 0x0a]));
            expect(await previewBody(join(root, "paper.pdf"))).toEqual({ kind: "card", format: "pdf", mediaType: "application/pdf" });
        });

        test("gives a folder with the count of its entries, the kinds, and the first names", async () => {
            mkdirSync(join(root, "raw"));
            for (const name of ["a.csv", "b.csv", "plot.png", "README", ".cache"]) writeFileSync(join(root, name), "x");
            expect(await previewBody(root)).toEqual({
                kind: "folder",
                items: 5,
                kinds: [
                    { kind: "folder", count: 1 },
                    { kind: "table", count: 2 },
                    { kind: "figure", count: 1 },
                ],
                names: [
                    { name: "raw", dir: true, kind: null },
                    { name: "a.csv", dir: false, kind: "table" },
                    { name: "b.csv", dir: false, kind: "table" },
                    { name: "plot.png", dir: false, kind: "figure" },
                    { name: "README", dir: false, kind: null },
                ],
            });
        });

        test("names the first entries of a large folder in the order of the folder list", async () => {
            mkdirSync(join(root, "zz"));
            for (let i = 0; i < 25; i += 1) writeFileSync(join(root, `f${String(24 - i).padStart(2, "0")}.txt`), "x");
            const body = await previewBody(root);
            expect(body).toMatchObject({ kind: "folder", items: 26 });
            const names = folderNames.parse(body).names;
            expect(names.map((entry) => entry.name)).toEqual(["zz", ...Array.from({ length: 9 }, (_, i) => `f${String(i).padStart(2, "0")}.txt`)]);
        });

        test("gives an empty folder with no kind", async () => {
            expect(await previewBody(root)).toEqual({ kind: "folder", items: 0, kinds: [], names: [] });
        });

        test("gives the preview of the target for a link to a file and for a link to a folder", async () => {
            writeFileSync(join(root, "run7.csv"), "a,b\n1,2\n");
            symlinkSync("run7.csv", join(root, "latest.csv"));
            mkdirSync(join(root, "real"));
            writeFileSync(join(root, "real", "x.py"), "x");
            symlinkSync("real", join(root, "link"));
            expect(await previewBody(join(root, "latest.csv"))).toMatchObject({ kind: "table", columnCount: 2, rowCount: 1 });
            expect(await previewBody(join(root, "link"))).toMatchObject({ kind: "folder", items: 1 });
        });

        test("takes the kind from the name of the real path", async () => {
            writeFileSync(join(root, "plot.png"), "x");
            symlinkSync("plot.png", join(root, "latest"));
            const body = await previewBody(join(root, "latest"));
            expect(body).toEqual({ kind: "figure", src: `/api/v1/fs/read?path=${encodeURIComponent(join(root, "plot.png"))}`, alt: "plot.png" });
        });

        test("removes a `..` segment of the path as text", async () => {
            mkdirSync(join(root, "a"));
            writeFileSync(join(root, "b.py"), "x");
            expect(await previewBody(join(root, "a", "..", "b.py"))).toMatchObject({ kind: "text" });
        });
    });

    describe("the open", () => {
        function tracked(replace?: (path: string, flags: number) => Promise<Awaited<ReturnType<typeof open>>>): {
            app: ReturnType<typeof fsRoutes>;
            opened: () => number;
            closed: () => number;
        } {
            let opened = 0;
            let closed = 0;
            const app = previewWith({
                open: async (path, flags) => {
                    const handle = await (replace ?? open)(path, flags);
                    opened += 1;
                    const close = handle.close.bind(handle);
                    handle.close = async (): Promise<void> => {
                        closed += 1;
                        await close();
                    };
                    return handle;
                },
            });
            return { app, opened: () => opened, closed: () => closed };
        }

        test("closes the handle of a file, of a figure, and of a folder", async () => {
            writeFileSync(join(root, "a.py"), "x");
            writeFileSync(join(root, "p.png"), "x");
            mkdirSync(join(root, "d"));
            const { app, opened, closed } = tracked();
            for (const name of ["a.py", "p.png", "d"]) expect((await preview(join(root, name), app)).status).toBe(200);
            expect([opened(), closed()]).toEqual([3, 3]);
        });

        test("403 `forbidden` for a symbolic link that replaces the last part after the resolve, with no byte of the target", async () => {
            writeFileSync(join(root, "secret.txt"), "TOP-SECRET");
            symlinkSync(join(root, "secret.txt"), join(root, "late-link"));
            writeFileSync(join(root, "a.csv"), "a,b\n");
            const app = previewWith({ open: (_path, flags) => open(join(root, "late-link"), flags) });
            const response = await preview(join(root, "a.csv"), app);
            expect(response.status).toBe(403);
            const text = await response.text();
            expect(parsedJson(text, z.json())).toMatchObject({ error: "forbidden" });
            expect(text).not.toContain("TOP-SECRET");
        });

        test("403 `forbidden` for a folder whose real path is not the opened folder after the read, and closes the handle", async () => {
            mkdirSync(join(root, "asked"));
            mkdirSync(join(root, "other"));
            writeFileSync(join(root, "asked", "a.csv"), "x");
            const { app, opened, closed } = tracked((_path, flags) => open(join(root, "other"), flags));
            const response = await preview(join(root, "asked"), app);
            expect(response.status).toBe(403);
            expect(await errorBody(response)).toHaveProperty("error", "forbidden");
            expect([opened(), closed()]).toEqual([1, 1]);
        });

        test("403 `forbidden` with the code of the operating system for an open that fails", async () => {
            writeFileSync(join(root, "a.csv"), "x");
            const app = previewWith({ open: () => Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })) });
            const response = await preview(join(root, "a.csv"), app);
            expect(response.status).toBe(403);
            expect(await errorBody(response)).toHaveProperty("details", { code: "EACCES" });
        });

        test("400 `validation_error` for an open that fails the way a socket does", async () => {
            writeFileSync(join(root, "a.csv"), "x");
            const app = previewWith({ open: () => Promise.reject(Object.assign(new Error("ENXIO"), { code: "ENXIO" })) });
            const response = await preview(join(root, "a.csv"), app);
            expect(response.status).toBe(400);
            expect(await errorBody(response)).toHaveProperty("error", "validation_error");
        });
    });

    describe("the errors", () => {
        async function expectError(response: Response, status: number, code: ApiError["error"]): Promise<ApiError> {
            expect(response.status).toBe(status);
            const body = await errorBody(response);
            expect(body.error).toBe(code);
            return body;
        }

        test("400 `validation_error` for no path, an empty path, a relative path, and a path with a NUL byte", async () => {
            const absent = await expectError(await routes.request("/preview"), 400, "validation_error");
            expect(absent.details).toEqual({ formErrors: [], fieldErrors: { path: ["The path must be absolute."] } });
            await expectError(await routes.request("/preview?path="), 400, "validation_error");
            await expectError(await preview("data/counts.csv"), 400, "validation_error");
            await expectError(await preview(`${root}/a\0b`), 400, "validation_error");
        });

        test("404 `not_found` for a path that does not exist", async () => {
            await expectError(await preview(join(root, "missing.csv")), 404, "not_found");
        });

        test("404 `not_found` for a link to a path that does not exist", async () => {
            symlinkSync(join(root, "missing"), join(root, "gone"));
            await expectError(await preview(join(root, "gone")), 404, "not_found");
        });

        test("404 `not_found` for a loop of links", async () => {
            symlinkSync(join(root, "b"), join(root, "a"));
            symlinkSync(join(root, "a"), join(root, "b"));
            await expectError(await preview(join(root, "a")), 404, "not_found");
        });

        test("404 `not_found` for a path with a part that is not a folder", async () => {
            writeFileSync(join(root, "f.txt"), "x");
            await expectError(await preview(join(root, "f.txt", "inner")), 404, "not_found");
        });

        test.skipIf(process.platform === "win32")("400 `validation_error` for a FIFO", async () => {
            const fifo = join(root, "pipe");
            expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
            const body = await expectError(await preview(fifo), 400, "validation_error");
            expect(body.details).toEqual({ formErrors: [], fieldErrors: { path: ["The path is not a file or a folder."] } });
        });

        test.skipIf(process.getuid?.() === 0)("403 `forbidden` with the code EACCES for a file with mode 000", async () => {
            const locked = join(root, "locked.csv");
            writeFileSync(locked, "x");
            chmodSync(locked, 0o000);
            try {
                const body = await expectError(await preview(locked), 403, "forbidden");
                expect(body.details).toEqual({ code: "EACCES" });
            } finally {
                chmodSync(locked, 0o644);
            }
        });

        test.skipIf(process.getuid?.() === 0)("403 `forbidden` with the code EACCES for a folder with mode 000", async () => {
            const locked = join(root, "locked");
            mkdirSync(locked);
            chmodSync(locked, 0o000);
            try {
                const body = await expectError(await preview(locked), 403, "forbidden");
                expect(body.details).toEqual({ code: "EACCES" });
            } finally {
                chmodSync(locked, 0o755);
            }
        });
    });
});

describe("GET /api/v1/fs/search", () => {
    let clock = 0;

    beforeEach(() => {
        clock = 0;
    });

    function seedData(): void {
        mkdirSync(join(root, "raw"));
        mkdirSync(join(root, "figures"));
        writeFileSync(join(root, "raw", "counts.csv"), "x");
        writeFileSync(join(root, "figures", "volcano.png"), "x");
    }

    test("gives a nested hit with its path, its subpath, its kind, and its language", async () => {
        seedData();
        const body = await searchBody(searchRoutes(idleBoot()), root, "&q=volc");
        expect(body.truncated).toBe(false);
        expect(body.hits).toHaveLength(1);
        expect(body.hits[0]).toMatchObject({
            entry: {
                name: "volcano.png",
                path: join(root, "figures", "volcano.png"),
                type: "file",
                kind: "figure",
                language: "text",
                isSource: false,
                origin: null,
                dataset: null,
            },
            subpath: "figures",
        });
    });

    test("gives a folder as a hit, with its item count and an empty subpath", async () => {
        seedData();
        const body = await searchBody(searchRoutes(idleBoot()), root, "&q=fig");
        const figures = body.hits.find((hit) => hit.entry.name === "figures");
        expect(figures).toMatchObject({ entry: { type: "folder", kind: null, itemCount: 1 }, subpath: "" });
    });

    test("keeps a hidden entry out of the hits without `hidden`, and gives it with `hidden=true`", async () => {
        mkdirSync(join(root, ".cache"));
        mkdirSync(join(root, "figures"));
        writeFileSync(join(root, ".cache", "volcano.png"), "x");
        writeFileSync(join(root, "figures", "volcano.png"), "x");
        const app = searchRoutes(idleBoot());
        const shown = await searchBody(app, root, "&q=volcano");
        expect(shown.hits.map((hit) => `${hit.subpath}/${hit.entry.name}`)).toEqual(["figures/volcano.png"]);
        const withHidden = await searchBody(app, root, "&q=volcano&hidden=true");
        expect(withHidden.hits.map((hit) => `${hit.subpath}/${hit.entry.name}`).sort()).toEqual([".cache/volcano.png", "figures/volcano.png"]);
    });

    test("gives a Zarr store as one hit, and nothing inside it (scenario: A Zarr store in the scope)", async () => {
        mkdirSync(join(root, "cells.zarr", "obs", "n_counts"), { recursive: true });
        for (const file of [".zgroup", "obs/.zgroup", "obs/n_counts/.zarray"]) writeFileSync(join(root, "cells.zarr", file), "{}");
        const app = searchRoutes(idleBoot());
        expect(await searchBody(app, root, "&q=counts")).toEqual({ hits: [], truncated: false });
        expect((await searchBody(app, root, "&q=cells")).hits.map((hit) => hit.entry.name)).toEqual(["cells.zarr"]);
    });

    test("gives the best `limit` hits in the order of the score", async () => {
        const names = Array.from({ length: 30 }, (_, k) => `${"x".repeat(k % 7)}a${k}.txt`);
        for (const name of names) writeFileSync(join(root, name), "x");
        const body = await searchBody(searchRoutes(idleBoot()), root, "&q=a&limit=10");
        const best = names
            .map((name) => ({ name, score: subsequenceScore("a", name) }))
            .sort((p, q) => q.score - p.score || (p.name < q.name ? -1 : p.name > q.name ? 1 : 0))
            .slice(0, 10)
            .map((hit) => hit.name);
        expect(body.hits.map((hit) => hit.entry.name)).toEqual(best);
    });

    test("gives 50 hits by default and for a bad `limit`, and at most 200", async () => {
        for (let i = 0; i < 250; i += 1) writeFileSync(join(root, `f${String(i).padStart(3, "0")}.txt`), "x");
        const app = searchRoutes(idleBoot());
        expect((await searchBody(app, root, "&q=f")).hits).toHaveLength(50);
        expect((await searchBody(app, root, "&q=f&limit=abc")).hits).toHaveLength(50);
        expect((await searchBody(app, root, "&q=f&limit=0")).hits).toHaveLength(50);
        expect((await searchBody(app, root, "&q=f&limit=7")).hits).toHaveLength(7);
        expect((await searchBody(app, root, "&q=f&limit=500")).hits).toHaveLength(200);
    });

    test("matches each entry for an absent or an empty query", async () => {
        seedData();
        const app = searchRoutes(idleBoot());
        expect((await searchBody(app, root, "")).hits).toHaveLength(4);
        expect((await searchBody(app, root, "&q=")).hits).toHaveLength(4);
    });

    test("reads the facts of the hits only", async () => {
        for (let i = 0; i < 997; i += 1) writeFileSync(join(root, `f${String(i).padStart(4, "0")}.txt`), "x");
        for (let i = 0; i < 3; i += 1) writeFileSync(join(root, `volcano-${i}.png`), "x");
        const read: string[] = [];
        const app = searchRoutes(idleBoot(), {
            entryDetails: (entry, identity) => {
                read.push(entry.name);
                return entryDetails(entry, identity);
            },
        });
        const body = await searchBody(app, root, "&q=volcano");
        expect(body.hits.map((hit) => hit.entry.name)).toEqual(["volcano-0.png", "volcano-1.png", "volcano-2.png"]);
        expect(read.sort()).toEqual(["volcano-0.png", "volcano-1.png", "volcano-2.png"]);
    });

    test("sets `truncated` at the entry cap of one index", async () => {
        for (let i = 0; i < 25; i += 1) writeFileSync(join(root, `f${i}.csv`), "x");
        const body = await searchBody(searchRoutes(idleBoot(), { search: searchLimits({ maxEntries: 10 }) }), root, "");
        expect(body.truncated).toBe(true);
        // The cap counts the scope, which is no hit.
        expect(body.hits.length).toBeLessThanOrEqual(9);
    });

    test("sets `truncated` at the depth cap, and gives no hit below it", async () => {
        mkdirSync(join(root, "a", "b", "c"), { recursive: true });
        writeFileSync(join(root, "a", "b", "c", "deep.csv"), "x");
        const body = await searchBody(searchRoutes(idleBoot(), { search: searchLimits({ maxDepth: 2 }) }), root, "&q=deep");
        expect(body).toEqual({ hits: [], truncated: true });
    });

    test("walks a scope again after its TTL, and answers from the index before it", async () => {
        writeFileSync(join(root, "a.csv"), "x");
        const app = searchRoutes(idleBoot(), { search: searchLimits({ ttlMs: 1000 }), now: () => clock });
        expect((await searchBody(app, root, "&q=csv")).hits.map((hit) => hit.entry.name)).toEqual(["a.csv"]);
        writeFileSync(join(root, "b.csv"), "x");
        clock = 500;
        expect((await searchBody(app, root, "&q=csv")).hits.map((hit) => hit.entry.name)).toEqual(["a.csv"]);
        clock = 2000;
        expect((await searchBody(app, root, "&q=csv")).hits.map((hit) => hit.entry.name)).toEqual(["a.csv", "b.csv"]);
    });

    test.skipIf(process.getuid?.() === 0)("skips a folder that it cannot read, and stays complete", async () => {
        const locked = join(root, "locked");
        mkdirSync(locked);
        writeFileSync(join(locked, "inner.csv"), "x");
        writeFileSync(join(root, "open.csv"), "x");
        chmodSync(locked, 0o000);
        try {
            const app = searchRoutes(idleBoot());
            const body = await searchBody(app, root, "&q=open");
            expect(body.hits.map((hit) => hit.entry.name)).toEqual(["open.csv"]);
            expect(body.truncated).toBe(false);
            expect((await searchBody(app, root, "&q=locked")).hits.map((hit) => [hit.entry.name, hit.entry.type])).toEqual([["locked", "folder"]]);
        } finally {
            chmodSync(locked, 0o755);
        }
    });

    test("does not enter a symbolic link, and gives the link as an entry", async () => {
        const outside = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-fs-search-outside-")));
        try {
            writeFileSync(join(outside, "deep.csv"), "x");
            symlinkSync(outside, join(root, "ext"));
            const app = searchRoutes(idleBoot());
            expect((await searchBody(app, root, "&q=deep")).hits).toEqual([]);
            const link = (await searchBody(app, root, "&q=ext")).hits;
            expect(link).toHaveLength(1);
            expect(link[0]?.entry).toMatchObject({ name: "ext", type: "symlink", link: { targetKind: "folder" }, itemCount: 1 });
        } finally {
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("over a real listener, a client disconnect does not stop the walk", async () => {
        mkdirSync(join(root, "slow"));
        writeFileSync(join(root, "slow", "inside.csv"), "x");
        writeFileSync(join(root, "top.csv"), "x");
        const slow = join(root, "slow");
        const reads: string[] = [];
        const slowStarted = Promise.withResolvers<undefined>();
        const gate = Promise.withResolvers<undefined>();
        const app = searchRoutes(idleBoot(), {
            spawnWalk: inProcessSpawner(async (path) => {
                reads.push(path);
                if (path === slow) {
                    slowStarted.resolve(undefined);
                    await gate.promise;
                }
                return readFolderEntries(path);
            }).spawn,
        });
        const serverAborted = Promise.withResolvers<undefined>();
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request, bun) => {
                request.signal.addEventListener("abort", () => serverAborted.resolve(undefined));
                return app.fetch(request, bun);
            },
        });
        const url = (query: string): string =>
            `http://127.0.0.1:${present(server.port, "the port of the test server")}/search?path=${encodeURIComponent(root)}${query}`;
        try {
            const client = new AbortController();
            const first = fetch(url("&q=inside"), { signal: client.signal }).then(
                () => "answered",
                () => "aborted",
            );
            await slowStarted.promise;
            client.abort();
            expect(await first).toBe("aborted");
            await serverAborted.promise;
            gate.resolve(undefined);
            await Bun.sleep(20);

            const response = await fetch(url("&q=inside"));
            expect(response.status).toBe(200);
            const body = searchResultBody.parse(await jsonBody(response));
            expect(body.truncated).toBe(false);
            expect(body.hits.map((hit) => `${hit.subpath}/${hit.entry.name}`)).toEqual(["slow/inside.csv"]);
            expect(reads.sort()).toEqual([root, slow]);
        } finally {
            gate.resolve(undefined);
            await server.stop(true);
        }
    });

    test("answers `/list` while a walk child never writes, and the budget kills the child", async () => {
        mkdirSync(join(root, "scope"));
        mkdirSync(join(root, "other"));
        writeFileSync(join(root, "other", "a.csv"), "x");
        let kills = 0;
        const spawned = Promise.withResolvers<undefined>();
        const silent: WalkSpawner = () => {
            spawned.resolve(undefined);
            return ok({
                stdout: new ReadableStream<Uint8Array>(),
                kill: () => {
                    kills += 1;
                },
            });
        };
        const app = searchRoutes(idleBoot(), { search: searchLimits({ walkBudgetMs: 300, firstWaitMs: 10 }), spawnWalk: silent });
        let settled = false;
        const search = Promise.resolve(app.request(`/search?path=${encodeURIComponent(join(root, "scope"))}&q=a`)).finally(() => {
            settled = true;
        });
        // The route resolves the scope before the spawn, thus `/list` goes only after the child runs.
        await spawned.promise;
        const listed = await app.request(`/list?path=${encodeURIComponent(join(root, "other"))}`);
        expect(listed.status).toBe(200);
        expect(folderListBody.parse(await jsonBody(listed)).entries.map((entry) => entry.name)).toEqual(["a.csv"]);
        expect(settled).toBe(false);
        expect(kills).toBe(0);
        const response = await search;
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ hits: [], truncated: true });
        expect(kills).toBe(1);
    });

    test("searches through the real walk child", async () => {
        mkdirSync(join(root, "figures"));
        mkdirSync(join(root, "raw"));
        mkdirSync(join(root, ".cache"));
        writeFileSync(join(root, "figures", "volcano.png"), "x");
        writeFileSync(join(root, ".cache", "volcano.png"), "x");
        const outside = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-fs-search-outside-")));
        const vanishing = join(root, "vanishing");
        mkdirSync(vanishing);
        // The child gets the live environment of the test process, which holds the sandbox of the preload. The folder
        // `vanishing` goes away after the route resolved it, thus only the read of the child can see it absent.
        const real = spawnWalkChildWith(Bun.env);
        const spawnWalk: WalkSpawner = (scope, opts) => {
            if (scope === vanishing) rmSync(vanishing, { recursive: true });
            return real(scope, opts);
        };
        try {
            writeFileSync(join(outside, "deep.csv"), "x");
            symlinkSync(outside, join(root, "ext"));
            // A first wait long enough for the start of a child of the source build, thus the first answer is complete.
            const app = searchRoutes(idleBoot(), { search: searchLimits({ firstWaitMs: 30_000 }), spawnWalk });
            const shown = await searchBody(app, root, "&q=volcano");
            expect(shown.truncated).toBe(false);
            expect(shown.hits.map((hit) => `${hit.subpath}/${hit.entry.name}`)).toEqual(["figures/volcano.png"]);
            const all = await searchBody(app, root, "");
            expect(all.hits.map((hit) => [`${hit.subpath}/${hit.entry.name}`, hit.entry.type]).sort()).toEqual([
                ["/ext", "symlink"],
                ["/figures", "folder"],
                ["/raw", "folder"],
                ["/vanishing", "folder"],
                ["figures/volcano.png", "file"],
            ]);
            expect((await searchBody(app, root, "&q=deep")).hits).toEqual([]);
            const withHidden = await searchBody(app, root, "&q=volcano&hidden=true");
            expect(withHidden.truncated).toBe(false);
            expect(withHidden.hits.map((hit) => `${hit.subpath}/${hit.entry.name}`).sort()).toEqual([".cache/volcano.png", "figures/volcano.png"]);

            const absent = await app.request(`/search?path=${encodeURIComponent(vanishing)}&q=a`);
            expect(absent.status).toBe(404);
            expect(await errorBody(absent)).toHaveProperty("error", "not_found");
        } finally {
            rmSync(outside, { recursive: true, force: true });
        }
        // Each search starts a walk child of the source build, and a loaded machine starts one slowly. The limit is the
        // first wait of the app, thus the test ends on a failed expectation, not on the default limit of 5 s.
    }, 30_000);

    test("searches the canonical scope of a path through a link", async () => {
        seedData();
        const linked = `${root}-link`;
        symlinkSync(root, linked);
        try {
            const body = await searchBody(searchRoutes(idleBoot()), linked, "&q=volc");
            expect(body.hits[0]?.entry.path).toBe(join(root, "figures", "volcano.png"));
        } finally {
            rmSync(linked, { force: true });
        }
    });
});

describe("GET /api/v1/fs/search errors", () => {
    async function expectError(response: Response, status: number, code: ApiError["error"]): Promise<ApiError> {
        expect(response.status).toBe(status);
        const body = await errorBody(response);
        expect(body.error).toBe(code);
        return body;
    }

    function search(path: string, query = "&q=a"): Promise<Response> {
        return Promise.resolve(searchRoutes(idleBoot()).request(`/search?path=${encodeURIComponent(path)}${query}`));
    }

    test("400 `validation_error` for no path, a relative path, and a path with a NUL byte", async () => {
        const absent = await expectError(await searchRoutes(idleBoot()).request("/search?q=a"), 400, "validation_error");
        expect(absent.details).toEqual({ formErrors: [], fieldErrors: { path: ["The path must be absolute."] } });
        await expectError(await search("data"), 400, "validation_error");
        await expectError(await search(`${root}/a\0b`), 400, "validation_error");
    });

    test("400 `validation_error` for a `hidden` value that is not `true` or `false`", async () => {
        const body = await expectError(await search(root, "&q=a&hidden=yes"), 400, "validation_error");
        expect(body.details).toEqual({ formErrors: [], fieldErrors: { hidden: ["must be true or false"] } });
    });

    test("500 `internal_error` for a walk child that cannot start", async () => {
        const failing: WalkSpawner = () => err({ type: "spawn_failed", cause: new Error("no process") });
        const response = await searchRoutes(idleBoot(), { spawnWalk: failing }).request(`/search?path=${encodeURIComponent(root)}&q=a`);
        await expectError(response, 500, "internal_error");
    });

    test("404 `not_found` for a scope that does not exist", async () => {
        await expectError(await search(join(root, "missing")), 404, "not_found");
    });

    test("400 `validation_error` for the path of a file", async () => {
        writeFileSync(join(root, "f.txt"), "x");
        const body = await expectError(await search(join(root, "f.txt")), 400, "validation_error");
        expect(body.details).toEqual({ formErrors: [], fieldErrors: { path: ["The path is not a folder."] } });
    });

    test.skipIf(process.getuid?.() === 0)("403 `forbidden` with the code EACCES for a scope with mode 000", async () => {
        const locked = join(root, "locked");
        mkdirSync(locked);
        chmodSync(locked, 0o000);
        try {
            const body = await expectError(await search(locked), 403, "forbidden");
            expect(body.details).toEqual({ code: "EACCES" });
        } finally {
            chmodSync(locked, 0o755);
        }
    });
});

describe("the pins of the picker", () => {
    let locked: LockOutcome = { acquired: true };
    let picker = fsRoutes(idleBoot());

    beforeEach(() => {
        freshDb();
        locked = { acquired: true };
        picker = fsRoutes(idleBoot(), { ...DEFAULT_FS_ROUTE_OPTS, acquireLock: () => locked });
    });

    function postPin(body: unknown, query = ""): Promise<Response> {
        return Promise.resolve(
            picker.request(`/pins${query}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        );
    }

    async function pins(query = ""): Promise<z.infer<typeof pinListBody>> {
        const response = await picker.request(`/pins${query}`);
        expect(response.status).toBe(200);
        return pinListBody.parse(await jsonBody(response));
    }

    async function expectError(response: Response, status: number, code: ApiError["error"]): Promise<ApiError> {
        expect(response.status).toBe(status);
        const body = await errorBody(response);
        expect(body.error).toBe(code);
        return body;
    }

    test("pins a folder with 201 and a label, and lists it", async () => {
        mkdirSync(join(root, "study"));

        const response = await postPin({ path: join(root, "study"), label: "  Study  " });

        expect(response.status).toBe(201);
        const pin = pinBody.parse(await jsonBody(response));
        expect(pin).toMatchObject({ path: join(root, "study"), label: "Study", isDir: true, absolutePath: join(root, "study") });
        expect(await pins()).toMatchObject({ pins: [pin], total: 1, page: 0, hasMore: false });
    });

    test("a pin of a file stores isDir false, and a blank label is no label", async () => {
        writeFileSync(join(root, "ref.csv"), "x");

        const pin = pinBody.parse(await jsonBody(postPin({ path: join(root, "ref.csv"), label: "   " })));

        expect(pin).toMatchObject({ isDir: false, label: null });
    });

    test("a second pin of the same folder gives 200 with the first pin and keeps one row", async () => {
        mkdirSync(join(root, "study", "raw"), { recursive: true });
        const first = pinBody.parse(await jsonBody(postPin({ path: join(root, "study"), label: "Study" })));

        const second = await postPin({ path: join(root, "study", "raw", ".."), label: "Other" });

        expect(second.status).toBe(200);
        expect(await jsonBody(second)).toEqual(first);
        expect((await pins()).pins).toHaveLength(1);
    });

    test("a pin through a link stores the real path", async () => {
        mkdirSync(join(root, "study"));
        symlinkSync(join(root, "study"), join(root, "latest"));

        const pin = pinBody.parse(await jsonBody(postPin({ path: join(root, "latest") })));

        expect(pin.path).toBe(join(root, "study"));
    });

    test("the pins come oldest first", async () => {
        mkdirSync(join(root, "b"));
        mkdirSync(join(root, "a"));
        await postPin({ path: join(root, "b") });
        await Bun.sleep(2);
        await postPin({ path: join(root, "a") });

        expect((await pins()).pins.map((p) => p.path)).toEqual([join(root, "b"), join(root, "a")]);
    });

    test("a pin shows in each analysis", async () => {
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: root, markerWritten: false, lastSeen: 1 })._unsafeUnwrap();
        for (const id of ["a1", "a2"]) {
            insertTestAnalysis({ id, createdAt: 1, updatedAt: 1, name: asStr256(id), slug: id, anchorId: "A1", projectId: "p1" });
        }
        mkdirSync(join(root, "refs"));
        expect((await postPin({ path: join(root, "refs") }, "?analysisId=a1")).status).toBe(201);

        expect((await pins("?analysisId=a2")).pins.map((p) => p.path)).toEqual([join(root, "refs")]);
    });

    test("a pin of a deleted folder stays in the list with a null absolutePath", async () => {
        mkdirSync(join(root, "old"));
        await postPin({ path: join(root, "old") });
        rmSync(join(root, "old"), { recursive: true });

        const body = await pins();

        expect(body.pins).toHaveLength(1);
        expect(body.pins[0]).toMatchObject({ path: join(root, "old"), absolutePath: null });
    });

    test("pages the pins", async () => {
        for (const name of ["a", "b", "c"]) {
            mkdirSync(join(root, name));
            await postPin({ path: join(root, name) });
            await Bun.sleep(2);
        }

        const body = await pins("?perPage=2&page=1");

        expect(body.pins.map((p) => p.path)).toEqual([join(root, "c")]);
        expect(body).toMatchObject({ total: 3, page: 1, perPage: 2, hasMore: false });
    });

    test("404 `not_found` for a path with no entry, and nothing is stored", async () => {
        await expectError(await postPin({ path: join(root, "missing") }), 404, "not_found");
        expect((await pins()).pins).toEqual([]);
    });

    test("400 `validation_error` for a relative path, a NUL byte, and an absent path", async () => {
        const relative = await expectError(await postPin({ path: "data" }), 400, "validation_error");
        expect(relative.details).toEqual({ formErrors: [], fieldErrors: { path: ["The path must be absolute."] } });
        await expectError(await postPin({ path: `${root}/a\0b` }), 400, "validation_error");
        await expectError(await postPin({}), 400, "validation_error");
    });

    test("400 `validation_error` for a label of 257 characters, and 201 for 256", async () => {
        mkdirSync(join(root, "study"));

        const body = await expectError(await postPin({ path: join(root, "study"), label: "x".repeat(257) }), 400, "validation_error");
        expect(body.details).toEqual({ formErrors: [], fieldErrors: { label: ["must be at most 256 characters"] } });
        expect((await postPin({ path: join(root, "study"), label: "x".repeat(256) })).status).toBe(201);
    });

    test.skipIf(process.getuid?.() === 0)("403 `forbidden` with the code of the operating system for a path that the server cannot read", async () => {
        const closed = join(root, "closed");
        mkdirSync(closed);
        writeFileSync(join(closed, "f.txt"), "x");
        chmodSync(closed, 0o000);
        try {
            const body = await expectError(await postPin({ path: join(closed, "f.txt") }), 403, "forbidden");
            expect(body.details).toEqual({ code: "EACCES" });
        } finally {
            chmodSync(closed, 0o755);
        }
    });

    test("a pin writes a row and no file", async () => {
        mkdirSync(join(root, "study"));
        const before = readdirSync(root, { recursive: true });

        await postPin({ path: join(root, "study") });

        expect(readdirSync(root, { recursive: true })).toEqual(before);
        expect(db()._unsafeUnwrap().query("SELECT COUNT(*) AS n FROM picker_pins").get()).toEqual({ n: 1 });
    });

    test("removes a pin with 200, then 404 `not_found` for the same id", async () => {
        mkdirSync(join(root, "study"));
        const pin = pinBody.parse(await jsonBody(postPin({ path: join(root, "study") })));

        const first = await picker.request(`/pins/${pin.id}`, { method: "DELETE" });
        expect(first.status).toBe(200);
        expect(await jsonBody(first)).toEqual({ deleted: true });
        await expectError(await picker.request(`/pins/${pin.id}`, { method: "DELETE" }), 404, "not_found");
        expect((await pins()).pins).toEqual([]);
    });

    test("the guard of a query analysisId applies to the pin routes", async () => {
        await expectError(await picker.request("/pins?analysisId=nope"), 404, "not_found");
    });
});

describe("POST /api/v1/fs/folders", () => {
    function makeFolder(body: unknown): Promise<Response> {
        return Promise.resolve(routes.request("/folders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    }

    async function expectError(response: Response, status: number, code: ApiError["error"]): Promise<ApiError> {
        expect(response.status).toBe(status);
        const body = await errorBody(response);
        expect(body.error).toBe(code);
        return body;
    }

    test("makes the folder with 201 and gives its list entry", async () => {
        const response = await makeFolder({ parent: root, name: "results" });

        expect(response.status).toBe(201);
        expect(await jsonBody(response)).toMatchObject({
            name: "results",
            path: join(root, "results"),
            type: "folder",
            kind: null,
            link: null,
            hidden: false,
            itemCount: 0,
            isSource: false,
            origin: null,
            dataset: null,
        });
        expect(readdirSync(join(root, "results"))).toEqual([]);
    });

    test("trims the name, and resolves a parent segment and a link of the parent", async () => {
        mkdirSync(join(root, "study", "raw"), { recursive: true });
        symlinkSync(join(root, "study"), join(root, "latest"));

        const response = await makeFolder({ parent: join(root, "latest", "raw", ".."), name: "  .cache  " });

        expect(response.status).toBe(201);
        expect(entryBody.parse(await jsonBody(response))).toMatchObject({ name: ".cache", path: join(root, "study", ".cache"), hidden: true });
    });

    test("a name of 255 bytes is permitted", async () => {
        expect((await makeFolder({ parent: root, name: "é".repeat(127) + "x" })).status).toBe(201);
    });

    test("400 `validation_error` for a relative parent", async () => {
        const body = await expectError(await makeFolder({ parent: "data", name: "a" }), 400, "validation_error");
        expect(body.details).toEqual({ formErrors: [], fieldErrors: { parent: ["The path must be absolute."] } });
    });

    test.each(["", "   ", ".", "..", "a/b", "a\\b", "a\0b", "é".repeat(128)])("400 `validation_error` for the name %j, and no entry is made", async (name) => {
        const body = await expectError(await makeFolder({ parent: root, name }), 400, "validation_error");
        expect(body.details).toMatchObject({ formErrors: [], fieldErrors: { name: [expect.any(String)] } });
        expect(readdirSync(root)).toEqual([]);
    });

    test("400 `validation_error` for an absent name", async () => {
        await expectError(await makeFolder({ parent: root }), 400, "validation_error");
    });

    test("404 `not_found` for a parent that does not exist", async () => {
        await expectError(await makeFolder({ parent: join(root, "missing"), name: "a" }), 404, "not_found");
        expect(readdirSync(root)).toEqual([]);
    });

    test("409 `conflict` for a parent that is a file", async () => {
        writeFileSync(join(root, "f.txt"), "x");
        await expectError(await makeFolder({ parent: join(root, "f.txt"), name: "a" }), 409, "conflict");
    });

    test("409 `conflict` for an existing folder or file of the name, and the entry stays", async () => {
        mkdirSync(join(root, "results"));
        writeFileSync(join(root, "results", "keep.csv"), "a,b");
        writeFileSync(join(root, "notes"), "text");

        await expectError(await makeFolder({ parent: root, name: "results" }), 409, "conflict");
        await expectError(await makeFolder({ parent: root, name: "notes" }), 409, "conflict");

        expect(readdirSync(join(root, "results"))).toEqual(["keep.csv"]);
        expect(await Bun.file(join(root, "notes")).text()).toBe("text");
    });

    test.skipIf(process.getuid?.() === 0)("403 `forbidden` with the code of the operating system for a parent that the server cannot write", async () => {
        const closed = join(root, "closed");
        mkdirSync(closed);
        chmodSync(closed, 0o555);
        try {
            const body = await expectError(await makeFolder({ parent: closed, name: "a" }), 403, "forbidden");
            expect(body.details).toEqual({ code: "EACCES" });
            expect(readdirSync(closed)).toEqual([]);
        } finally {
            chmodSync(closed, 0o755);
        }
    });
});

describe("the recent files of the picker", () => {
    let acquire: FsRouteOpts["acquireLock"] = () => ({ acquired: true });
    let picker = fsRoutes(idleBoot());

    beforeEach(() => {
        freshDb();
        acquire = () => ({ acquired: true });
        picker = fsRoutes(idleBoot(), { ...DEFAULT_FS_ROUTE_OPTS, acquireLock: (analysisId) => acquire(analysisId) });
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: root, markerWritten: false, lastSeen: 1 })._unsafeUnwrap();
        for (const id of ["a1", "a2"]) {
            insertTestAnalysis({ id, createdAt: 1, updatedAt: 1, name: asStr256(id), slug: id, anchorId: "A1", projectId: "p1" });
        }
    });

    function postRecent(body: unknown): Promise<Response> {
        return Promise.resolve(picker.request("/recents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    }

    async function recents(query = ""): Promise<z.infer<typeof recentsBody>> {
        const response = await picker.request(`/recents${query}`);
        expect(response.status).toBe(200);
        return recentsBody.parse(await jsonBody(response));
    }

    async function expectError(response: Response, status: number, code: ApiError["error"]): Promise<ApiError> {
        expect(response.status).toBe(status);
        const body = await errorBody(response);
        expect(body.error).toBe(code);
        return body;
    }

    function rowCount(where = "1 = 1"): number {
        return db()._unsafeUnwrap().query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM recent_files WHERE ${where}`).get()?.n ?? 0;
    }

    test("records a file with 200, and the read gives it with its kind", async () => {
        writeFileSync(join(root, "a.csv"), "x");

        const response = await postRecent({ path: join(root, "a.csv") });

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ recorded: true });
        const body = await recents();
        expect(body.entries.map((e) => [e.path, e.kind, e.type, e.isSource, e.origin])).toEqual([[join(root, "a.csv"), "table", "file", false, null]]);
    });

    test("the row holds no kind and no origin", async () => {
        writeFileSync(join(root, "a.csv"), "x");
        await postRecent({ path: join(root, "a.csv") });

        const columns = db()
            ._unsafeUnwrap()
            .query<{ name: string }, []>("PRAGMA table_info(recent_files)")
            .all()
            .map((c) => c.name);

        expect(columns).toEqual(["id", "created_at", "updated_at", "path", "is_dir", "analysis_id"]);
    });

    test("the newest file comes first, and a second post moves a file to the top with one entry for each file", async () => {
        writeFileSync(join(root, "a.csv"), "x");
        writeFileSync(join(root, "b.csv"), "x");
        await postRecent({ path: join(root, "a.csv") });
        await Bun.sleep(2);
        await postRecent({ path: join(root, "b.csv") });
        expect((await recents()).entries.map((e) => e.name)).toEqual(["b.csv", "a.csv"]);

        await Bun.sleep(2);
        await postRecent({ path: join(root, "a.csv") });

        expect((await recents()).entries.map((e) => e.name)).toEqual(["a.csv", "b.csv"]);
        expect(rowCount()).toBe(2);
    });

    test("a file and a folder are recorded with their kind from the disk", async () => {
        mkdirSync(join(root, "sub"));
        await postRecent({ path: join(root, "sub") });

        const [entry] = (await recents()).entries;

        expect(entry).toMatchObject({ type: "folder", kind: null, itemCount: 0 });
    });

    test("the scopes stay apart", async () => {
        writeFileSync(join(root, "a.csv"), "x");
        writeFileSync(join(root, "b.csv"), "x");
        await postRecent({ path: join(root, "a.csv"), analysisId: "a1" });
        await postRecent({ path: join(root, "b.csv") });

        expect((await recents("?analysisId=a1")).entries.map((e) => e.name)).toEqual(["a.csv"]);
        expect((await recents()).entries.map((e) => e.name)).toEqual(["b.csv"]);
    });

    test("an empty analysis id in the body is the machine scope and takes no lock", async () => {
        const locks: string[] = [];
        acquire = (id) => {
            locks.push(id);
            return { acquired: true };
        };
        writeFileSync(join(root, "a.csv"), "x");

        expect((await postRecent({ path: join(root, "a.csv"), analysisId: "" })).status).toBe(200);

        expect(locks).toEqual([]);
        expect(rowCount("analysis_id IS NULL")).toBe(1);
    });

    test("404 `not_found` for an unknown analysis in the body, and nothing is recorded", async () => {
        writeFileSync(join(root, "a.csv"), "x");

        const body = await expectError(await postRecent({ path: join(root, "a.csv"), analysisId: "nope" }), 404, "not_found");

        expect(body.message).toContain("nope");
        expect(rowCount()).toBe(0);
    });

    test("409 `locked` for an analysis that a different process locks, and nothing is recorded", async () => {
        acquire = () => ({ acquired: false, holderPid: 4242 });
        writeFileSync(join(root, "a.csv"), "x");

        const body = await expectError(await postRecent({ path: join(root, "a.csv"), analysisId: "a1" }), 409, "locked");

        expect(body.details).toEqual({ holderPid: 4242 });
        expect(rowCount()).toBe(0);
    });

    test("404 `not_found` when the analysis row goes between the guard and the write", async () => {
        acquire = (id) => {
            deleteAnalysis(id)._unsafeUnwrap();
            return { acquired: true };
        };
        writeFileSync(join(root, "a.csv"), "x");

        await expectError(await postRecent({ path: join(root, "a.csv"), analysisId: "a1" }), 404, "not_found");

        expect(rowCount()).toBe(0);
    });

    test("the recent files go with their analysis", async () => {
        writeFileSync(join(root, "a.csv"), "x");
        await postRecent({ path: join(root, "a.csv"), analysisId: "a1" });
        await postRecent({ path: join(root, "a.csv") });

        deleteAnalysis("a1")._unsafeUnwrap();

        expect(rowCount("analysis_id = 'a1'")).toBe(0);
        expect(rowCount("analysis_id IS NULL")).toBe(1);
    });

    test("the path errors are those of the pins", async () => {
        await expectError(await postRecent({ path: join(root, "missing") }), 404, "not_found");
        await expectError(await postRecent({ path: "data" }), 400, "validation_error");
        await expectError(await postRecent({ path: `${root}/a\0b` }), 400, "validation_error");
    });

    test.skipIf(process.getuid?.() === 0)("403 `forbidden` with the code of the operating system for a path that the server cannot read", async () => {
        const closed = join(root, "closed");
        mkdirSync(closed);
        writeFileSync(join(closed, "f.txt"), "x");
        chmodSync(closed, 0o000);
        try {
            const body = await expectError(await postRecent({ path: join(closed, "f.txt") }), 403, "forbidden");
            expect(body.details).toEqual({ code: "EACCES" });
        } finally {
            chmodSync(closed, 0o755);
        }
    });

    test("a post removes the oldest file of its scope past 100 and keeps the other scope", async () => {
        for (let i = 0; i < 100; i += 1)
            recordRecentFile({ path: `/seed/${String(i).padStart(3, "0")}`, isDir: false, analysisId: "a1", cap: 100 })._unsafeUnwrap();
        recordRecentFile({ path: "/seed/machine", isDir: false, analysisId: null, cap: 100 })._unsafeUnwrap();
        writeFileSync(join(root, "new.csv"), "x");

        await postRecent({ path: join(root, "new.csv"), analysisId: "a1" });

        expect(rowCount("analysis_id = 'a1'")).toBe(100);
        expect(rowCount("analysis_id = 'a1' AND path = '/seed/000'")).toBe(0);
        expect(rowCount(`analysis_id = 'a1' AND path = '${join(root, "new.csv")}'`)).toBe(1);
        expect(rowCount("analysis_id IS NULL")).toBe(1);
    });

    test("a deleted file leaves the list, keeps its row, and comes back with its file", async () => {
        writeFileSync(join(root, "a.csv"), "x");
        writeFileSync(join(root, "b.csv"), "x");
        await postRecent({ path: join(root, "a.csv") });
        await Bun.sleep(2);
        await postRecent({ path: join(root, "b.csv") });
        rmSync(join(root, "b.csv"));

        expect((await recents()).entries.map((e) => e.name)).toEqual(["a.csv"]);
        expect(rowCount()).toBe(2);

        writeFileSync(join(root, "b.csv"), "x");
        expect((await recents()).entries.map((e) => e.name)).toEqual(["b.csv", "a.csv"]);
    });

    test("a file whose parent path holds a loop of links leaves the list and keeps its row", async () => {
        symlinkSync(join(root, "l2"), join(root, "l1"));
        symlinkSync(join(root, "l1"), join(root, "l2"));
        recordRecentFile({ path: join(root, "l1", "x.csv"), isDir: false, analysisId: null, cap: 100 })._unsafeUnwrap();
        expect(rowCount()).toBe(1);

        expect((await recents()).entries).toEqual([]);

        expect(rowCount()).toBe(1);
    });

    test("a file that is gone fills the limit from the older files", async () => {
        for (const name of ["a", "b", "c"]) {
            writeFileSync(join(root, `${name}.csv`), "x");
            await postRecent({ path: join(root, `${name}.csv`) });
            await Bun.sleep(2);
        }
        rmSync(join(root, "c.csv"));

        expect((await recents("?limit=2")).entries.map((e) => e.name)).toEqual(["b.csv", "a.csv"]);
    });

    test("the limit defaults to 20 for a bad value, and a valid value cuts the list", async () => {
        for (let i = 0; i < 30; i += 1) {
            writeFileSync(join(root, `f${String(i).padStart(2, "0")}.csv`), "x");
            recordRecentFile({ path: join(root, `f${String(i).padStart(2, "0")}.csv`), isDir: false, analysisId: null, cap: 100 })._unsafeUnwrap();
        }

        expect((await recents("?limit=5")).entries).toHaveLength(5);
        expect((await recents("?limit=abc")).entries).toHaveLength(20);
        expect((await recents()).entries).toHaveLength(20);
    });

    test("the read has no page", async () => {
        writeFileSync(join(root, "a.csv"), "x");
        await postRecent({ path: join(root, "a.csv") });

        const body = await recents("?page=2&perPage=1");

        expect(Object.keys(body)).toEqual(["entries"]);
        expect(body.entries).toHaveLength(1);
    });

    test("404 `not_found` for an unknown query analysisId", async () => {
        await expectError(await picker.request("/recents?analysisId=nope"), 404, "not_found");
    });

    test.skipIf(process.getuid?.() === 0)("an entry whose lstat fails with a code that is not an absence code stays with null facts", async () => {
        const closed = join(root, "closed");
        mkdirSync(closed);
        writeFileSync(join(closed, "f.csv"), "x");
        await postRecent({ path: join(closed, "f.csv") });
        chmodSync(closed, 0o000);
        try {
            const body = await recents();

            expect(body.entries).toHaveLength(1);
            expect(body.entries[0]).toMatchObject({ name: "f.csv", type: "file", size: null, modifiedAt: null, readable: null });
            expect(rowCount()).toBe(1);
        } finally {
            chmodSync(closed, 0o755);
        }
    });
});

describe("GET /api/v1/fs/recents isSource and origin", () => {
    const identity = { version: "0.0.0-test", apiVersion: 1, startedAt: "2026-10-02T00:00:00.000Z" } as const;
    const runtime = readRuntime(standInPool);
    const readyBoot: ServerBoot<PoolRuntime> = {
        state: () => ({ ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "m" } }),
        runtime: () => runtime,
        start: () => Promise.resolve(),
    };

    let home = "";
    let workspace = "";
    let originCalls = 0;

    beforeEach(async () => {
        freshDb();
        invalidateWorkspaceRoot();
        originCalls = 0;
        home = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-fs-recents-")));
        (await writeMarker(home, "A1"))._unsafeUnwrap();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "a1", createdAt: 1, updatedAt: 1, name: asStr256("Study"), slug: "study", anchorId: "A1", projectId: "p1" });
        workspace = (await workspaceRootForAnalysisId("a1"))._unsafeUnwrap();
    });

    afterEach(() => {
        invalidateWorkspaceRoot();
        rmSync(home, { recursive: true, force: true });
    });

    test("marks a source and gives the origin of a file of the workspace, with one ledger read", async () => {
        const output = join(workspace, "runs", "r1", "s1", "output");
        mkdirSync(output, { recursive: true });
        writeFileSync(join(output, "de.csv"), "x");
        writeFileSync(join(output, "other.csv"), "x");
        attachTestSource("a1", output, true);
        for (const name of ["de.csv", "other.csv"]) {
            recordRecentFile({ path: join(output, name), isDir: false, analysisId: "a1", cap: 100 })._unsafeUnwrap();
        }
        const picker = fsRoutes(readyBoot, {
            ...DEFAULT_FS_ROUTE_OPTS,
            acquireLock: () => ({ acquired: true }),
            artifactOrigins: (_pool, _analysisId, paths): ReturnType<FsRouteOpts["artifactOrigins"]> => {
                originCalls += 1;
                expect([...paths].sort()).toEqual(["runs/r1/s1/output/de.csv", "runs/r1/s1/output/other.csv"]);
                return okAsync([{ path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1", size: 1 }]);
            },
        });

        const response = await picker.request("/recents?analysisId=a1");

        expect(response.status).toBe(200);
        const body = recentsBody.parse(await jsonBody(response));
        expect(body.entries.map((e) => [e.name, e.isSource, e.origin]).sort()).toEqual([
            ["de.csv", true, { runId: "r1", stepId: "s1" }],
            ["other.csv", true, null],
        ]);
        expect(originCalls).toBe(1);
    });
});

describe("GET /api/v1/fs/places", () => {
    const identity = { version: "0.0.0-test", apiVersion: 1, startedAt: "2026-10-02T00:00:00.000Z" } as const;
    const runtime = readRuntime(standInPool);
    const readyBoot: ServerBoot<PoolRuntime> = {
        state: () => ({ ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "m" } }),
        runtime: () => runtime,
        start: () => Promise.resolve(),
    };

    let home = "";
    let machine = "";
    let volumes = "";
    let workspace = "";
    let runIds: string[] = [];
    let runCalls = 0;
    let originCalls = 0;
    let originRows: ArtifactOrigin[] = [];
    let runsFail = false;
    let roots: FsRouteOpts["volumeRoots"] = () => [];

    function picker(boot: ServerBoot<PoolRuntime> = readyBoot): ReturnType<typeof fsRoutes> {
        return fsRoutes(boot, {
            ...DEFAULT_FS_ROUTE_OPTS,
            acquireLock: () => ({ acquired: true }),
            homedir: () => machine,
            volumeRoots: () => roots(),
            listRuns: (_pool, _analysisId, page): ReturnType<FsRouteOpts["listRuns"]> => {
                runCalls += 1;
                expect(page).toEqual({ limit: 10 });
                // A test row names the run id only, which is the one field that the places read uses.
                return runsFail ? errAsync({ type: "query_failed", op: "test", cause: "down" }) : okAsync(runIds.map((runId) => ({ runId })));
            },
            artifactOrigins: (): ReturnType<FsRouteOpts["artifactOrigins"]> => {
                originCalls += 1;
                return okAsync(originRows);
            },
        });
    }

    async function places(query = "", boot?: ServerBoot<PoolRuntime>): Promise<z.infer<typeof placesBody>> {
        const response = await picker(boot).request(`/places${query}`);
        expect(response.status).toBe(200);
        return placesBody.parse(await jsonBody(response));
    }

    function itemsOf(body: z.infer<typeof placesBody>, id: string): z.infer<typeof placeItemBody>[] {
        const found = body.sections.find((section) => section.id === id);
        expect(found).toBeDefined();
        return found?.items ?? [];
    }

    function addAnalysis(id: string, slug: string, withFolder: boolean): void {
        insertTestAnalysis({ id, createdAt: 1, updatedAt: 1, name: asStr256(`Name ${slug}`), slug, anchorId: "A1", projectId: "p1" });
        if (withFolder) mkdirSync(join(home, ".inflexa", "analyses", slug), { recursive: true });
    }

    beforeEach(async () => {
        freshDb();
        invalidateWorkspaceRoot();
        runIds = [];
        runCalls = 0;
        originCalls = 0;
        originRows = [];
        runsFail = false;
        roots = () => [];
        home = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-fs-places-")));
        machine = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-fs-places-home-")));
        volumes = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-fs-places-volumes-")));
        (await writeMarker(home, "A1"))._unsafeUnwrap();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "a1", createdAt: 1, updatedAt: 1, name: asStr256("Study"), slug: "study", anchorId: "A1", projectId: "p1" });
        workspace = (await workspaceRootForAnalysisId("a1"))._unsafeUnwrap();
        mkdirSync(workspace, { recursive: true });
    });

    afterEach(() => {
        invalidateWorkspaceRoot();
        for (const folder of [home, machine, volumes]) rmSync(folder, { recursive: true, force: true });
    });

    describe("the sections", () => {
        test("gives the sections without an analysis in order, each present", async () => {
            const body = await places();
            expect(body.sections.map((section) => section.id)).toEqual(["favorites", "locations", "otherAnalyses", "drives"]);
        });

        test("gives the analysis section first with an analysis", async () => {
            const body = await places("?analysisId=a1");
            expect(body.sections.map((section) => section.id)).toEqual(["analysis", "favorites", "locations", "otherAnalyses", "drives"]);
        });

        test("404 `not_found` for an unknown analysis", async () => {
            const response = await picker().request("/places?analysisId=nope");
            expect(response.status).toBe(404);
            expect(await errorBody(response)).toHaveProperty("error", "not_found");
        });
    });

    describe("the places of the machine", () => {
        test("gives the home folder and the standard folders that exist, and no item for a missing Downloads", async () => {
            mkdirSync(join(machine, "Desktop"));
            mkdirSync(join(machine, "Documents"));
            const body = await places();
            expect(itemsOf(body, "locations")).toEqual([
                { kind: "home", label: basename(machine), path: machine },
                { kind: "desktop", label: "Desktop", path: join(machine, "Desktop") },
                { kind: "documents", label: "Documents", path: join(machine, "Documents") },
            ]);
        });

        test("gives no item for a standard name that is a file", async () => {
            writeFileSync(join(machine, "Downloads"), "x");
            expect(itemsOf(await places(), "locations").map((item) => item.kind)).toEqual(["home"]);
        });

        test("gives a pin with its id, and a lost pin with the stored path", async () => {
            mkdirSync(join(root, "kept"));
            mkdirSync(join(root, "old"));
            const kept = addPin({ path: join(root, "kept"), label: "Kept", isDir: true })._unsafeUnwrap().pin;
            const old = addPin({ path: join(root, "old"), label: null, isDir: true })._unsafeUnwrap().pin;
            rmSync(join(root, "old"), { recursive: true });

            expect(itemsOf(await places(), "favorites")).toEqual([
                { kind: "pin", label: "Kept", path: join(root, "kept"), pinId: kept.id, lost: false },
                { kind: "pin", label: "old", path: join(root, "old"), pinId: old.id, lost: true },
            ]);
        });

        test("gives the first 50 pins", async () => {
            for (let i = 0; i < 55; i += 1) addPin({ path: join(root, `pin-${String(i).padStart(2, "0")}`), label: null, isDir: true })._unsafeUnwrap();
            const items = itemsOf(await places(), "favorites");
            expect(items).toHaveLength(50);
            expect(items[0]).toMatchObject({ path: join(root, "pin-00"), lost: true });
        });

        test("gives the other analyses with a folder, and not the analysis of the request", async () => {
            addAnalysis("a2", "second", true);
            addAnalysis("a3", "no-folder", false);

            const other = itemsOf(await places("?analysisId=a1"), "otherAnalyses");
            expect(other).toEqual([{ kind: "analysis", label: "Name second", path: join(home, ".inflexa", "analyses", "second") }]);

            const all = itemsOf(await places(), "otherAnalyses").map((item) => item.kind === "analysis" && item.label);
            expect(all.sort()).toEqual(["Name second", "Study"]);
        });

        test("gives the other analyses newest first by activity", async () => {
            addAnalysis("a2", "second", true);
            addAnalysis("a3", "third", true);
            addAnalysis("a4", "fourth", true);
            recordAnalysisActivity("a3", 5_000)._unsafeUnwrap();
            recordAnalysisActivity("a2", 4_000)._unsafeUnwrap();
            recordAnalysisActivity("a4", 3_000)._unsafeUnwrap();

            const labels = itemsOf(await places("?analysisId=a1"), "otherAnalyses").map((item) => item.kind === "analysis" && item.label);

            expect(labels).toEqual(["Name third", "Name second", "Name fourth"]);
        });

        test("gives at most 20 other analyses from a fixture past the cap", async () => {
            for (let i = 0; i < 25; i += 1) addAnalysis(`b${i}`, `extra-${i}`, true);
            expect(itemsOf(await places("?analysisId=a1"), "otherAnalyses")).toHaveLength(20);
            expect(itemsOf(await places(), "otherAnalyses")).toHaveLength(20);
        });

        test("gives the volumes in name order and drops a link to the system root", async () => {
            mkdirSync(join(volumes, "lab-share"));
            mkdirSync(join(volumes, "archive"));
            writeFileSync(join(volumes, "notes.txt"), "x");
            symlinkSync("/", join(volumes, "Macintosh HD"));
            roots = () => [{ path: volumes, kind: "parent" }];

            expect(itemsOf(await places(), "drives")).toEqual([
                { kind: "drive", label: "archive", path: join(volumes, "archive") },
                { kind: "drive", label: "lab-share", path: join(volumes, "lab-share") },
            ]);
        });

        test("gives a volume root as one drive with its real path", async () => {
            mkdirSync(join(volumes, "d"));
            roots = () => [{ path: join(volumes, "d"), kind: "volume" }];
            expect(itemsOf(await places(), "drives")).toEqual([{ kind: "drive", label: "d", path: join(volumes, "d") }]);
        });

        test("gives two roots that lead to one volume as the drive of the first candidate by name", async () => {
            mkdirSync(join(volumes, "real-vol"));
            symlinkSync(join(volumes, "real-vol"), join(volumes, "alias"));
            roots = () => [
                { path: join(volumes, "real-vol"), kind: "volume" },
                { path: join(volumes, "alias"), kind: "volume" },
            ];

            expect(itemsOf(await places(), "drives")).toEqual([{ kind: "drive", label: "alias", path: join(volumes, "real-vol") }]);
        });

        test("gives at most 20 drives from a fixture past the cap, in name order", async () => {
            for (let i = 0; i < 25; i += 1) mkdirSync(join(volumes, `vol-${String(i).padStart(2, "0")}`));
            roots = () => [{ path: volumes, kind: "parent" }];
            const items = itemsOf(await places(), "drives");
            expect(items).toHaveLength(20);
            expect(items.map((item) => item.kind === "drive" && item.label)).toEqual(Array.from({ length: 20 }, (_, i) => `vol-${String(i).padStart(2, "0")}`));
        });

        test("gives an empty section and answers 200 when no volume folder exists", async () => {
            roots = () => [
                { path: join(volumes, "no-media"), kind: "parent" },
                { path: join(volumes, "no-drive"), kind: "volume" },
            ];
            expect(itemsOf(await places(), "drives")).toEqual([]);
        });
    });

    describe("the volume roots of each platform", () => {
        const platform = process.platform;

        function onPlatform(name: NodeJS.Platform): readonly { path: string; kind: string }[] {
            Object.defineProperty(process, "platform", { value: name });
            return DEFAULT_FS_ROUTE_OPTS.volumeRoots();
        }

        afterEach(() => {
            Object.defineProperty(process, "platform", { value: platform });
        });

        test("macOS reads the entries of /Volumes", () => {
            expect(onPlatform("darwin")).toEqual([{ path: "/Volumes", kind: "parent" }]);
        });

        test("Linux reads the user folders of /media and /run/media, and /mnt", () => {
            const user = userInfo().username;
            expect(onPlatform("linux")).toEqual([
                { path: join("/media", user), kind: "parent" },
                { path: join("/run/media", user), kind: "parent" },
                { path: "/mnt", kind: "parent" },
            ]);
        });

        test("Windows tests the root of each drive letter", () => {
            const found = onPlatform("win32");
            expect(found).toHaveLength(26);
            expect(found[0]).toEqual({ path: "A:\\", kind: "volume" });
            expect(found[25]).toEqual({ path: "Z:\\", kind: "volume" });
        });
    });

    describe("the places of an analysis", () => {
        function declare(path: string, isDir = false): void {
            attachTestSource("a1", path, isDir);
        }

        function sourcesOf(body: z.infer<typeof placesBody>): Extract<z.infer<typeof placeItemBody>, { kind: "sources" }> {
            const item = itemsOf(body, "analysis").find((found) => found.kind === "sources");
            if (item?.kind !== "sources") throw new Error("the analysis section has no sources item");
            return item;
        }

        test("gives the workspace, the sources, the run, and the step in order (scenario: A run with its step)", async () => {
            mkdirSync(join(workspace, "runs", "r1", "s1"), { recursive: true });
            runIds = ["r1"];

            const body = await places("?analysisId=a1");

            expect(itemsOf(body, "analysis")).toEqual([
                { kind: "workspace", label: "Study", path: workspace },
                { kind: "sources", label: "Local files", count: 0, entries: [] },
                { kind: "run", label: "r1", path: join(workspace, "runs", "r1") },
                { kind: "step", label: "s1", path: join(workspace, "runs", "r1", "s1") },
            ]);
            expect(runCalls).toBe(1);
        });

        test("gives the runs newest first with their steps in name order, and skips hidden folders and files", async () => {
            for (const run of ["r2", "r1"]) {
                mkdirSync(join(workspace, "runs", run, "b"), { recursive: true });
                mkdirSync(join(workspace, "runs", run, "a"));
                mkdirSync(join(workspace, "runs", run, ".hidden"));
                writeFileSync(join(workspace, "runs", run, "synthesis.json"), "{}");
            }
            runIds = ["r2", "r1"];

            const items = itemsOf(await places("?analysisId=a1"), "analysis");

            expect(items.filter((item) => item.kind === "run" || item.kind === "step").map((item) => [item.kind, item.label])).toEqual([
                ["run", "r2"],
                ["step", "a"],
                ["step", "b"],
                ["run", "r1"],
                ["step", "a"],
                ["step", "b"],
            ]);
        });

        test("drops a run whose folder is absent", async () => {
            mkdirSync(join(workspace, "runs", "r1", "s1"), { recursive: true });
            runIds = ["gone", "r1"];
            const items = itemsOf(await places("?analysisId=a1"), "analysis");
            expect(items.filter((item) => item.kind === "run").map((item) => item.label)).toEqual(["r1"]);
        });

        test("gives at most 50 steps for a run", async () => {
            for (let i = 0; i < 55; i += 1) mkdirSync(join(workspace, "runs", "r1", `s-${String(i).padStart(2, "0")}`), { recursive: true });
            runIds = ["r1"];
            const steps = itemsOf(await places("?analysisId=a1"), "analysis").filter((item) => item.kind === "step");
            expect(steps).toHaveLength(50);
            expect(steps[49]?.label).toBe("s-49");
        });

        test("gives no run before the runtime boot is ready, and reads no ledger", async () => {
            mkdirSync(join(workspace, "runs", "r1", "s1"), { recursive: true });
            runIds = ["r1"];

            const items = itemsOf(await places("?analysisId=a1", idleBoot()), "analysis");

            expect(items.map((item) => item.kind)).toEqual(["workspace", "sources"]);
            expect(runCalls).toBe(0);
            expect(originCalls).toBe(0);
        });

        test("gives no run and still answers when the ledger read fails", async () => {
            mkdirSync(join(workspace, "runs", "r1", "s1"), { recursive: true });
            runIds = ["r1"];
            runsFail = true;

            const items = itemsOf(await places("?analysisId=a1"), "analysis");

            expect(items.map((item) => item.kind)).toEqual(["workspace", "sources"]);
            expect(runCalls).toBe(1);
        });

        test("gives no workspace item when the workspace folder does not exist", async () => {
            rmSync(workspace, { recursive: true });
            expect(itemsOf(await places("?analysisId=a1"), "analysis").map((item) => item.kind)).toEqual(["sources"]);
        });

        test("gives the count of all sources of the project and the entry of each one that exists (scenario: The inputs of the analysis)", async () => {
            writeFileSync(join(root, "a.csv"), "x");
            declare(join(root, "a.csv"));
            declare(join(root, "gone.csv"));

            const sources = sourcesOf(await places("?analysisId=a1"));

            expect(sources.count).toBe(2);
            expect(sources.entries).toHaveLength(1);
            expect(sources.entries[0]).toMatchObject({ name: "a.csv", path: join(root, "a.csv"), isSource: true, kind: "table", type: "file" });
        });

        test("gives the entries of the first 200 items in the order of their entries, and the count of all of them", async () => {
            for (let i = 0; i < 205; i += 1) {
                const path = join(root, `in-${String(i).padStart(3, "0")}.csv`);
                writeFileSync(path, "x");
                attachTestSource("a1", path, false);
            }

            const sources = sourcesOf(await places("?analysisId=a1"));

            expect(sources.count).toBe(205);
            expect(sources.entries).toHaveLength(200);
            expect(sources.entries.some((entry) => entry.name === "in-000.csv")).toBe(true);
            expect(sources.entries.some((entry) => entry.name === "in-204.csv")).toBe(false);
        });

        test("reads the runs one time and the origins one time for a request", async () => {
            const output = join(workspace, "runs", "r1", "s1", "output");
            mkdirSync(output, { recursive: true });
            writeFileSync(join(output, "de.csv"), "x");
            declare(join(output, "de.csv"));
            originRows = [{ path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1", size: 1 }];
            runIds = ["r1", "r2"];

            const sources = sourcesOf(await places("?analysisId=a1"));

            expect(sources.entries[0]).toMatchObject({ name: "de.csv", isSource: true, origin: { runId: "r1", stepId: "s1" } });
            expect(runCalls).toBe(1);
            expect(originCalls).toBe(1);
        });

        test("500 `internal_error` when the items cannot be read", async () => {
            const read = spyOn(await import("../../../db/primary_query.ts"), "listItems").mockImplementation(() =>
                err({ type: "query_failed", op: "test", cause: "down" }),
            );
            try {
                const response = await picker().request("/places?analysisId=a1");
                expect(response.status).toBe(500);
                expect(await errorBody(response)).toHaveProperty("error", "internal_error");
            } finally {
                read.mockRestore();
            }
        });
    });
});
