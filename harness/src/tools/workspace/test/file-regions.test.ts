import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import type { RegionPlace } from "../../../contracts/file-regions.js";
import type { AgentSession } from "../../../auth/types.js";
import { ChatPartSchema } from "../../../contracts/schemas/chat-parts.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { REGION_UNITS } from "../../../prompts/region-units.js";
import { listFileRegions, makeFileRegion, type RegionFile } from "../../../state/file-regions.js";
import { memoryHost } from "../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import type { FileKeys, HostFiles } from "../../../workspace/host-files.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../../workspace/project-view.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createDrawFileRegionTool, createReadFileRegionsTool, type CanMakeRegion } from "../file-regions.js";

let pool: Pool;
let drop: () => Promise<void>;
beforeAll(async () => ({ pool, drop } = await withSchema("file_region_tools")));
afterAll(() => drop());

const image: RegionPlace = {
    kind: "image",
    image: null,
    layers: null,
    corners: [
        [0, 0],
        [9, 0],
        [9, 9],
    ],
};
const coronal: RegionPlace = {
    kind: "volume",
    plane: "coronal",
    corners: [
        [1, 40, 2],
        [5, 40, 2],
        [5, 40.5, 8],
    ],
    through: null,
};

const view: ProjectView = {
    ...EMPTY_PROJECT_VIEW,
    project: {
        indexRoots: [{ indexRootId: "src1", name: "Lab", root: { hostPath: "/roots/src1" }, protected: false }],
    },
};
const TREE = {
    "scan.nii.gz": "x",
    "a.tif": "x",
    "b.tif": "x",
    "cells.zarr/.zattrs": "{}",
    "cells.zarr/.zgroup": "{}",
    "series/IM2": "x",
    "series/IM10": "x",
};
const keyOf = (path: string): string => `key of ${path}`;
const workspaceOver = (files: HostFiles) => createWorkspaceFilesystem({ files, resolveProjectView: () => Promise.resolve(view) });
const keyedHost = (keys: Record<string, Partial<FileKeys>>) => memoryHost(TREE, {}, keys).host;
const { host } = memoryHost(TREE, {}, Object.fromEntries(Object.keys(TREE).map((path) => [path, { fileKey: keyOf(path) }])));
const workspaceFs = workspaceOver(host);

/** A context in a project of its own, thus no test reads the regions of another one. */
function contextOf(projectId: string): ReturnType<typeof makeToolContext> {
    const made = makeToolContext();
    const session = { ...makeSession({ scope: { kind: "analysis", analysisId: "A", projectId } }), identity: { user: "ada", org: "o1" } };
    return { ...made, ctx: { ...made.ctx, session } };
}
const onDrive = (projectId: string, path: string): RegionFile => ({ projectId, fileKey: keyOf(path), previousKeys: [] });
const drawn = async (file: RegionFile, name: string, place: RegionPlace) =>
    (await makeFileRegion(pool, file, { author: "grace", byAgent: false, region: { name, versionTag: "v1", place } }))._unsafeUnwrap();
const read = async (projectId: string, path: string, files = workspaceFs) =>
    (await createReadFileRegionsTool({ workspaceFs: files, pool }).execute({ path }, contextOf(projectId).ctx))._unsafeUnwrap();

describe("read_file_regions", () => {
    it("scenario: A mask for a script", async () => {
        const region = await drawn(onDrive("p-mask", "scan.nii.gz"), "Tumor", coronal);

        const result = await read("p-mask", "/project/src1/scan.nii.gz");

        expect(result).toEqual({
            status: "ok",
            path: "/project/src1/scan.nii.gz",
            regions: [{ id: region.id, name: "Tumor", place: coronal, byAgent: false }],
            units: { volume: REGION_UNITS.volume },
        });
    });

    it("scenario: A Zarr store", async () => {
        await drawn(onDrive("p-zarr", "cells.zarr/.zgroup"), "Cluster 3", { kind: "cells", map: "X_umap", corners: image.corners });
        await drawn(onDrive("p-zarr", "series/IM10"), "Lesion", image);

        expect(await read("p-zarr", "/project/src1/cells.zarr")).toMatchObject({
            path: "/project/src1/cells.zarr",
            regions: [{ name: "Cluster 3" }],
        });
        expect(await read("p-zarr", "/project/src1/series")).toMatchObject({ path: "/project/src1/series", regions: [{ name: "Lesion" }] });
    });

    it("finds the metadata of a store after many files, and fails past the bound", async () => {
        const chunks = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`big.zarr/${at}`, "x"]));
        const store = { ...chunks(12_000), "big.zarr/zarr.json": "{}" };
        const big = workspaceOver(memoryHost(store, {}, { "big.zarr/zarr.json": { fileKey: keyOf("big") } }).host);
        await drawn(onDrive("p-big", "big"), "Cluster 3", { kind: "cells", map: "X_umap", corners: image.corners });
        expect(await read("p-big", "/project/src1/big.zarr", big)).toMatchObject({ regions: [{ name: "Cluster 3" }] });

        const { host: endless } = memoryHost(chunks(1000));
        const files: HostFiles = {
            ...endless,
            list: (session, query) =>
                query.path === "big.zarr"
                    ? endless.list(session, { ...query, cursor: null }).map((page) => ({ ...page, nextCursor: String(Number(query.cursor ?? 0) + 1) }))
                    : endless.list(session, query),
        };
        await expect(read("p-big", "/project/src1/big.zarr", workspaceOver(files))).rejects.toThrow("more than 100000 files");
    });

    it("scenario: Two projects with one drive", async () => {
        await drawn(onDrive("p-one", "a.tif"), "Mine", image);
        expect(await read("p-two", "/project/src1/a.tif")).toMatchObject({ status: "ok", regions: [], units: {} });
    });

    it("scenario: A drive that is not in the project", async () => {
        expect(await read("p-out", "/project/src2/a.tif")).toEqual({ status: "out_of_scope", path: "/project/src2/a.tif" });
        expect(await read("p-out", "/project/src1/none.tif")).toEqual({ status: "not_found", path: "/project/src1/none.tif" });
        expect(await read("p-out", "/project")).toEqual({ status: "not_found", path: "/project" });
    });
});

describe("the keys of the host at a read", () => {
    const RENAMED = { "b.tif": { fileKey: keyOf("a.tif") } };

    it("scenario: A renamed file", async () => {
        await drawn(onDrive("p-renamed", "a.tif"), "Tumor", image);
        const renamed = workspaceOver(keyedHost(RENAMED));
        expect(await read("p-renamed", "/project/src1/b.tif", renamed)).toMatchObject({ regions: [{ name: "Tumor" }] });
        expect(await read("p-renamed", "/project/src1/a.tif", renamed)).toMatchObject({ status: "ok", regions: [] });
    });

    it("scenario: A move to another drive before the next look", async () => {
        await drawn(onDrive("p-moved", "a.tif"), "Tumor", image);
        const moved = workspaceOver(keyedHost({ "b.tif": { fileKey: "k2", previousKeys: ["k1", keyOf("a.tif")] } }));
        expect(await read("p-moved", "/project/src1/b.tif", moved)).toMatchObject({ regions: [{ name: "Tumor" }] });
    });

    it("scenario: A read makes no key", async () => {
        const asked: unknown[] = [];
        const files: HostFiles = {
            ...host,
            fileKeyOf: (_session, root, path, options) => {
                asked.push([root, path, options]);
                return okAsync({ kind: "ok", fileKey: null, previousKeys: [] });
            },
        };
        expect(await read("p-no-key", "/project/src1/a.tif", workspaceOver(files))).toMatchObject({ status: "ok", regions: [], units: {} });
        expect(asked).toEqual([[{ kind: "index_root", indexRootId: "src1" }, "a.tif", { make: false }]]);
    });

    it("gives no region of a file that the host refuses, and fails when the host is down", async () => {
        await drawn(onDrive("p-refused", "a.tif"), "Tumor", image);
        const refusing = workspaceOver({ ...host, fileKeyOf: () => okAsync({ kind: "refused" }) });
        expect(await read("p-refused", "/project/src1/a.tif", refusing)).toEqual({ status: "out_of_scope", path: "/project/src1/a.tif" });
        const down = workspaceOver({ ...host, fileKeyOf: () => errAsync({ type: "fetch_failed", op: "test.keys", cause: new Error("down") }) });
        await expect(read("p-refused", "/project/src1/a.tif", down)).rejects.toMatchObject({ value: { op: "test.keys" } });
    });
});

describe("draw_file_region", () => {
    const path = "/project/src1/a.tif";
    const drawWith = (canMakeRegion: CanMakeRegion) => createDrawFileRegionTool({ workspaceFs, pool, canMakeRegion });
    const yes: CanMakeRegion = () => okAsync(true);

    it("scenario: A person who asks for a region", async () => {
        const { ctx, emitted } = contextOf("p-draw");
        const asked: AgentSession[] = [];
        const tool = drawWith((session) => {
            asked.push(session);
            return okAsync(true);
        });

        const result = (await tool.execute({ path, name: "Necrosis", place: image }, ctx))._unsafeUnwrap();

        const [region, ...others] = (await listFileRegions(pool, onDrive("p-draw", "a.tif")))._unsafeUnwrap();
        expect(others).toEqual([]);
        expect(region).toMatchObject({ name: "Necrosis", place: image, author: "ada", byAgent: true, versionTag: null });
        expect(result).toMatchObject({ status: "ok", path, id: region?.id });
        expect(asked).toEqual([ctx.session]);
        expect(emitted).toEqual([{ type: "data-file-region", source: ctx.session.provenance, data: { path, region } }]);
        expect(ChatPartSchema.safeParse({ type: "data-file-region", path, region }).success).toBe(true);
    });

    it("scenario: A person who can only read", async () => {
        const { ctx, emitted } = contextOf("p-reader");

        const result = (await drawWith(() => okAsync(false)).execute({ path, name: "x", place: image }, ctx))._unsafeUnwrap();

        expect(result).toMatchObject({ status: "not_permitted" });
        expect((await listFileRegions(pool, onDrive("p-reader", "a.tif")))._unsafeUnwrap()).toEqual([]);
        expect(emitted).toEqual([]);
    });

    it("scenario: A person who loses the right during a chat", async () => {
        let permitted = true;
        const tool = drawWith(() => okAsync(permitted));
        const { ctx } = contextOf("p-lost");
        expect((await tool.execute({ path, name: "first", place: image }, ctx))._unsafeUnwrap().status).toBe("ok");
        permitted = false;
        const second = await tool.execute({ path, name: "second", place: image }, { ...ctx, invocationId: "second-call" });
        expect(second._unsafeUnwrap().status).toBe("not_permitted");
        expect((await listFileRegions(pool, onDrive("p-lost", "a.tif")))._unsafeUnwrap().map(({ name }) => name)).toEqual(["first"]);
    });

    it("writes nothing when the host cannot answer", async () => {
        const { ctx } = contextOf("p-outage");
        const tool = drawWith(() => errAsync({ reason: "the service is down", suspend: false, transient: true }));

        const result = await tool.execute({ path, name: "x", place: image }, ctx);

        expect(result._unsafeUnwrapErr().error).toContain("the service is down");
        expect((await listFileRegions(pool, onDrive("p-outage", "a.tif")))._unsafeUnwrap()).toEqual([]);
    });

    it("scenario: An output of a step that runs", async () => {
        const { ctx, emitted } = contextOf("p-running");
        const tool = createDrawFileRegionTool({ workspaceFs: workspaceOver(keyedHost({})), pool, canMakeRegion: yes });

        const result = (await tool.execute({ path, name: "x", place: image }, ctx))._unsafeUnwrap();

        expect(result).toMatchObject({ status: "not_stored_yet", path });
        expect((await pool.query("SELECT FROM cortex_file_regions WHERE project_id = 'p-running'")).rowCount).toBe(0);
        expect(emitted).toEqual([]);
    });

    it("asks for a new key only after the host permits the region", async () => {
        const asked: unknown[] = [];
        const files: HostFiles = {
            ...host,
            fileKeyOf: (_session, _root, _path, options) => {
                asked.push(options);
                return okAsync({ kind: "ok", fileKey: "made", previousKeys: [] });
            },
        };
        const drawAs = (permitted: boolean) => createDrawFileRegionTool({ workspaceFs: workspaceOver(files), pool, canMakeRegion: () => okAsync(permitted) });
        const { ctx } = contextOf("p-made");

        expect((await drawAs(false).execute({ path, name: "x", place: image }, ctx))._unsafeUnwrap().status).toBe("not_permitted");
        expect(asked).toEqual([]);
        expect((await drawAs(true).execute({ path, name: "x", place: image }, ctx))._unsafeUnwrap().status).toBe("ok");

        expect(asked).toEqual([{ make: true }]);
        const file = { projectId: "p-made", fileKey: "made", previousKeys: [] };
        expect((await listFileRegions(pool, file))._unsafeUnwrap()).toHaveLength(1);
    });

    it("asks nothing and writes nothing for a file that the session cannot read", async () => {
        let asked = 0;
        const tool = drawWith(() => {
            asked += 1;
            return okAsync(true);
        });
        const { ctx } = contextOf("p-other");
        expect((await tool.execute({ path: "/project/src2/a.tif", name: "x", place: image }, ctx))._unsafeUnwrap()).toMatchObject({ status: "out_of_scope" });
        expect(asked).toBe(0);
    });

    it("scenario: Two persons draw the last one", async () => {
        const { ctx } = contextOf("p-full");
        const file = onDrive("p-full", "a.tif");
        for (let at = 0; at < 200; at += 1) await drawn(file, `r${at}`, image);
        expect((await drawWith(yes).execute({ path, name: "x", place: image }, ctx))._unsafeUnwrap()).toMatchObject({ status: "region_limit_reached" });
    });

    it("takes a shape that the contract takes, and no other one", () => {
        const { inputSchema } = drawWith(yes);
        expect(inputSchema.safeParse({ path, name: "x", place: coronal }).success).toBe(true);
        expect(inputSchema.safeParse({ path, name: "x\ny", place: coronal }).success).toBe(false);
        expect(inputSchema.safeParse({ path, name: "x", place: { ...coronal, corners: image.corners } }).success).toBe(false);
    });
});
