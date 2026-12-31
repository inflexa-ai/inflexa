import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import type { RegionPlace, TableRegionPlace } from "../../../contracts/file-regions.js";
import type { AgentSession } from "../../../auth/types.js";
import { ChatPartSchema } from "../../../contracts/schemas/chat-parts.js";
import { computeSha256 } from "../../../lib/fs-helpers.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { ProvenanceCollector } from "../../../provenance/collector.js";
import { projectFileHash } from "../../../provenance/types.js";
import { createWorkspaceReadLineage } from "../../../provenance/workspace-reads.js";
import { REGION_UNITS } from "../../../prompts/region-units.js";
import { listFileRegions, makeFileRegion, type RegionFile } from "../../../state/file-regions.js";
import { memoryHost } from "../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import type { AskDataReader } from "../../../workspace/data-reader.js";
import type { HostFiles } from "../../../workspace/host-files.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../../workspace/project-view.js";
import { readsOf } from "../../__fixtures__/reads.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolCallRecord } from "../../define-tool.js";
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
/** 30 genes, of which the first 25 are up. */
const DE = ["gene,log2fc,padj", ...Array.from({ length: 30 }, (_, at) => `G${at + 1},${at < 25 ? 2 : -2},0.0${at + 1}`)].join("\n");
const TREE = {
    "scan.nii.gz": "x",
    "a.tif": "x",
    "b.tif": "x",
    "cells.zarr/.zattrs": "{}",
    "cells.zarr/.zgroup": "{}",
    "series/IM2": "x",
    "series/IM10": "x",
    "de.csv": DE,
    "book.xlsx": "x",
    "blood.h5ad": "x",
};
const keyOf = (path: string): string => `key of ${path}`;
const workspaceOver = (files: HostFiles) => createWorkspaceFilesystem({ files, resolveProjectView: () => Promise.resolve(view) });
const keyedHost = (keys: Record<string, string>) => memoryHost(TREE, {}, keys).host;
const { host } = memoryHost(TREE, {}, Object.fromEntries(Object.keys(TREE).map((path) => [path, keyOf(path)])));
const workspaceFs = workspaceOver(host);

/** A context in a project of its own, thus no test reads the regions of another one. */
function contextOf(projectId: string): ReturnType<typeof makeToolContext> {
    const made = makeToolContext();
    const session = { ...makeSession({ scope: { kind: "analysis", analysisId: "A", projectId } }), identity: { user: "ada", org: "o1" } };
    return { ...made, ctx: { ...made.ctx, session } };
}
const onDrive = (projectId: string, path: string): RegionFile => ({ projectId, fileKey: keyOf(path) });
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
        const big = workspaceOver(memoryHost(store, {}, { "big.zarr/zarr.json": keyOf("big") }).host);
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

/** `count` triangles, each one at its own place. */
const triangles = (count: number): [number, number][][] =>
    Array.from({ length: count }, (_, at) => [
        [20 * at, 0],
        [20 * at + 9, 0],
        [20 * at + 9, 9],
    ]);

describe("read_file_regions on many outlines and groups of cells", () => {
    it("scenario: A region of many outlines in a list", async () => {
        const place: RegionPlace = { ...image, moreOutlines: triangles(49) };
        const region = await drawn(onDrive("p-outlines", "a.tif"), "Largest nuclei", place);
        await drawn(onDrive("p-outlines", "a.tif"), "Five", { ...image, moreOutlines: triangles(4) });

        const listed = await read("p-outlines", "/project/src1/a.tif");
        expect(listed).toMatchObject({
            regions: [
                { place: { ...image, moreOutlines: triangles(4) }, hiddenOutlines: 45 },
                { name: "Five", place: { ...image, moreOutlines: triangles(4) } },
            ],
        });
        expect(listed.status === "ok" ? listed.regions[1] : listed).not.toHaveProperty("hiddenOutlines");

        const { ctx } = contextOf("p-outlines");
        const one = await createReadFileRegionsTool({ workspaceFs, pool }).execute({ path: "/project/src1/a.tif", region: region.id }, ctx);
        const found = one._unsafeUnwrap();
        expect(found.status === "ok" ? found.regions[0]?.place : undefined).toEqual(place);
        expect(JSON.stringify(found)).not.toContain("hiddenOutlines");
    });

    it("gives the first names of a region of many groups, with what its place means", async () => {
        const values = Array.from({ length: 25 }, (_, at) => String(at));
        await drawn(onDrive("p-groups", "blood.h5ad"), "Many", { kind: "cell_groups", column: "leiden", values });
        expect(await read("p-groups", "/project/src1/blood.h5ad")).toMatchObject({
            regions: [{ place: { kind: "cell_groups", column: "leiden", values: values.slice(0, 20) }, hiddenNames: 5 }],
            units: { cell_groups: REGION_UNITS.cell_groups },
        });
    });
});

const table = "/project/src1/de.csv";
const placeOf = (rule: TableRegionPlace["rule"], members: Partial<TableRegionPlace> = {}): TableRegionPlace => ({
    ...{ kind: "table", sheet: null, nameColumn: "gene", rule },
    ...members,
});
const boxOf = (column: string, from: number, to: number) => placeOf({ kind: "box", x: { column, from, to }, y: { column: "padj", from: 0, to: 1 } });
const up = boxOf("log2fc", 1, 9);
const genes = (...values: string[]): TableRegionPlace => placeOf({ kind: "values", column: "gene", values });
const firstGenes = (count: number): string[] => Array.from({ length: count }, (_, at) => `G${at + 1}`);

describe("read_file_regions on a table", () => {
    const whole = { rows: 30, of: 30 };

    it("scenario: The count of today and the first names", async () => {
        await drawn(onDrive("p-table", "de.csv"), "Up", up);
        await drawn(onDrive("p-table", "de.csv"), "Two genes", genes("G3", "OLD"));

        expect(await read("p-table", table)).toMatchObject({
            regions: [
                { name: "Up", place: up, today: { status: "ok", count: 25, names: firstGenes(20), read: whole } },
                { name: "Two genes", today: { status: "ok", count: 1, names: ["G3"], missing: { count: 1, names: ["OLD"] }, read: whole } },
            ],
            units: { table: REGION_UNITS.table },
        });
    });

    it("scenario: A region of many names", async () => {
        const region = await drawn(onDrive("p-many", "de.csv"), "Up", genes(...firstGenes(25)));

        const listed = await read("p-many", table);
        expect(listed).toMatchObject({ regions: [{ place: { rule: { values: firstGenes(20) } }, hiddenNames: 5 }] });

        const { ctx } = contextOf("p-many");
        const one = await createReadFileRegionsTool({ workspaceFs, pool }).execute({ path: table, region: region.id }, ctx);
        const found = one._unsafeUnwrap();
        expect(found).toMatchObject({ regions: [{ place: { rule: { values: firstGenes(25) } }, today: { count: 25, names: firstGenes(25) } }] });
        expect(JSON.stringify(found)).not.toContain("hiddenNames");
    });

    it("a step has a read of a table whose rows a region counts, and of no other file (scenario: A read tool counts the rows of a table)", async () => {
        const collector = new ProvenanceCollector({ stepId: "s1", runId: "r1", dependsOn: [] });
        const tool = createReadFileRegionsTool({ workspaceFs, pool, lineage: createWorkspaceReadLineage({ collector, analysisId: "A" }) });
        const readAll = async (projectId: string, paths: readonly string[]): Promise<void> => {
            for (const path of paths) {
                const { ctx } = contextOf(projectId);
                const result = (await tool.execute({ path }, ctx))._unsafeUnwrap();
                const record = readToolCallRecord(result);
                if (record !== undefined) tool.foldCallRecord?.(record, { model: "m" }, ctx.session, "c1");
            }
        };
        await drawn(onDrive("p-lineage", "a.tif"), "Tumor", image);
        await drawn(onDrive("p-lineage", "book.xlsx"), "Up", up);
        await readAll("p-lineage", ["/project/src1/a.tif", "/project/src1/book.xlsx", table, "/project/src1/gone.csv"]);
        expect(collector.getActs()).toEqual([]);

        await drawn(onDrive("p-lineage", "de.csv"), "Up", up);
        await readAll("p-lineage", [table]);

        const { version } = (await workspaceFs.readFile({ session: contextOf("p-lineage").ctx.session, path: table }))
            .map((file) => (file.kind === "ok" ? file : undefined))
            ._unsafeUnwrap() ?? { version: "no file" };
        expect(collector.getActs()).toEqual([{ kind: "tool_read", path: table, version, size: DE.length, digest: computeSha256(Buffer.from(DE)) }]);
        expect(collector.getTrackedInputs()).toMatchObject([{ path: table, hash: projectFileHash(version) }]);
    });

    it("scenario: A column that is gone from the table", async () => {
        await drawn(onDrive("p-gone", "de.csv"), "Up", boxOf("lfc", 1, 9));
        await drawn(onDrive("p-gone", "de.csv"), "One", genes("G1"));
        expect(await read("p-gone", table)).toMatchObject({
            regions: [{ today: { status: "absent_columns", columns: ["lfc"] } }, { today: { status: "ok", count: 1 } }],
        });
    });

    it("scenario: A file that the host cannot count", async () => {
        await drawn(onDrive("p-book", "book.xlsx"), "Up", { ...up, sheet: "DE" });
        const found = await read("p-book", "/project/src1/book.xlsx");
        expect(found).toMatchObject({ regions: [{ name: "Up", today: { status: "not_read" } }] });
        expect(JSON.stringify(found)).toContain("book.xlsx has no table format");
    });
});

describe("the keys of the host at a read", () => {
    const RENAMED = { "b.tif": keyOf("a.tif") };

    it("scenario: A renamed file", async () => {
        await drawn(onDrive("p-renamed", "a.tif"), "Tumor", image);
        const renamed = workspaceOver(keyedHost(RENAMED));
        expect(await read("p-renamed", "/project/src1/b.tif", renamed)).toMatchObject({ regions: [{ name: "Tumor" }] });
        expect(await read("p-renamed", "/project/src1/a.tif", renamed)).toMatchObject({ status: "ok", regions: [] });
    });

    it("scenario: A read makes no key", async () => {
        const asked: unknown[] = [];
        const files: HostFiles = {
            ...host,
            fileKeysOf: (_session, root, paths, options) => {
                asked.push([root, paths, options]);
                return okAsync({ kind: "ok", files: [{ status: "none" }] });
            },
        };
        expect(await read("p-no-key", "/project/src1/a.tif", workspaceOver(files))).toMatchObject({ status: "ok", regions: [], units: {} });
        expect(asked).toEqual([[{ kind: "index_root", indexRootId: "src1" }, ["a.tif"], { make: false }]]);
    });

    it("gives no region of a file that the host refuses, and fails when the host is down", async () => {
        await drawn(onDrive("p-refused", "a.tif"), "Tumor", image);
        const refusing = workspaceOver({ ...host, fileKeysOf: () => okAsync({ kind: "refused" }) });
        expect(await read("p-refused", "/project/src1/a.tif", refusing)).toEqual({ status: "out_of_scope", path: "/project/src1/a.tif" });
        const down = workspaceOver({ ...host, fileKeysOf: () => errAsync({ type: "fetch_failed", op: "test.keys", cause: new Error("down") }) });
        await expect(read("p-refused", "/project/src1/a.tif", down)).rejects.toMatchObject({ value: { op: "test.keys" } });
    });
});

describe("draw_file_region", () => {
    const path = "/project/src1/a.tif";
    const drawWith = (canMakeRegion: CanMakeRegion) => createDrawFileRegionTool({ workspaceFs, pool, canMakeRegion, askDataReader: undefined });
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

    it("says the table whose rows it counted, and no picture", async () => {
        const table = "/project/src1/de.csv";
        const place = genes("G3");
        const { ctx } = contextOf("p-reads");
        const readsOfDraw = async (file: string, region: RegionPlace) => readsOf(await drawWith(yes).execute({ path: file, name: "Mine", place: region }, ctx));

        expect(await readsOfDraw(table, place)).toMatchObject([{ path: table, read: { size: DE.length } }]);
        expect(await readsOfDraw(path, image)).toEqual([]);
    });

    it("scenario: Many outlines from one request", async () => {
        const { ctx, emitted } = contextOf("p-nuclei");
        const place: RegionPlace = { ...image, moreOutlines: triangles(49) };

        const result = (await drawWith(yes).execute({ path, name: "Largest nuclei", place }, ctx))._unsafeUnwrap();

        expect(result.status).toBe("ok");
        const regions = (await listFileRegions(pool, onDrive("p-nuclei", "a.tif")))._unsafeUnwrap();
        expect(regions.map((region) => region.place)).toEqual([place]);
        expect(emitted).toEqual([{ type: "data-file-region", source: ctx.session.provenance, data: { path, region: regions[0] } }]);
    });

    describe("groups of cells", () => {
        const blood = "/project/src1/blood.h5ad";
        const groupsOf = (column: string, ...values: string[]): RegionPlace => ({ kind: "cell_groups", column, values });
        const facts = {
            ...{ viewer: "cells", cells: 9, index: null, maps: [] },
            columns: [
                { name: "cell_type", kind: "groups" },
                { name: "n_counts", kind: "values" },
            ],
        };
        const counted = { matching: 9, parts: 1, groups: ["B cells", "NK cells"].map((name) => ({ name, count: 3, measures: [] })) };
        /** The reader of a file with these groups, which gives only the ones that the conditions name. */
        const reader: AskDataReader = (_session, { read: asked }) => {
            if (asked.kind !== "aggregate") return okAsync(facts);
            const named = new Set(asked.filters.flatMap((filter) => (filter.kind === "set" ? filter.values : [])));
            return okAsync({ ...counted, groups: counted.groups.filter(({ name }) => named.has(name)) });
        };
        const drawOn = async (projectId: string, file: string, place: RegionPlace, askDataReader: AskDataReader | undefined) => {
            const { ctx, emitted } = contextOf(projectId);
            const tool = createDrawFileRegionTool({ workspaceFs, pool, canMakeRegion: yes, askDataReader });
            return { result: (await tool.execute({ path: file, name: "Mine", place }, ctx))._unsafeUnwrap(), emitted };
        };
        const placesOf = async (file: RegionFile) => (await listFileRegions(pool, file))._unsafeUnwrap().map(({ place }) => place);

        it("scenario: Two clusters", async () => {
            const place = groupsOf("cell_type", "B cells", "NK cells");
            const { result } = await drawOn("p-two-groups", blood, place, reader);
            expect(result).toMatchObject({ status: "ok", today: undefined });
            expect(readToolCallRecord(result)).toMatchObject({ reads: [{ path: blood, read: { size: 1 } }] });
            expect(await placesOf(onDrive("p-two-groups", "blood.h5ad"))).toEqual([place]);
        });

        it.each([
            ["an absent name", groupsOf("cell_type", "NK", "B cells"), ['no group "NK";', "measure_rows"]],
            ["a column of values", groupsOf("n_counts", "3"), ['the column "n_counts" has no group "3"', "measure_rows"]],
            ["an absent column", groupsOf("leiden", "3"), ['no column "leiden"', '"cell_type"']],
        ] as const)("scenario: A cluster that the file does not have: %s", async (_case, place, said) => {
            const { result, emitted } = await drawOn("p-wrong-group", blood, place, reader);
            for (const text of said) expect(result.status === "not_in_the_table" ? result.message : result.status).toContain(text);
            expect(await placesOf(onDrive("p-wrong-group", "blood.h5ad"))).toEqual([]);
            expect(emitted).toEqual([]);
        });

        it("reads the facts one time, and saves nothing when this read fails", async () => {
            let facts = 0;
            const flaky: AskDataReader = (_session, { read: asked }) => {
                if (asked.kind === "facts") facts += 1;
                if (facts === 1 && asked.kind === "facts") return errAsync({ type: "unavailable", message: "The data reader does not answer." });
                return okAsync(
                    asked.kind === "facts"
                        ? { viewer: "table", tables: [{ name: "", rows: 9, columns: [{ name: "cell_type", kind: "text" }] }] }
                        : { ...counted, rows: 9 },
                );
            };
            const { ctx, emitted } = contextOf("p-flaky");
            const tool = createDrawFileRegionTool({ workspaceFs, pool, canMakeRegion: yes, askDataReader: flaky });
            const result = await tool.execute({ path: blood, name: "Mine", place: groupsOf("cell_type", "B cells", "NK cells") }, ctx);
            expect(result.isErr()).toBe(true);
            expect(facts).toBe(1);
            expect(emitted).toEqual([]);
            expect(await placesOf(onDrive("p-flaky", "blood.h5ad"))).toEqual([]);
        });

        it("scenario: A table has no groups of cells", async () => {
            const table: AskDataReader = (session, question) =>
                question.read.kind === "facts"
                    ? okAsync({
                          viewer: "table",
                          tables: [
                              {
                                  name: "",
                                  rows: 9,
                                  columns: [{ name: "cell_type", kind: "text" }],
                              },
                          ],
                      })
                    : reader(session, question);
            const { result } = await drawOn("p-table-group", blood, groupsOf("cell_type", "B cells"), table);
            expect(result.status === "not_in_the_table" ? result.message : result.status).toContain("the file has no cells");
            expect(await placesOf(onDrive("p-table-group", "blood.h5ad"))).toEqual([]);
        });

        it.each(["out_of_scope", "too_large", "not_found"] as const)("scenario: A read that fails: %s", async (type) => {
            const failing: AskDataReader = (_session, { read: asked }) => (asked.kind === "facts" ? okAsync(facts) : errAsync({ type }));
            const { ctx, emitted } = contextOf("p-failed");
            const tool = createDrawFileRegionTool({ workspaceFs, pool, canMakeRegion: yes, askDataReader: failing });
            const refused = await tool.execute({ path: blood, name: "Mine", place: groupsOf("cell_type", "NK cells") }, ctx);
            expect(refused._unsafeUnwrapErr().error).toStartWith("the region was not drawn: ");
            expect(await placesOf(onDrive("p-failed", "blood.h5ad"))).toEqual([]);
            expect(emitted).toEqual([]);
        });

        it("scenario: A person who loses the right while the tool reads", async () => {
            let permitted = true;
            const slow: AskDataReader = (_session, { read: asked }) => {
                permitted = false;
                return okAsync(asked.kind === "facts" ? facts : counted);
            };
            const { ctx } = contextOf("p-late");
            const tool = createDrawFileRegionTool({ workspaceFs, pool, canMakeRegion: () => okAsync(permitted), askDataReader: slow });
            const result = (await tool.execute({ path: blood, name: "Mine", place: groupsOf("cell_type", "NK cells") }, ctx))._unsafeUnwrap();
            expect(result.status).toBe("not_permitted");
            expect(await placesOf(onDrive("p-late", "blood.h5ad"))).toEqual([]);
        });

        it("scenario: A store that the data reader does not open", async () => {
            const place = groupsOf("cell_type", "NK");
            const unchecked = { status: "ok", today: { status: "not_read" } };
            expect((await drawOn("p-store", "/project/src1/cells.zarr", place, reader)).result).toMatchObject(unchecked);
            expect((await drawOn("p-no-reader", blood, place, undefined)).result).toMatchObject(unchecked);
            const closed: AskDataReader = () => errAsync({ type: "unsupported" });
            expect((await drawOn("p-closed", blood, place, closed)).result).toMatchObject(unchecked);
            for (const [projectId, file] of [
                ["p-store", "cells.zarr/.zgroup"],
                ["p-no-reader", "blood.h5ad"],
                ["p-closed", "blood.h5ad"],
            ] as const)
                expect(await placesOf(onDrive(projectId, file))).toEqual([place]);
        });
    });

    it("scenario: Genes that the person asks for", async () => {
        const { ctx, emitted } = contextOf("p-genes");
        const result = (await drawWith(yes).execute({ path: table, name: "Mine", place: genes("G1", "G2") }, ctx))._unsafeUnwrap();
        expect(result).toMatchObject({ status: "ok", today: { count: 2, names: ["G1", "G2"] } });
        expect((await listFileRegions(pool, onDrive("p-genes", "de.csv")))._unsafeUnwrap()).toMatchObject([{ name: "Mine", place: genes("G1", "G2") }]);
        expect(emitted).toHaveLength(1);
    });

    it.each([
        ["a name that the table does not hold", genes("G1", "TP53"), "TP53"],
        ["a column that the table does not hold", boxOf("lfc", 0, 1), "lfc"],
        ["a column of text", boxOf("gene", 0, 1), "gene"],
        ["no row", boxOf("log2fc", 50, 60), "no row"],
        ["a sheet that the file does not have", { ...genes("G1"), sheet: "QC" }, "QC"],
    ] as const)("scenario: A region that would pick something else: %s", async (_case, place, said) => {
        const { ctx, emitted } = contextOf("p-wrong");
        const result = (await drawWith(yes).execute({ path: table, name: "Wrong", place }, ctx))._unsafeUnwrap();
        expect(result.status === "not_in_the_table" ? result.message : result.status).toContain(said);
        expect((await listFileRegions(pool, onDrive("p-wrong", "de.csv")))._unsafeUnwrap()).toEqual([]);
        expect(emitted).toEqual([]);
    });

    it("scenario: A cancel during the read of the table", async () => {
        const canceled = new AbortController();
        const { ctx, emitted } = contextOf("p-canceled");
        const canceling: typeof workspaceFs = {
            ...workspaceFs,
            readFile: (...args) => {
                canceled.abort(new DOMException("stop", "AbortError"));
                return workspaceFs.readFile(...args);
            },
        };
        const tool = createDrawFileRegionTool({ workspaceFs: canceling, pool, canMakeRegion: yes, askDataReader: undefined });
        const drawing = tool.execute({ path: table, name: "Mine", place: genes("G1") }, { ...ctx, signal: canceled.signal });
        await expect(drawing).rejects.toMatchObject({ name: "AbortError", message: "stop" });
        expect((await listFileRegions(pool, onDrive("p-canceled", "de.csv")))._unsafeUnwrap()).toEqual([]);
        expect(emitted).toEqual([]);
    });

    it("a cancel during the question for the key writes nothing", async () => {
        const canceled = new AbortController();
        const { ctx } = contextOf("p-canceled-key");
        const files: HostFiles = {
            ...host,
            fileKeysOf: (...args) => {
                canceled.abort(new DOMException("stop", "AbortError"));
                return host.fileKeysOf(...args);
            },
        };
        const tool = createDrawFileRegionTool({ workspaceFs: workspaceOver(files), pool, canMakeRegion: yes, askDataReader: undefined });
        const drawing = tool.execute({ path, name: "Mine", place: image }, { ...ctx, signal: canceled.signal });
        await expect(drawing).rejects.toMatchObject({ name: "AbortError" });
        expect((await listFileRegions(pool, onDrive("p-canceled-key", "a.tif")))._unsafeUnwrap()).toEqual([]);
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
        const tool = createDrawFileRegionTool({ workspaceFs: workspaceOver(keyedHost({})), pool, canMakeRegion: yes, askDataReader: undefined });

        const result = (await tool.execute({ path, name: "x", place: image }, ctx))._unsafeUnwrap();

        expect(result).toMatchObject({ status: "not_stored_yet", path });
        expect((await pool.query("SELECT FROM cortex_file_regions WHERE project_id = 'p-running'")).rowCount).toBe(0);
        expect(emitted).toEqual([]);
    });

    it("asks for a new key only after the host permits the region", async () => {
        const asked: unknown[] = [];
        const files: HostFiles = {
            ...host,
            fileKeysOf: (_session, _root, _paths, options) => {
                asked.push(options);
                return okAsync({ kind: "ok", files: [{ status: "key", fileKey: "made" }] });
            },
        };
        const drawAs = (permitted: boolean) =>
            createDrawFileRegionTool({ workspaceFs: workspaceOver(files), pool, canMakeRegion: () => okAsync(permitted), askDataReader: undefined });
        const { ctx } = contextOf("p-made");

        expect((await drawAs(false).execute({ path, name: "x", place: image }, ctx))._unsafeUnwrap().status).toBe("not_permitted");
        expect(asked).toEqual([]);
        expect((await drawAs(true).execute({ path, name: "x", place: image }, ctx))._unsafeUnwrap().status).toBe("ok");

        expect(asked).toEqual([{ make: true }]);
        const file = { projectId: "p-made", fileKey: "made" };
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

    it("scenario: Too many names in the regions of one table", async () => {
        const long = placeOf({ kind: "values", column: "gene", values: Array.from({ length: 1_000 }, (_, at) => `${at}`.padEnd(65, "x")) });
        for (let at = 0; at < 15; at += 1) await drawn(onDrive("p-names", "de.csv"), `r${at}`, long);
        // The 16th region of about 68 kB passes 1 MiB, and the tool saves only names of the table.
        const wide = workspaceOver(
            memoryHost({ "de.csv": ["gene", ...(long.rule.kind === "values" ? long.rule.values : [])].join("\n") }, {}, { "de.csv": keyOf("de.csv") }).host,
        );
        const tool = createDrawFileRegionTool({ workspaceFs: wide, pool, canMakeRegion: yes, askDataReader: undefined });
        const { ctx } = contextOf("p-names");
        expect((await tool.execute({ path: table, name: "x", place: long }, ctx))._unsafeUnwrap()).toMatchObject({ status: "region_size_limit_reached" });
        expect((await tool.execute({ path: table, name: "few", place: up }, ctx))._unsafeUnwrap()).toMatchObject({ status: "not_in_the_table" });
    });

    it("takes a shape that the contract takes, and no other one", () => {
        const { inputSchema } = drawWith(yes);
        expect(inputSchema.safeParse({ path, name: "x", place: coronal }).success).toBe(true);
        expect(inputSchema.safeParse({ path, name: "x\ny", place: coronal }).success).toBe(false);
        expect(inputSchema.safeParse({ path, name: "x", place: { ...coronal, corners: image.corners } }).success).toBe(false);
    });
});
