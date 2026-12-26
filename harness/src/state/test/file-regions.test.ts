/**
 * The regions of a file (`cortex_file_regions`). Each test of a scenario names its scenario of the `file-regions`
 * capability.
 */

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { FileRegionSchema, MAX_FILE_REGIONS, type DrawnRegion, type FileRegion, type RegionPlace } from "../../contracts/file-regions.js";
import type { Connectable } from "../../lib/db-result.js";
import {
    deleteFileRegion,
    deleteFileRegionsOfProject,
    listFileRegions,
    makeFileRegion,
    updateFileRegion,
    type NewRegionWrite,
    type RegionFile,
} from "../file-regions.js";
import { deleteIndexRootProfiles } from "../index-root-profiles.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("file-regions"));
});

afterEach(async () => {
    await drop();
});

const FILE: RegionFile = { projectId: "p1", fileKey: "k1", previousKeys: [] };

/** The same file after a move for which the host made a new key. */
const MOVED: RegionFile = { projectId: "p1", fileKey: "k2", previousKeys: ["k1"] };

const IMAGE: RegionPlace = {
    kind: "image",
    image: null,
    layers: [2, 2],
    corners: [
        [10.25, 20.5],
        [110.75, 20.5],
        [110.75, 90.125],
        [10.25, 90.125],
    ],
};

/** A scan with tilted slices: each corner has its own `z`. */
const OBLIQUE: RegionPlace = {
    kind: "volume",
    plane: "axial",
    corners: [
        [-12.5, 30.1, 4.7],
        [14.3, 30.1, 5.9],
        [14.3, -8.2, 11.01],
    ],
    through: [0.1, 0.2, 24.6],
};

const CELLS: RegionPlace = {
    kind: "cells",
    map: "umap",
    corners: [
        [0.1, -0.2],
        [1e-7, 3.3333333333333335],
        [-5.5, 0.30000000000000004],
    ],
};

function drawn(over: Partial<DrawnRegion> = {}): DrawnRegion {
    return { name: "Tumor", versionTag: "v1", place: IMAGE, ...over };
}

function writeOf(over: Partial<NewRegionWrite> = {}): NewRegionWrite {
    return { author: "u1", byAgent: false, region: drawn(), ...over };
}

async function make(over: Partial<NewRegionWrite> = {}, file: RegionFile = FILE): Promise<FileRegion> {
    return (await makeFileRegion(pool, file, writeOf(over)))._unsafeUnwrap();
}

async function refusalOf(over: Partial<NewRegionWrite> = {}, file: RegionFile = FILE): Promise<unknown> {
    return (await makeFileRegion(pool, file, writeOf(over)))._unsafeUnwrapErr();
}

async function read(file: RegionFile = FILE): Promise<FileRegion[]> {
    return (await listFileRegions(pool, file))._unsafeUnwrap();
}

async function namesOf(file: RegionFile = FILE): Promise<string[]> {
    return (await read(file)).map((region) => region.name);
}

/** Put `count` regions on a file in one statement, older than each region that a test makes. */
async function fill(count: number, file: RegionFile = FILE): Promise<void> {
    await pool.query({
        text: `INSERT INTO cortex_file_regions (id, project_id, file_key, name, place, by_agent, created_at, updated_at)
               SELECT gen_random_uuid(), $1, $2, 'r' || n, $3::jsonb, false, now() - interval '1 day', now() - interval '1 day'
               FROM generate_series(1, $4::int) AS n`,
        values: [file.projectId, file.fileKey, JSON.stringify(IMAGE), count],
    });
}

async function countRows(): Promise<number> {
    const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_file_regions");
    return rows[0]?.n ?? 0;
}

describe("a region is a named shape on a file", () => {
    it("gives each member of the region", async () => {
        const made = await make({ byAgent: true });
        expect(FileRegionSchema.strict().parse(made)).toEqual(made);
        expect(made).toEqual({
            id: made.id,
            name: "Tumor",
            versionTag: "v1",
            place: IMAGE,
            author: "u1",
            byAgent: true,
            createdAt: new Date(made.createdAt).toISOString(),
            updatedAt: made.createdAt,
        });
        expect(await read()).toEqual([made]);
    });

    it("keeps a null version tag and a null author", async () => {
        const made = await make({ author: null, region: drawn({ versionTag: null }) });
        expect(made).toMatchObject({ versionTag: null, author: null, byAgent: false });
        expect(await read()).toEqual([made]);
    });
});

describe("the place of a region has one unit for each kind", () => {
    // Scenarios: A rectangle on a layer of an image; An oblique scan.
    for (const [name, place] of [
        ["a rectangle on a layer of an image", IMAGE],
        ["an image with a name and all layers", { ...IMAGE, image: "DAPI", layers: null }],
        ["a volume on an oblique scan, through slices", OBLIQUE],
        ["a volume on one slice", { ...OBLIQUE, plane: "sagittal", through: null }],
        ["a map of cells", CELLS],
    ] as const satisfies readonly (readonly [string, RegionPlace])[]) {
        it(`${name} reads with an equal place`, async () => {
            const made = await make({ region: drawn({ place }) });
            expect(made.place).toEqual(place);
            expect((await read()).map((region) => region.place)).toEqual([place]);
        });
    }
});

describe("the regions belong to a project and to the key of a file", () => {
    it("reads the regions of one project and one key only", async () => {
        await make({ region: drawn({ name: "here" }) });
        const others: readonly RegionFile[] = [
            { ...FILE, projectId: "p2" },
            { ...FILE, fileKey: "K1" },
            { ...FILE, fileKey: "k10" },
        ];
        for (const file of others) expect(await read(file)).toEqual([]);
        expect(await namesOf()).toEqual(["here"]);
    });

    it("scenario: a renamed file", async () => {
        const made = await make();
        // The path is no part of the file of a region, thus the host gives the same file after a rename.
        expect(await read({ projectId: "p1", fileKey: "k1", previousKeys: [] })).toEqual([made]);
        const { rows } = await pool.query<{ column_name: string }>(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'cortex_file_regions' AND column_name IN ('path', 'owner_id', 'owner_kind')",
        );
        expect(rows).toEqual([]);
    });

    it("scenario: a new file at an old path", async () => {
        await make();
        expect(await read({ ...FILE, fileKey: "k9" })).toEqual([]);
    });

    it("scenario: a move to another drive before the next look", async () => {
        const before = await make({ region: drawn({ name: "before" }) });
        expect(await read(MOVED)).toEqual([before]);
        const after = await make({ region: drawn({ name: "after" }) }, MOVED);
        expect(await read(MOVED)).toEqual([before, after]);
        const { rows } = await pool.query<{ name: string; file_key: string }>("SELECT name, file_key FROM cortex_file_regions ORDER BY created_at");
        expect(rows).toEqual([
            { name: "before", file_key: "k1" },
            { name: "after", file_key: "k2" },
        ]);
    });

    it("gives each region one time when the previous key is the key", async () => {
        const made = await make();
        expect(await read({ ...FILE, previousKeys: ["k1"] })).toEqual([made]);
    });

    it("gives the regions on three keys of one file as one list, the oldest first", async () => {
        const second = { projectId: "p1", fileKey: "k2", previousKeys: ["k1"] };
        const third = { projectId: "p1", fileKey: "k3", previousKeys: ["k2", "k1"] };
        await make({ region: drawn({ name: "on k1" }) });
        await make({ region: drawn({ name: "on k2" }) }, second);
        await make({ region: drawn({ name: "on k3" }) }, third);

        expect(await namesOf(third)).toEqual(["on k1", "on k2", "on k3"]);
        // The key of a file that came back is also in the previous keys.
        expect(await namesOf({ ...third, previousKeys: ["k2", "k3", "k1", "k2"] })).toEqual(["on k1", "on k2", "on k3"]);
    });

    it("gives the oldest first", async () => {
        for (const name of ["c", "a", "b"]) await make({ region: drawn({ name }) });
        expect(await namesOf()).toEqual(["c", "a", "b"]);
    });

    it("gives regions of one time in the order of their ids", async () => {
        const ids = ["b", "a", "c"].map((letter) => `00000000-0000-4000-8000-00000000000${letter}`);
        for (const id of ids) await make({ id });
        await pool.query("UPDATE cortex_file_regions SET created_at = now()");
        expect((await read()).map((region) => region.id)).toEqual([...ids].sort());
    });

    it("scenario: two projects with one drive", async () => {
        const made = await make();
        const other = { projectId: "p2", regionId: made.id };
        expect(await read({ ...FILE, projectId: "p2" })).toEqual([]);
        expect((await updateFileRegion(pool, { ...other, name: "Mine" }))._unsafeUnwrap()).toBeNull();
        (await deleteFileRegion(pool, other))._unsafeUnwrap();
        expect(await read()).toEqual([made]);
    });

    it("renames a region, and records the time of the change", async () => {
        const made = await make();
        const renamed = (await updateFileRegion(pool, { projectId: "p1", regionId: made.id, name: "Necrosis" }))._unsafeUnwrap();
        expect(renamed).toEqual({ ...made, name: "Necrosis", updatedAt: renamed?.updatedAt ?? "" });
        expect(Date.parse(renamed?.updatedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(made.updatedAt));
        const { rows } = await pool.query<{ later: boolean }>("SELECT updated_at > created_at AS later FROM cortex_file_regions");
        expect(rows).toEqual([{ later: true }]);
        expect(await namesOf()).toEqual(["Necrosis"]);
    });

    it("scenario: An outline that a person corrects", async () => {
        const made = await make({ author: "ada", byAgent: true });
        const place: RegionPlace = {
            ...IMAGE,
            layers: null,
            corners: [
                [0, 0],
                [4, 0],
                [4, 4.5],
            ],
        };
        const region = { projectId: "p1", regionId: made.id };

        const moved = (await updateFileRegion(pool, { ...region, place }))._unsafeUnwrap();
        expect(moved).toEqual({ ...made, place, updatedAt: moved?.updatedAt ?? "" });
        const both = (await updateFileRegion(pool, { ...region, name: "Edge", place: IMAGE }))._unsafeUnwrap();

        const expected = { ...made, name: "Edge", updatedAt: both?.updatedAt ?? "" };
        expect(both).toEqual(expected);
        expect(await read()).toEqual([expected]);
    });

    it("scenario: A place of another kind", async () => {
        const made = await make();
        const place: RegionPlace = { kind: "cells", map: "umap", corners: IMAGE.corners };

        const refused = await updateFileRegion(pool, { projectId: "p1", regionId: made.id, name: "Edge", place });

        expect(refused._unsafeUnwrapErr()).toEqual({ type: "region_kind_fixed" });
        expect(await read()).toEqual([made]);
        expect((await updateFileRegion(pool, { projectId: "p1", regionId: randomUUID(), place }))._unsafeUnwrap()).toBeNull();
    });

    it("deletes one region", async () => {
        const made = await make({ region: drawn({ name: "gone" }) });
        await make({ region: drawn({ name: "stays" }) });
        (await deleteFileRegion(pool, { projectId: "p1", regionId: made.id }))._unsafeUnwrap();
        expect(await namesOf()).toEqual(["stays"]);
    });

    it("scenario: a rename of a region that is gone", async () => {
        await make();
        for (const regionId of [randomUUID(), "region-7", "", "a\u0000b"]) {
            expect((await updateFileRegion(pool, { projectId: "p1", regionId, name: "x" }))._unsafeUnwrap()).toBeNull();
            (await deleteFileRegion(pool, { projectId: "p1", regionId }))._unsafeUnwrap();
        }
        expect(await namesOf()).toEqual(["Tumor"]);
    });

    it("keeps no key of more than 200 characters, and no empty one", async () => {
        for (const fileKey of ["", "k".repeat(201)]) {
            expect(await refusalOf({}, { ...FILE, fileKey })).toMatchObject({
                type: "constraint_violation",
                constraint: "cortex_file_regions_file_key_check",
            });
        }
        await make({}, { ...FILE, fileKey: "k".repeat(200) });
        expect(await countRows()).toBe(1);
    });
});

describe("a value that the schema of a region refuses", () => {
    const bad: RegionPlace = { kind: "cells", map: "umap", corners: [[0, 0]] };
    const none: Connectable = { connect: () => Promise.reject(new Error("no connection")) };

    function expectRefusedBySchema(error: unknown): void {
        expect(error).toMatchObject({ type: "constraint_violation" });
        expect(error).toHaveProperty("cause.name", "ZodError");
    }

    it("is no new region, and no statement runs", async () => {
        const refused = await makeFileRegion(none, FILE, writeOf({ region: drawn({ place: bad }) }));

        expectRefusedBySchema(refused._unsafeUnwrapErr());
    });

    it.each([
        ["a place with one corner", { place: bad }],
        ["an empty name", { name: "" }],
        ["neither a name nor a place", {}],
    ])("is no change of a region: %s", async (_, change) => {
        const made = await make();

        const refused = await updateFileRegion(pool, { projectId: "p1", regionId: made.id, ...change });

        expectRefusedBySchema(refused._unsafeUnwrapErr());
        expect(await read()).toEqual([made]);
    });
});

describe("the key of a region", () => {
    it("has the collation of the key of an item", async () => {
        const { rows } = await pool.query<{ collation_name: string | null }>(
            `SELECT collation_name FROM information_schema.columns
             WHERE table_schema = current_schema() AND (table_name, column_name) IN (('cortex_file_regions', 'file_key'), ('cortex_items', 'file_id'))`,
        );
        expect(rows).toEqual([{ collation_name: null }, { collation_name: null }]);
    });
});

describe("a file has at most 200 regions in a project", () => {
    it("refuses the region past the limit, and counts each key alone", async () => {
        await fill(MAX_FILE_REGIONS - 1);
        await make({ region: drawn({ name: "last" }) });
        expect(await refusalOf()).toEqual({ type: "region_limit_reached" });
        expect(await read()).toHaveLength(MAX_FILE_REGIONS);
        await make({}, { ...FILE, projectId: "p2" });
        await make({}, { ...FILE, fileKey: "k9" });
    });

    it("counts the key and the previous key together", async () => {
        await fill(MAX_FILE_REGIONS - 1);
        await make({}, MOVED);
        expect(await refusalOf({}, MOVED)).toEqual({ type: "region_limit_reached" });
        expect(await countRows()).toBe(MAX_FILE_REGIONS);
    });

    /** A pool whose transaction stops before its `COMMIT` until the test releases it. */
    function heldAtCommit(): { readonly held: Connectable; readonly reached: Promise<number>; readonly release: () => void } {
        const reached = Promise.withResolvers<number>();
        const released = Promise.withResolvers<undefined>();
        const held: Connectable = {
            async connect() {
                const client = await pool.connect();
                const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
                return {
                    query: async (text, values) => {
                        if (text === "COMMIT") {
                            reached.resolve(rows[0]?.pid ?? 0);
                            await released.promise;
                        }
                        return client.query(text, values);
                    },
                    release: (destroy) => client.release(destroy),
                };
            },
        };
        return { held, reached: reached.promise, release: () => released.resolve(undefined) };
    }

    /** Resolve when a backend waits for a lock of the backend `pid`. */
    async function blockedBehind(pid: number): Promise<void> {
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
            const { rows } = await pool.query("SELECT FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid]);
            if (rows.length > 0) return;
            await sleep(10);
        }
    }

    async function lastOneOfTwo(one: RegionFile, other: RegionFile): Promise<void> {
        await fill(MAX_FILE_REGIONS - 1);
        const { held, reached, release } = heldAtCommit();

        const first = makeFileRegion(held, one, writeOf({ author: "u1" })).match(
            (region) => region.author,
            (error) => error.type,
        );
        const pid = await reached;
        const second = makeFileRegion(pool, other, writeOf({ author: "u2" })).match(
            (region) => region.author,
            (error) => error.type,
        );
        // The second write either waits for the first one, or it ends beside it.
        await Promise.race([second, blockedBehind(pid)]);
        release();

        expect(await first).toBe("u1");
        expect(await second).toBe("region_limit_reached");
        expect(await countRows()).toBe(MAX_FILE_REGIONS);
    }

    it("scenario: two persons draw the last one", async () => {
        await lastOneOfTwo(FILE, FILE);
    });

    it("scenario: two persons draw the last one, and only one of them knows the previous key", async () => {
        // The first one writes under the previous key, which each of the two counts.
        await lastOneOfTwo(FILE, MOVED);
    });

    it("scenario: two persons draw the last one, and the key of the first one is an older previous key of the other", async () => {
        await lastOneOfTwo(FILE, { projectId: "p1", fileKey: "k3", previousKeys: ["k2", "k1"] });
    });
});

describe("a caller that runs again gives the id of the region", () => {
    it("gives the region of the first call after the file got a new key", async () => {
        const id = randomUUID();
        const first = await make({ id });
        expect(await make({ id }, MOVED)).toEqual(first);
        expect(await countRows()).toBe(1);
    });

    it("gives the region of the first call, and writes nothing", async () => {
        const id = randomUUID();
        const first = await make({ id });
        const again = await make({ id, author: "u2", byAgent: true, region: drawn({ name: "Other", place: CELLS }) });
        expect(first.id).toBe(id);
        expect(again).toEqual(first);
        expect(await read()).toEqual([first]);
    });

    it("gives the region of the first call also at the limit", async () => {
        const id = randomUUID();
        await fill(MAX_FILE_REGIONS - 1);
        const first = await make({ id });
        expect(await make({ id })).toEqual(first);
        expect(await countRows()).toBe(MAX_FILE_REGIONS);
    });

    it("fails for an id of another file or project, and gives no region of it", async () => {
        const id = randomUUID();
        const first = await make({ id });
        for (const file of [
            { ...FILE, projectId: "p2" },
            { ...FILE, fileKey: "k9" },
        ]) {
            expect(await refusalOf({ id }, file)).toMatchObject({ type: "constraint_violation", constraint: "cortex_file_regions_pkey" });
            expect(await read(file)).toEqual([]);
        }
        expect(await read()).toEqual([first]);
    });
});

describe("only a person and the end of a project delete a region", () => {
    it("scenario: a drive that a project mounts again", async () => {
        const made = await make();
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('src1', 'pending')");

        expect((await deleteIndexRootProfiles(pool, ["src1"]))._unsafeUnwrap()).toBe(1);

        expect(await read()).toEqual([made]);
    });

    it("deletes each region of a project, and no other", async () => {
        await make();
        await make({}, { ...FILE, fileKey: "k9" });
        const kept = await make({}, { ...FILE, projectId: "p2" });

        (await deleteFileRegionsOfProject(pool, "p1"))._unsafeUnwrap();

        expect(await countRows()).toBe(1);
        expect(await read({ ...FILE, projectId: "p2" })).toEqual([kept]);
    });
});
