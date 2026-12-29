/**
 * The regions of a file (`cortex_file_regions`). Each test of a scenario names its scenario of the `file-regions`
 * capability.
 */

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import {
    FileRegionSchema,
    MAX_FILE_REGIONS,
    MAX_FILE_REGION_BYTES,
    MAX_REGION_CORNERS,
    type DrawnRegion,
    type FileRegion,
    type RegionPair,
    type RegionPlace,
    type RegionPoint,
    type UpdateFileRegion,
} from "../../contracts/file-regions.js";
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

const FILE: RegionFile = { projectId: "p1", fileKey: "k1" };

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

function rowsOf(...values: string[]): RegionPlace {
    return { kind: "table", sheet: null, nameColumn: "gene", rule: { kind: "values", column: "gene", values } };
}

const CELL_GROUPS: RegionPlace = { kind: "cell_groups", column: "leiden", values: ["3", "7"] };

/** An outline of the most corners. Each `n` gives another one. */
function outline(n: number): RegionPair[] {
    return Array.from({ length: MAX_REGION_CORNERS }, (_, corner): RegionPair => [n + corner + 0.25, corner + 0.5]);
}

/** A region on an image with these outlines, the first one as `corners`. */
function imageOf([corners, ...more]: readonly RegionPair[][]): RegionPlace {
    return { kind: "image", image: null, layers: [2, 2], corners: corners ?? [], moreOutlines: more.length === 0 ? undefined : more };
}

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

async function oldest(): Promise<FileRegion> {
    const [region] = await read();
    if (region === undefined) throw new Error("the file has no region");
    return region;
}

async function namesOf(file: RegionFile = FILE): Promise<string[]> {
    return (await read(file)).map((region) => region.name);
}

/** Put `count` regions on a file in one statement, older than each region that a test makes. */
async function fill(count: number, file: RegionFile = FILE, place: RegionPlace = IMAGE): Promise<void> {
    await pool.query({
        text: `INSERT INTO cortex_file_regions (id, project_id, file_key, name, place, by_agent, created_at, updated_at)
               SELECT gen_random_uuid(), $1, $2, 'r' || n, $3::jsonb, false, now() - interval '1 day', now() - interval '1 day'
               FROM generate_series(1, $4::int) AS n`,
        values: [file.projectId, file.fileKey, JSON.stringify(place), count],
    });
}

function rename(region: FileRegion, name: string, db: Connectable = pool) {
    return updateFileRegion(db, { projectId: FILE.projectId, regionId: region.id, updatedAt: region.updatedAt, name });
}

/** A pool whose connections run `setting` first, and close at their release. */
function sessionWith(setting: string): Connectable {
    return {
        async connect() {
            const client = await pool.connect();
            try {
                await client.query(setting);
                return { query: client.query.bind(client), release: () => client.release(true) };
            } catch (error) {
                client.release(true);
                throw error;
            }
        },
    };
}

async function countRows(): Promise<number> {
    const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_file_regions");
    return rows[0]?.n ?? 0;
}

function heldAtCommit(db: Connectable = pool): { readonly held: Connectable; readonly reached: Promise<number>; readonly release: () => void } {
    const reached = Promise.withResolvers<number>();
    const released = Promise.withResolvers<undefined>();
    const held: Connectable = {
        async connect() {
            const client = await db.connect();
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

/** Run `second` while the commit of `first` waits, and give both answers. */
async function atOnce<A, B>(first: (db: Connectable) => PromiseLike<A>, second: () => PromiseLike<B>, db: Connectable = pool): Promise<[A, B]> {
    const { held, reached, release } = heldAtCommit(db);
    const one = Promise.resolve(first(held));
    const pid = await reached;
    const other = Promise.resolve(second());
    // The second write either waits for the first one, or it ends beside it.
    await Promise.race([other, blockedBehind(pid)]);
    release();
    return Promise.all([one, other]);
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
        ["scenario: Two clusters", CELL_GROUPS],
    ] as const satisfies readonly (readonly [string, RegionPlace])[]) {
        it(`${name} reads with an equal place`, async () => {
            const made = await make({ region: drawn({ place }) });
            expect(made.place).toEqual(place);
            expect((await read()).map((region) => region.place)).toEqual([place]);
        });
    }
});

describe("a region can have many outlines", () => {
    it("scenario: The largest nuclei", async () => {
        const place = imageOf(Array.from({ length: 50 }, (_, n) => outline(n)));

        await make({ region: drawn({ place }) });

        expect((await read()).map((region) => region.place)).toEqual([place]);
    });

    it("scenario: A person who adds an outline", async () => {
        const made = await make({ author: "ada", region: drawn({ place: CELLS }) });
        const place: RegionPlace = {
            ...CELLS,
            moreOutlines: [
                [
                    [2, 2],
                    [3, 2],
                    [3, 3],
                ],
            ],
        };

        (await updateFileRegion(pool, { projectId: "p1", regionId: made.id, updatedAt: made.updatedAt, place, versionTag: "v2" }))._unsafeUnwrap();

        expect((await read()).map(({ id, author, place }) => ({ id, author, place }))).toEqual([{ id: made.id, author: "ada", place }]);
    });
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
        expect(await read({ projectId: "p1", fileKey: "k1" })).toEqual([made]);
        const { rows } = await pool.query<{ column_name: string }>(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'cortex_file_regions' AND column_name IN ('path', 'owner_id', 'owner_kind')",
        );
        expect(rows).toEqual([]);
    });

    it("scenario: a new file at an old path", async () => {
        await make();
        expect(await read({ ...FILE, fileKey: "k9" })).toEqual([]);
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
        expect((await updateFileRegion(pool, { ...other, updatedAt: made.updatedAt, name: "Mine" }))._unsafeUnwrap()).toBeNull();
        (await deleteFileRegion(pool, other))._unsafeUnwrap();
        expect(await read()).toEqual([made]);
    });

    it("renames a region, keeps its version tag, and records the time of the change", async () => {
        const made = await make();
        const renamed = (await rename(made, "Necrosis"))._unsafeUnwrap();
        expect(renamed).toEqual({ ...made, name: "Necrosis", updatedAt: renamed?.updatedAt ?? "" });
        expect(Date.parse(renamed?.updatedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(made.updatedAt));
        const { rows } = await pool.query<{ later: boolean }>("SELECT updated_at > created_at AS later FROM cortex_file_regions");
        expect(rows).toEqual([{ later: true }]);
        expect<(FileRegion | null)[]>(await read()).toEqual([renamed]);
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

        const moved = (await updateFileRegion(pool, { ...region, updatedAt: made.updatedAt, place, versionTag: "v2" }))._unsafeUnwrap();
        expect(moved).toEqual({ ...made, place, versionTag: "v2", updatedAt: moved?.updatedAt ?? "" });
        expect<(FileRegion | null)[]>(await read()).toEqual([moved]);
        const both = (
            await updateFileRegion(pool, { ...region, updatedAt: moved?.updatedAt ?? "", name: "Edge", place: IMAGE, versionTag: "v3" })
        )._unsafeUnwrap();

        const expected = { ...made, name: "Edge", versionTag: "v3", updatedAt: both?.updatedAt ?? "" };
        expect(both).toEqual(expected);
        expect(await read()).toEqual([expected]);
    });

    it("clears the version tag when a new place has no version", async () => {
        const made = await make();
        const place: RegionPlace = { ...IMAGE, layers: null };

        const moved = (
            await updateFileRegion(pool, { projectId: "p1", regionId: made.id, updatedAt: made.updatedAt, place, versionTag: null })
        )._unsafeUnwrap();

        expect(moved).toMatchObject({ place, versionTag: null });
        expect<(FileRegion | null)[]>(await read()).toEqual([moved]);
    });

    it("scenario: A place of another kind", async () => {
        const made = await make();
        const place: RegionPlace = { kind: "cells", map: "umap", corners: IMAGE.corners };

        const refused = await updateFileRegion(pool, { projectId: "p1", regionId: made.id, updatedAt: made.updatedAt, name: "Edge", place, versionTag: "v2" });

        expect(refused._unsafeUnwrapErr()).toEqual({ type: "region_kind_fixed" });
        expect(await read()).toEqual([made]);
        expect(
            (await updateFileRegion(pool, { projectId: "p1", regionId: randomUUID(), updatedAt: made.updatedAt, place, versionTag: "v2" }))._unsafeUnwrap(),
        ).toBeNull();
    });

    it("deletes one region", async () => {
        const made = await make({ region: drawn({ name: "gone" }) });
        await make({ region: drawn({ name: "stays" }) });
        (await deleteFileRegion(pool, { projectId: "p1", regionId: made.id }))._unsafeUnwrap();
        expect(await namesOf()).toEqual(["stays"]);
    });

    it("scenario: a rename of a region that is gone", async () => {
        const { updatedAt } = await make();
        for (const regionId of [randomUUID(), "region-7", "", "a\u0000b"]) {
            expect((await updateFileRegion(pool, { projectId: "p1", regionId, updatedAt, name: "x" }))._unsafeUnwrap()).toBeNull();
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
        ["a place with one corner", { place: bad, versionTag: "v2" }],
        ["an empty name", { name: "" }],
        ["neither a name nor a place", {}],
    ])("is no change of a region: %s", async (_, change) => {
        const made = await make();

        const refused = await updateFileRegion(pool, { projectId: "p1", regionId: made.id, updatedAt: made.updatedAt, ...change });

        expectRefusedBySchema(refused._unsafeUnwrapErr());
        expect(await read()).toEqual([made]);
    });
});

describe("the key of a region", () => {
    it("has the collation of the key of an item", async () => {
        const { rows } = await pool.query<{ collation_name: string | null }>(
            `SELECT collation_name FROM information_schema.columns
             WHERE table_schema = current_schema() AND (table_name, column_name) IN (('cortex_file_regions', 'file_key'), ('cortex_listed_files', 'file_key'))`,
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

    async function lastOneOfTwo(one: RegionFile, other: RegionFile): Promise<void> {
        await fill(MAX_FILE_REGIONS - 1);
        const write = (db: Connectable, file: RegionFile, author: string) =>
            makeFileRegion(db, file, writeOf({ author })).match(
                (region) => region.author,
                (error) => error.type,
            );

        const answers = await atOnce(
            (held) => write(held, one, "u1"),
            () => write(pool, other, "u2"),
        );

        expect(answers).toEqual(["u1", "region_limit_reached"]);
        expect(await countRows()).toBe(MAX_FILE_REGIONS);
    }

    it("scenario: two persons draw the last one", async () => {
        await lastOneOfTwo(FILE, FILE);
    });
});

describe("the places of the regions of one file have at most 1 MiB", () => {
    /** The places of this many bytes that fill the limit exactly. */
    const PARTS = 16;
    const PART = MAX_FILE_REGION_BYTES / PARTS;
    const TOO_LARGE = { type: "region_size_limit_reached" } as const;

    async function bytesOf(place: RegionPlace): Promise<number> {
        const { rows } = await pool.query<{ n: number }>("SELECT octet_length($1::jsonb::text) AS n", [JSON.stringify(place)]);
        return rows[0]?.n ?? 0;
    }

    /** A place of a table that has `bytes` bytes as the database stores it. */
    async function placeOf(bytes: number): Promise<RegionPlace> {
        return rowsOf("g".repeat(bytes - (await bytesOf(rowsOf("")))));
    }

    async function makeRows(bytes: number, file: RegionFile = FILE): Promise<FileRegion> {
        return make({ region: drawn({ place: await placeOf(bytes) }) }, file);
    }

    async function fillParts(count: number, file: RegionFile = FILE): Promise<void> {
        await fill(count, file, await placeOf(PART));
    }

    async function fileBytes(): Promise<number> {
        const { rows } = await pool.query<{ n: number }>(
            `SELECT sum(octet_length(place::text))::int AS n FROM cortex_file_regions
             WHERE project_id = $1 AND file_key = $2`,
            [FILE.projectId, FILE.fileKey],
        );
        return rows[0]?.n ?? 0;
    }

    type Change = Omit<UpdateFileRegion, "updatedAt">;

    function change(region: Pick<FileRegion, "id" | "updatedAt">, over: Change, db: Connectable = pool) {
        return updateFileRegion(db, { projectId: FILE.projectId, regionId: region.id, updatedAt: region.updatedAt, ...over });
    }

    function outcomeOfMake(db: Connectable, place: RegionPlace) {
        return makeFileRegion(db, FILE, writeOf({ region: drawn({ place }) })).match(
            () => "written",
            (error) => error.type,
        );
    }

    function outcomeOfChange(db: Connectable, region: FileRegion, place: RegionPlace) {
        return change(region, { place, versionTag: "v2" }, db).match(
            () => "written",
            (error) => error.type,
        );
    }

    it("permits the region that fills the limit exactly", async () => {
        await fillParts(PARTS - 1);
        await makeRows(PART);
        expect(await fileBytes()).toBe(MAX_FILE_REGION_BYTES);
    });

    it("refuses a region one byte past the limit, and writes nothing", async () => {
        await fillParts(PARTS - 1);
        const room = PART - (await bytesOf(rowsOf("")));
        const longer = rowsOf("g".repeat(room + 1));
        // The characters of a place that fits, with one of two bytes.
        const wider = rowsOf("é" + "g".repeat(room - 1));

        for (const place of [longer, wider]) {
            expect(await bytesOf(place)).toBe(PART + 1);
            expect(await refusalOf({ region: drawn({ place }) })).toEqual(TOO_LARGE);
        }
        expect(await countRows()).toBe(PARTS - 1);
    });

    it("refuses the region past a file at the limit, and counts each file of each project alone", async () => {
        await fillParts(PARTS);
        expect(await refusalOf({ region: drawn({ place: rowsOf("TP53") }) })).toEqual(TOO_LARGE);
        expect(await countRows()).toBe(PARTS);
        await makeRows(PART, { ...FILE, projectId: "p2" });
        await makeRows(PART, { ...FILE, fileKey: "k9" });
    });

    /**
     * Put regions of many outlines on the file, until the room that is left is less than one outline. Give the first one
     * and its outlines.
     */
    async function fillWithOutlines(): Promise<{ readonly first: FileRegion; readonly outlines: RegionPair[][] }> {
        const copies = (count: number): RegionPair[][] => Array.from({ length: count }, () => outline(0));
        const outlines = copies(40);
        const [part, two, three] = await Promise.all([outlines, copies(2), copies(3)].map((each) => bytesOf(imageOf(each))));
        const count = Math.floor(MAX_FILE_REGION_BYTES / (part ?? 0));
        const room = MAX_FILE_REGION_BYTES - (count - 1) * (part ?? 0);
        const last = 2 + Math.floor((room - (two ?? 0)) / ((three ?? 0) - (two ?? 0)));

        const first = await make({ region: drawn({ place: imageOf(outlines) }) });
        await fill(count - 2, FILE, imageOf(outlines));
        await make({ region: drawn({ place: imageOf(copies(last)) }) });
        return { first, outlines };
    }

    it("counts the outlines of the regions on an image", async () => {
        await fillWithOutlines();
        const rows = await countRows();

        expect(await refusalOf({ region: drawn({ place: imageOf([outline(0)]) }) })).toEqual(TOO_LARGE);
        expect(await countRows()).toBe(rows);
    });

    it("scenario: Many outlines at the limit", async () => {
        const { first, outlines } = await fillWithOutlines();
        const before = await read();

        const refused = await change(first, { name: "More", place: imageOf([...outlines, outline(0)]), versionTag: "v2" });

        expect(refused._unsafeUnwrapErr()).toEqual(TOO_LARGE);
        expect(await read()).toEqual(before);
    });

    it("refuses the outlines of a person who saves over a change of another person, also past the limit", async () => {
        const { first, outlines } = await fillWithOutlines();
        const renamed = (await change(first, { name: "Renamed" }))._unsafeUnwrap();
        const before = await read();

        for (const more of [outlines.slice(1), [...outlines, outline(0)]]) {
            const refused = await change(first, { place: imageOf(more), versionTag: "v2" });
            const error: unknown = refused._unsafeUnwrapErr();
            expect(error).toEqual({ type: "stale_revision", region: renamed });
        }
        expect(await read()).toEqual(before);
    });

    it("counts the places of each kind together", async () => {
        const many = imageOf(Array.from({ length: 40 }, (_, n) => outline(n)));
        await fillParts(PARTS - 1);
        let room = PART;
        for (const place of [many, OBLIQUE, CELLS, CELL_GROUPS]) {
            await make({ region: drawn({ place }) });
            room -= await bytesOf(place);
        }

        expect(await refusalOf({ region: drawn({ place: await placeOf(room + 1) }) })).toEqual(TOO_LARGE);
        await makeRows(room);
        expect(await fileBytes()).toBe(MAX_FILE_REGION_BYTES);
        for (const place of [IMAGE, OBLIQUE, CELLS, CELL_GROUPS, rowsOf("TP53")]) {
            expect(await refusalOf({ region: drawn({ place }) })).toEqual(TOO_LARGE);
        }
    });

    it.each([
        ["on an image", IMAGE, imageOf([outline(0), outline(1)])],
        ["on a volume", OBLIQUE, { ...OBLIQUE, corners: [...OBLIQUE.corners, [0, 0, 0] satisfies RegionPoint] }],
        ["on a map of cells", CELLS, { ...CELLS, moreOutlines: [outline(0)] }],
        ["of groups of cells", CELL_GROUPS, { ...CELL_GROUPS, values: ["3", "7", "11"] }],
        ["on a table", rowsOf("TP53"), rowsOf("TP53", "BRCA1")],
    ])("on a file over the limit, a region %s takes a new name and no larger place", async (_, small, large) => {
        const kept = await make({ region: drawn({ place: small }) });
        const shrunk = await make({ region: drawn({ place: large }) });
        await fillParts(PARTS + 1);

        const refused = await change(kept, { name: "Larger", place: large, versionTag: "v2" });

        expect(refused._unsafeUnwrapErr()).toEqual(TOO_LARGE);
        expect((await read()).find((region) => region.id === kept.id)).toEqual(kept);
        const renamed = (await change(kept, { name: "Renamed" }))._unsafeUnwrap();
        expect(renamed).toMatchObject({ name: "Renamed", place: small });
        expect((await change(renamed ?? kept, { place: small, versionTag: "v3" }))._unsafeUnwrap()).toMatchObject({ place: small });
        expect((await change(shrunk, { place: small, versionTag: "v3" }))._unsafeUnwrap()).toMatchObject({ place: small });
    });

    it("admits 200 regions on a volume of 64 corners each", async () => {
        const point = (n: number): RegionPoint => [-123.45678901234567 - n, -123.45678901234567, -123.45678901234567];
        const place: RegionPlace = {
            kind: "volume",
            plane: "sagittal",
            corners: Array.from({ length: MAX_REGION_CORNERS }, (_, n) => point(n)),
            through: point(0),
        };
        await fill(MAX_FILE_REGIONS - 1, FILE, place);

        await make({ region: drawn({ place }) });

        expect(await read()).toHaveLength(MAX_FILE_REGIONS);
        expect(await fileBytes()).toBeLessThanOrEqual(MAX_FILE_REGION_BYTES);
    });

    it("gives the region of an earlier call with the same id, at the limit and over it", async () => {
        const id = randomUUID();
        const write = { id, region: drawn({ place: await placeOf(PART) }) };
        await fillParts(PARTS - 1);
        const first = await make(write);

        expect(await make(write)).toEqual(first);
        await fillParts(1);
        expect(await make(write)).toEqual(first);
        expect(await countRows()).toBe(PARTS + 1);
    });

    it("permits a change that fills the limit exactly, and refuses one byte more", async () => {
        await fillParts(PARTS - 1);
        const made = await make({ region: drawn({ place: rowsOf("TP53") }) });
        const full = (await change(made, { place: await placeOf(PART), versionTag: "v2" }))._unsafeUnwrap();
        expect(await fileBytes()).toBe(MAX_FILE_REGION_BYTES);

        const refused = await change(full ?? made, { name: "Longer", place: await placeOf(PART + 1), versionTag: "v3" });

        expect(refused._unsafeUnwrapErr()).toEqual(TOO_LARGE);
        expect((await read()).find((region) => region.id === made.id)).toEqual(full ?? undefined);
    });

    it("permits a new name, and a place that is not larger, on a file over the limit", async () => {
        const place = await placeOf(PART);
        const made = await make({ region: drawn({ place }) });
        await fillParts(PARTS);
        let current = made;
        const region = async (over: Change) => {
            const changed = (await change(current, over))._unsafeUnwrap();
            current = changed ?? current;
            return changed;
        };

        expect(await region({ name: "Renamed" })).toMatchObject({ name: "Renamed", place });
        expect(await region({ place, versionTag: "v2" })).toMatchObject({ place });
        const smaller = await placeOf(PART - 1);
        expect(await region({ name: "Smaller", place: smaller, versionTag: "v3" })).toMatchObject({ name: "Smaller", place: smaller });
        expect(await fileBytes()).toBeGreaterThan(MAX_FILE_REGION_BYTES);
        expect((await change(current, { place: await placeOf(PART), versionTag: "v4" }))._unsafeUnwrapErr()).toEqual(TOO_LARGE);
    });

    it("keeps the kind of a region fixed, also over the limit", async () => {
        const image = await make();
        await fillParts(PARTS + 1);
        const refused = await change(image, { place: await placeOf(PART), versionTag: "v2" });
        expect(refused._unsafeUnwrapErr()).toEqual({ type: "region_kind_fixed" });
    });

    it("refuses a stale change before the size limit", async () => {
        await fillParts(PARTS - 1);
        const made = await make({ region: drawn({ place: rowsOf("TP53") }) });
        const full = (await change(made, { place: await placeOf(PART), versionTag: "v2" }))._unsafeUnwrap();

        const refused = await change(made, { place: await placeOf(PART + 1), versionTag: "v3" });

        const error: unknown = refused._unsafeUnwrapErr();
        expect(error).toEqual({ type: "stale_revision", region: full });
    });

    it("leaves a region alone when its insert commits after the update's key lookup", async () => {
        const id = randomUUID();
        const place = rowsOf("TP53");
        const write = writeOf({ id, region: drawn({ place }) });
        const { held, reached, release } = heldAtCommit();
        const insert = async (): Promise<FileRegion> => (await makeFileRegion(held, FILE, write))._unsafeUnwrap();
        const inserted = insert();
        const afterLookup: Connectable = {
            async connect() {
                const client = await pool.connect();
                return {
                    query: async (text, values) => {
                        const result = await client.query(text, values);
                        if (typeof text !== "string" && text.text.startsWith("SELECT file_key FROM cortex_file_regions")) {
                            release();
                            await inserted;
                        }
                        return result;
                    },
                    release: (destroy) => client.release(destroy),
                };
            },
        };

        try {
            await Promise.race([reached, inserted]);
            const changed = await change({ id, updatedAt: new Date().toISOString() }, { place: rowsOf("TP53", "BRCA1"), versionTag: "v2" }, afterLookup);
            expect(changed._unsafeUnwrap()).toBeNull();
        } finally {
            release();
            await inserted;
        }
        expect(await read()).toEqual([await inserted]);
    });

    it("scenario: two persons save the last one at the same time", async () => {
        await fillParts(PARTS - 1);
        const place = await placeOf(PART);

        const answers = await atOnce(
            (held) => outcomeOfMake(held, place),
            () => outcomeOfMake(pool, place),
        );

        expect(answers).toEqual(["written", "region_size_limit_reached"]);
        expect(await fileBytes()).toBe(MAX_FILE_REGION_BYTES);
    });

    it("makes two concurrent saves count each other with a default of REPEATABLE READ", async () => {
        await fillParts(PARTS - 1);
        const place = await placeOf(PART);
        const repeatableRead = sessionWith("SET default_transaction_isolation = 'repeatable read'");

        const answers = await atOnce(
            (held) => outcomeOfMake(held, place),
            () => outcomeOfMake(repeatableRead, place),
            repeatableRead,
        );

        expect(answers).toEqual(["written", "region_size_limit_reached"]);
        expect(await fileBytes()).toBe(MAX_FILE_REGION_BYTES);
    });

    it("makes two changes at the same time count each other", async () => {
        const one = await make({ region: drawn({ place: rowsOf("TP53") }) });
        const other = await make({ region: drawn({ place: rowsOf("TP53") }) });
        await fillParts(PARTS - 1);
        const larger = await placeOf(PART - (await bytesOf(rowsOf("TP53"))));

        const answers = await atOnce(
            (held) => outcomeOfChange(held, one, larger),
            () => outcomeOfChange(pool, other, larger),
        );

        expect(answers).toEqual(["written", "region_size_limit_reached"]);
        expect(await fileBytes()).toBe(MAX_FILE_REGION_BYTES);
    });

    it("makes two persons who add outlines at the same time count each other", async () => {
        const place = imageOf([outline(0)]);
        const larger = imageOf([outline(0), outline(1)]);
        const one = await make({ region: drawn({ place }) });
        const other = await make({ region: drawn({ place }) });
        await fillParts(PARTS - 1);
        // The room that is left holds the added outline of one region only.
        await makeRows(PART - (await bytesOf(larger)) - (await bytesOf(place)));

        const answers = await atOnce(
            (held) => outcomeOfChange(held, one, larger),
            () => outcomeOfChange(pool, other, larger),
        );

        expect(answers).toEqual(["written", "region_size_limit_reached"]);
        expect(await fileBytes()).toBe(MAX_FILE_REGION_BYTES);
    });

    it("makes a new region and a change at the same time count each other", async () => {
        const made = await make({ region: drawn({ place: rowsOf("TP53") }) });
        await fillParts(PARTS - 1);
        const added = await placeOf(PART / 2);
        const larger = await placeOf(PART / 2 + 1);

        const answers = await atOnce(
            (held) => outcomeOfMake(held, added),
            () => outcomeOfChange(pool, made, larger),
        );

        expect(answers).toEqual(["written", "region_size_limit_reached"]);
        expect(await fileBytes()).toBeLessThanOrEqual(MAX_FILE_REGION_BYTES);
    });
});

describe("a change of a region names the time of the region that it changes", () => {
    /** Each column that a change can write, with the time at its full precision. */
    async function stored(): Promise<unknown[]> {
        const { rows } = await pool.query<Record<string, unknown>>("SELECT name, version_tag, place, updated_at::text AS updated_at FROM cortex_file_regions");
        return rows;
    }

    it.each(["UTC", "America/St_Johns"])("lands with the text of a read, on a time with microseconds, in a session of %s", async (zone) => {
        await make();
        // The default time has microseconds. One time in 1000 has none, thus give that one a microsecond.
        await pool.query(
            "UPDATE cortex_file_regions SET updated_at = updated_at + interval '1 microsecond' WHERE extract(microseconds FROM updated_at)::int % 1000 = 0",
        );
        const { rows } = await pool.query("SELECT FROM cortex_file_regions WHERE updated_at <> date_trunc('milliseconds', updated_at, 'UTC')");
        expect(rows).toHaveLength(1);
        const listed = await oldest();

        const renamed = await rename(listed, "Necrosis", sessionWith(`SET timezone = '${zone}'`));

        expect(renamed._unsafeUnwrap()?.name).toBe("Necrosis");
        expect(await namesOf()).toEqual(["Necrosis"]);
    });

    it("refuses a second change with the same time, gives the region as it is, and writes nothing", async () => {
        const made = await make();
        const renamed = (await rename(made, "Necrosis"))._unsafeUnwrap();
        const before = await stored();

        const refused = await rename(made, "Edge");

        const error: unknown = refused._unsafeUnwrapErr();
        expect(error).toEqual({ type: "stale_revision", region: renamed });
        expect(await stored()).toEqual(before);
    });

    it("gives each change a time of at least 1 ms after the old one, also when the clock goes back", async () => {
        await make();
        await pool.query("UPDATE cortex_file_regions SET updated_at = now() + interval '1 day'");
        let current = await oldest();

        for (const name of ["a", "b", "c"]) {
            (await rename(current, name))._unsafeUnwrap();
            const next = await oldest();
            expect(Date.parse(next.updatedAt) - Date.parse(current.updatedAt)).toBeGreaterThanOrEqual(1);
            current = next;
        }
    });

    it("refuses a stale change before the kind of the place", async () => {
        const made = await make();
        const renamed = (await rename(made, "Necrosis"))._unsafeUnwrap();
        const region = { projectId: FILE.projectId, regionId: made.id, updatedAt: made.updatedAt };

        const refused = await updateFileRegion(pool, { ...region, place: CELLS, versionTag: "v2" });

        const error: unknown = refused._unsafeUnwrapErr();
        expect(error).toEqual({ type: "stale_revision", region: renamed });
    });

    it("gives null for a stale change of a region that is gone", async () => {
        const made = await make();
        (await rename(made, "Necrosis"))._unsafeUnwrap();
        (await deleteFileRegion(pool, { projectId: FILE.projectId, regionId: made.id }))._unsafeUnwrap();

        expect((await rename(made, "Edge"))._unsafeUnwrap()).toBeNull();
    });

    // A new place of a table takes the advisory lock. A new name takes only the lock of the row, thus the second
    // statement starts before the first one commits.
    it.each([
        ["a name", drawn(), [{ name: "first" }, { name: "second" }]],
        [
            "a place of a table",
            drawn({ place: rowsOf("TP53") }),
            [
                { place: rowsOf("BRCA1"), versionTag: "v2" },
                { place: rowsOf("EGFR"), versionTag: "v3" },
            ],
        ],
    ] as const)("lets one of two changes of %s with one time land, and gives its region to the other", async (_, region, [one, two]) => {
        const made = await make({ region });
        const target = { projectId: FILE.projectId, regionId: made.id, updatedAt: made.updatedAt };

        const [landed, refused] = await atOnce(
            (held) => updateFileRegion(held, { ...target, ...one }),
            () => updateFileRegion(pool, { ...target, ...two }),
        );

        const winner = landed._unsafeUnwrap();
        expect(winner).toMatchObject(one);
        const error: unknown = refused._unsafeUnwrapErr();
        expect(error).toEqual({ type: "stale_revision", region: winner });
        const listed: unknown = await read();
        expect(listed).toEqual([winner]);
    });
});

describe("a caller that runs again gives the id of the region", () => {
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
