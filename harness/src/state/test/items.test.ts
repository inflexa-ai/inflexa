/**
 * The items (`cortex_items`): the checks of the table, each write, each read, and the plans of the reads of one
 * analysis beside 50,000 items of another one.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import type { FolderShape } from "../../input-scan/datasets.js";
import type { Connectable } from "../../lib/db-result.js";
import { presentAt } from "../../lib/present.js";
import type { Querier } from "../db.js";
import { setItemGroups, upsertNotes } from "../file-notes.js";
import { initCortexState } from "../init.js";
import { deleteIndexRootProfiles, ensureIndexRootRow, readIndexRootProfiles } from "../index-root-profiles.js";
import {
    copyOutputColumns,
    copyStoredKeys,
    countArtifactsByRuns,
    deleteListedItems,
    deleteSessionItems,
    findOutputsByKey,
    isItemPath,
    ITEM_PAGE_ROWS,
    knownAnalyses,
    setAnalysisProject,
    pathsOfRuns,
    queryAnalysisArtifacts,
    queryArtifactOrigins,
    queryArtifactPage,
    queryDatasets,
    queryStepArtifactPaths,
    queryStepSummaryPaths,
    queryStepTemplateArtifacts,
    queryUnsyncedStepArtifacts,
    readHashesOfStored,
    readListedPage,
    recordStoredFiles,
    replaceStepItems,
    setArtifactIds,
    upsertListedItems,
    upsertSessionItem,
    upsertStepItems,
    upsertSynthesisItem,
    writeItemColumns,
    type AnalysisOwner,
    type ArtifactPageQuery,
    type ItemFacts,
    type ItemOf,
    type ListedItem,
    type StoredFile,
} from "../items.js";
import { migrateTo, restoreTheOldLedgers } from "./migration-replay.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
    const rig = await setupDbosForTests("items");
    pool = rig.pool;
    drop = () => rig.drop();
});

afterAll(async () => {
    await drop();
});

function analysis(analysisId: string, projectId = "p1"): AnalysisOwner {
    return { kind: "analysis", analysisId, projectId };
}

function stepItem(path: string, over: Partial<ItemFacts> = {}, origin: Partial<ItemOf<"step">["origin"]> = {}): ItemOf<"step"> {
    const [, runId = "r1", stepId = "s1"] = path.split("/");
    return {
        path,
        sizeBytes: 10,
        format: "csv",
        columns: null,
        ...over,
        kind: "file",
        origin: {
            by: "step",
            runId,
            stepId,
            stepTitle: "DE",
            role: "output",
            hash: "sha256:h",
            artifactType: "output",
            template: null,
            linkTarget: null,
            ...origin,
        },
    };
}

function stepDataset(path: string, dataset: "zarr" | "10x" | "dicom", members = 3, anySliceName = false): ItemOf<"step"> {
    const shape: FolderShape = dataset === "dicom" ? { dataset, anySliceName } : { dataset };
    return { ...stepItem(path), ...shape, kind: "dataset", members };
}

function sessionItem(path: string, origin: ItemOf<"thread">["origin"] = { by: "thread", threadId: "t1", hash: "sha256:s" }): ItemOf<"thread"> {
    return { path, sizeBytes: 3, format: null, columns: null, origin };
}

function listed(path: string, version = "v1", over: Partial<{ sizeBytes: number; columns: string[] | null; fileKey: string | null }> = {}): ListedItem {
    return { path, sizeBytes: 10, format: "csv", columns: null, version, modifiedAt: "2026-12-01T00:00:00.000Z", kind: "file", fileKey: null, ...over };
}

const listedDataset = (path: string, dataset: "zarr" | "10x" | "dicom" | "indexed", members = 3, anySliceName = false): ListedItem => {
    const shape = dataset === "dicom" ? { dataset, anySliceName } : { dataset };
    return { ...listed(path), ...shape, kind: "dataset", members };
};

type ItemRow = {
    path: string;
    origin: string;
    version: string | null;
    stored_version: string | null;
    stored_index_root_id: string | null;
    columns: string[] | null;
    group_key: string | null;
    created_at: Date;
    changed_at: Date;
};

/** The external id of a stored file, as the host writes it with its own statement. */
async function setFileId(artifactId: string, fileId: string): Promise<void> {
    await pool.query({ text: "UPDATE cortex_items SET file_id = $2 WHERE artifact_id = $1", values: [artifactId, fileId] });
}

async function rowsOf(ownerId: string): Promise<ItemRow[]> {
    const { rows } = await pool.query<ItemRow>({ text: "SELECT * FROM cortex_items WHERE owner_id = $1 ORDER BY path", values: [ownerId] });
    return rows;
}

const PATH_SORT: Pick<ArtifactPageQuery, "sort" | "limit" | "offset"> = { sort: "path", limit: 50, offset: 0 };

describe("the checks of cortex_items", () => {
    const insert = (columns: string, values: string): Promise<unknown> =>
        pool.query(`INSERT INTO cortex_items (owner_kind, owner_id, path, size_bytes, shape, ${columns}) VALUES (${values})`);

    it("refuses a stored version on a listed item and an invalid stored copy on a written item", async () => {
        const owner = analysis("stored-check");
        (await upsertListedItems(pool, owner, [listed("input.csv")]))._unsafeUnwrap();
        (await upsertSessionItem(pool, owner, sessionItem("output.csv")))._unsafeUnwrap();
        for (const [path, version, indexRootId] of [
            ["input.csv", "v2", "drive"],
            ["output.csv", "", "drive"],
            ["output.csv", "v1", null],
            ["output.csv", null, "drive"],
            ["output.csv", "v1", "invalid/root"],
        ]) {
            await expect(
                pool.query("UPDATE cortex_items SET stored_version = $1, stored_index_root_id = $2 WHERE owner_id = $3 AND path = $4", [
                    version,
                    indexRootId,
                    owner.analysisId,
                    path,
                ]),
            ).rejects.toMatchObject({ code: "23514", constraint: "cortex_items_stored_version_check" });
        }
    });

    it("refuses a first thread on a listed item", async () => {
        const owner = analysis("listed-thread");
        (await upsertListedItems(pool, owner, [listed("input.csv")]))._unsafeUnwrap();

        await expect(pool.query("UPDATE cortex_items SET first_thread_id = 't1' WHERE owner_id = $1", [owner.analysisId])).rejects.toMatchObject({
            constraint: "cortex_items_first_thread_check",
        });
    });

    it("refuses a hash on an item of an index root", async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('check-root', 'pending')");
        await expect(
            insert("origin, version, modified_at, hash", "'index_root', 'check-root', 'a.csv', 1, 'file', 'listed', 'v', now(), 'h'"),
        ).rejects.toMatchObject({ constraint: "cortex_items_kind_check" });
    });

    it("refuses an item of a step with no run", async () => {
        await expect(
            insert("origin, hash, step_id, step_title, role, artifact_type", "'analysis', 'a1', 'x', 1, 'file', 'step', 'h', 's1', 't', 'output', 'output'"),
        ).rejects.toMatchObject({ constraint: "cortex_items_kind_check" });
    });

    it("refuses an item of a step on an index root, and a dataset with no member count", async () => {
        await expect(
            insert(
                "origin, hash, run_id, step_id, step_title, role, artifact_type",
                "'index_root', 'check-root', 'x', 1, 'file', 'step', 'h', 'r1', 's1', 't', 'output', 'output'",
            ),
        ).rejects.toMatchObject({ constraint: "cortex_items_kind_check" });
        await expect(insert("origin, version, modified_at", "'index_root', 'check-root', 'cells', 1, 'zarr', 'listed', 'v', now()")).rejects.toMatchObject({
            constraint: "cortex_items_members_check",
        });
    });

    it("refuses a path that breaks the rule, and the predicate agrees", async () => {
        for (const path of ["../x", "/x", "a//b", "a\\b", "a\u202eb", "./a", "a/", "", "a\u2066b", "a\u2028b", "a\u0085b", "é".repeat(512) + "x"]) {
            expect(isItemPath(path)).toBe(false);
            await expect(
                pool.query({
                    text: `INSERT INTO cortex_items (owner_kind, owner_id, path, size_bytes, shape, origin, version, modified_at)
                           VALUES ('index_root', 'check-root', $1, 1, 'file', 'listed', 'v', now())`,
                    values: [path],
                }),
            ).rejects.toMatchObject({ constraint: "cortex_items_path_check" });
        }
        expect(isItemPath("a\u0000b")).toBe(false);
        expect(isItemPath("a\ud800b")).toBe(false);
    });

    it("accepts dotfiles and Unicode paths at the byte limit, and rejects a negative size", async () => {
        const owner = analysis("checked-paths");
        const paths = [".hidden", "dir/数据.csv", "é".repeat(512)];
        (
            await upsertListedItems(
                pool,
                owner,
                paths.map((path) => listed(path)),
            )
        )._unsafeUnwrap();
        expect((await rowsOf(owner.analysisId)).map((row) => row.path)).toEqual(paths);
        const bad = await upsertListedItems(pool, owner, [listed("bad.csv", "v1", { sizeBytes: -1 })]);
        expect(bad._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_items_size_check" });
    });

    it("refuses an item of an index root with no profile row", async () => {
        await expect(insert("origin, version, modified_at", "'index_root', 'no-root', 'a.csv', 1, 'file', 'listed', 'v', now()")).rejects.toMatchObject({
            constraint: "cortex_items_index_root_fkey",
        });
    });
});

describe("the writes of the files that the harness wrote", () => {
    it("writes the items of a step, makes the record of the analysis, and skips a bad path", async () => {
        const owner = analysis("step-a");

        const written = await upsertStepItems(pool, owner, [stepItem("runs/r1/s1/output/a.csv"), stepItem("runs/r1/s1/output/b\\c.csv")]);

        expect(written._unsafeUnwrap()).toEqual({ written: 1, refused: 1 });
        const { rows } = await pool.query("SELECT project_id FROM cortex_analysis_projects WHERE analysis_id = 'step-a'");
        expect(rows).toEqual([{ project_id: "p1" }]);
    });

    it("writes 2,500 items in one statement for each 1000", async () => {
        const items = Array.from({ length: 2500 }, (_, i) => stepItem(`runs/r1/s1/output/f${i}.csv`));
        const { querier, calls } = countingQuerier(pool);

        const written = await upsertStepItems(querier, analysis("step-many"), items);

        expect(written._unsafeUnwrap()).toEqual({ written: 2500, refused: 0 });
        expect(calls()).toBe(3);
    });

    it("does not move the analysis back to the project of an earlier writer", async () => {
        (await setAnalysisProject(pool, "step-moved", "p2"))._unsafeUnwrap();

        (await upsertStepItems(pool, analysis("step-moved", "p1"), [stepItem("runs/r1/s1/output/a.csv")]))._unsafeUnwrap();

        const { rows } = await pool.query("SELECT project_id FROM cortex_analysis_projects WHERE analysis_id = 'step-moved'");
        expect(rows).toEqual([{ project_id: "p2" }]);
    });

    it("replaces a session item of the same path, and keeps the external ids and the first time", async () => {
        const owner = analysis("step-replace");
        const path = "runs/r1/s1/output/a.csv";
        (await upsertSessionItem(pool, owner, sessionItem(path, { by: "thread", threadId: "t1", hash: "sha256:old" })))._unsafeUnwrap();
        (await setArtifactIds(pool, owner.analysisId, [{ path, artifactId: "art-1" }]))._unsafeUnwrap();
        await setFileId("art-1", "file-1");
        const [before] = await rowsOf(owner.analysisId);

        (await upsertStepItems(pool, owner, [stepItem(path, { columns: ["gene", "padj\u0007"] })]))._unsafeUnwrap();

        const [after] = await rowsOf(owner.analysisId);
        expect(after).toMatchObject({
            origin: "step",
            thread_id: null,
            run_id: "r1",
            hash: "sha256:h",
            columns: ["gene", "padj"],
            artifact_id: "art-1",
            file_id: "file-1",
            created_at: before?.created_at,
        });
    });

    it("never changes an item of a step or a run by a session write, and keeps the first time of a session item", async () => {
        const owner = analysis("session-a");
        (await upsertStepItems(pool, owner, [stepItem("runs/r1/s1/output/a.csv")]))._unsafeUnwrap();
        (
            await upsertSynthesisItem(pool, owner, {
                path: "runs/r1/synthesis.json",
                sizeBytes: 5,
                format: "json",
                columns: null,
                origin: { by: "run", runId: "r1", role: "synthesis" },
            })
        )._unsafeUnwrap();
        (await upsertSessionItem(pool, owner, sessionItem("notes/a.md")))._unsafeUnwrap();
        await pool.query("UPDATE cortex_items SET origin = 'analysis', thread_id = NULL WHERE owner_id = $1 AND path = 'notes/a.md'", [owner.analysisId]);
        const before = await rowsOf(owner.analysisId);

        for (const path of ["runs/r1/s1/output/a.csv", "runs/r1/synthesis.json", "notes/a.md"]) {
            (await upsertSessionItem(pool, owner, sessionItem(path, { by: "thread", threadId: "t2", hash: "sha256:new" })))._unsafeUnwrap();
        }

        const after = await rowsOf(owner.analysisId);
        const byPath = new Map(after.map((row) => [row.path, row]));
        const earlier = new Map(before.map((row) => [row.path, row]));
        expect(byPath.get("runs/r1/s1/output/a.csv")).toEqual(earlier.get("runs/r1/s1/output/a.csv"));
        expect(byPath.get("runs/r1/synthesis.json")).toEqual(earlier.get("runs/r1/synthesis.json"));
        expect(byPath.get("notes/a.md")).toMatchObject({
            origin: "thread",
            thread_id: "t2",
            hash: "sha256:new",
            created_at: earlier.get("notes/a.md")?.created_at,
        });
    });

    it("Two chats write one path", async () => {
        const owner = analysis("first-thread");
        const path = "notes/a.md";
        (await upsertSessionItem(pool, owner, sessionItem(path, { by: "thread", threadId: "t1", hash: "sha256:one" })))._unsafeUnwrap();
        const [before] = await rowsOf(owner.analysisId);

        (await upsertSessionItem(pool, owner, sessionItem(path, { by: "thread", threadId: "t2", hash: "sha256:two" })))._unsafeUnwrap();

        const [after] = await rowsOf(owner.analysisId);
        expect(after).toMatchObject({ origin: "thread", thread_id: "t2", first_thread_id: "t1", created_at: before?.created_at });
    });

    const LONG_AGO = new Date("2026-01-01T00:00:00.000Z");
    const age = (ownerId: string): Promise<unknown> => pool.query("UPDATE cortex_items SET created_at = $2 WHERE owner_id = $1", [ownerId, LONG_AGO]);
    const timesOf = async (ownerId: string): Promise<{ path: string; createdOld: boolean }[]> =>
        (await rowsOf(ownerId)).map((row) => ({ path: row.path, createdOld: row.created_at.getTime() === LONG_AGO.getTime() }));

    it("keeps the time of the first write of an item on each rewrite", async () => {
        const owner = analysis("first-time");
        const step = "runs/r1/s1/output/a.csv";
        const chat = "notes/a.md";
        const input = "data/inputs/f1/a.csv";
        const write = async (hash: string): Promise<void> => {
            (await upsertStepItems(pool, owner, [stepItem(step, {}, { hash })]))._unsafeUnwrap();
            (await upsertSessionItem(pool, owner, sessionItem(chat, { by: "thread", threadId: "t1", hash })))._unsafeUnwrap();
        };
        await write("sha256:one");
        (await upsertListedItems(pool, owner, [listed(input)]))._unsafeUnwrap();
        await age(owner.analysisId);

        await write("sha256:one");
        await write("sha256:two");
        (await upsertStepItems(pool, owner, [stepItem(input)]))._unsafeUnwrap();
        expect(await timesOf(owner.analysisId)).toEqual([input, chat, step].map((path) => ({ path, createdOld: true })));
    });

    it("keeps the time of the first write of a synthesis", async () => {
        const owner = analysis("first-time-synthesis");
        const synthesis: ItemOf<"run"> = {
            path: "runs/r1/synthesis.json",
            sizeBytes: 5,
            format: "json",
            columns: null,
            origin: { by: "run", runId: "r1", role: "synthesis" },
        };
        (await upsertSynthesisItem(pool, owner, synthesis))._unsafeUnwrap();
        await age(owner.analysisId);

        (await upsertSynthesisItem(pool, owner, synthesis))._unsafeUnwrap();

        expect(await timesOf(owner.analysisId)).toEqual([{ path: synthesis.path, createdOld: true }]);
    });

    it("deletes only the session items at the named paths of the analysis", async () => {
        const owner = analysis("session-delete");
        const other = analysis("session-delete-other");
        const note = sessionItem("notes/n.md");
        (await upsertStepItems(pool, owner, [stepItem("runs/r1/s1/output/a.csv")]))._unsafeUnwrap();
        (await upsertListedItems(pool, owner, [listed("input.csv")]))._unsafeUnwrap();
        (await upsertSessionItem(pool, owner, note))._unsafeUnwrap();
        (await upsertSessionItem(pool, other, note))._unsafeUnwrap();

        (await deleteSessionItems(pool, owner.analysisId, [note.path, "runs/r1/s1/output/a.csv", "input.csv"]))._unsafeUnwrap();

        expect((await rowsOf(owner.analysisId)).map((row) => row.path)).toEqual(["input.csv", "runs/r1/s1/output/a.csv"]);
        expect((await rowsOf(other.analysisId)).map((row) => row.path)).toEqual([note.path]);
    });
});

/** A pool that keeps the text of each statement of its connections. */
function recordingConnections(pool: Pool): { connections: Connectable; statements: string[] } {
    const statements: string[] = [];
    const connections: Connectable = {
        connect: async () => {
            const client = await pool.connect();
            return {
                query: (textOrConfig, values) => {
                    statements.push(typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text);
                    return client.query(textOrConfig, values);
                },
                release: () => client.release(),
            };
        },
    };
    return { connections, statements };
}

describe("a second registration of a step", () => {
    const step = { runId: "r1", stepId: "s1" };
    const folder = "runs/r1/s1/output/sc";
    const members = ["matrix.mtx.gz", "barcodes.tsv.gz", "features.tsv.gz"].map((name) => stepItem(`${folder}/${name}`));
    const table = stepItem("runs/r1/s1/output/de.csv");
    const paths = async (ownerId: string): Promise<string[]> => (await rowsOf(ownerId)).map((row) => row.path);

    it("deletes the items of the step that it did not write, with their notes, and no other item", async () => {
        const owner = analysis("step-retry");
        const other = analysis("step-retry-other");
        const session = sessionItem("conversation-sessions/t1/x.csv");
        const otherStep = stepItem("runs/r1/s2/output/a.csv");
        const otherRun = stepItem("runs/r2/s1/output/a.csv");
        (await upsertStepItems(pool, owner, [...members, table, otherStep, otherRun]))._unsafeUnwrap();
        (await upsertStepItems(pool, other, members))._unsafeUnwrap();
        (await upsertSessionItem(pool, owner, session))._unsafeUnwrap();
        (await upsertListedItems(pool, owner, [listed("input.csv")]))._unsafeUnwrap();
        (
            await upsertNotes(
                pool,
                owner,
                [`${folder}/matrix.mtx.gz`, table.path].map((path) => ({
                    note: { target: "item" as const, path, note: { description: "counts", kind: "count-matrix" as const } },
                    embedding: null,
                    textDigest: null,
                })),
            )
        )._unsafeUnwrap();
        const second = [stepDataset(folder, "10x"), table];

        expect((await replaceStepItems(pool, owner, step, second))._unsafeUnwrap()).toEqual({ written: second.length, refused: 0 });

        expect(await paths(owner.analysisId)).toEqual([session.path, "input.csv", table.path, folder, otherStep.path, otherRun.path]);
        expect(await paths(other.analysisId)).toHaveLength(members.length);
        const notes = await pool.query("SELECT key FROM cortex_file_notes WHERE owner_id = $1", [owner.analysisId]);
        expect(notes.rows).toEqual([{ key: table.path }]);
    });

    it("deletes each item of the step for an empty list, and deletes beside 10,000 paths in one statement", async () => {
        const owner = analysis("step-retry-all");
        const items = Array.from({ length: 10_000 }, (_, i) => stepItem(`runs/r1/s1/output/f${i}.csv`));
        (await upsertStepItems(pool, owner, items))._unsafeUnwrap();
        const { connections, statements } = recordingConnections(pool);

        const replaced = await replaceStepItems(connections, owner, step, [...items, stepItem("a\u0000b")]);

        expect(replaced._unsafeUnwrap()).toEqual({ written: items.length, refused: 1 });
        expect(statements.filter((text) => text.startsWith("DELETE"))).toHaveLength(1);
        expect(await paths(owner.analysisId)).toHaveLength(items.length);
        expect((await replaceStepItems(pool, owner, step, []))._unsafeUnwrap()).toEqual({ written: 0, refused: 0 });
        expect(await paths(owner.analysisId)).toEqual([]);
    });
});

describe("the versions of stored files", () => {
    it("records matching written files in the analysis and leaves all other facts and notes intact", async () => {
        const owner = analysis("stored-files");
        const other = analysis("stored-files-other");
        const place = { analysisId: owner.analysisId, indexRootId: "drive", folder: "" };
        const output = stepItem("runs/r1/s1/output/a.csv");
        const chat = sessionItem("conversation-sessions/t1/output.csv");
        const wrongSize = stepItem("runs/r1/s1/output/wrong.csv");
        const input = listed("input.csv");
        (await upsertStepItems(pool, owner, [output, wrongSize]))._unsafeUnwrap();
        (await upsertStepItems(pool, other, [output]))._unsafeUnwrap();
        (await upsertSessionItem(pool, owner, chat))._unsafeUnwrap();
        (await upsertListedItems(pool, owner, [input]))._unsafeUnwrap();
        (await setArtifactIds(pool, owner.analysisId, [{ path: output.path, artifactId: "art-stored" }]))._unsafeUnwrap();
        await setFileId("art-stored", "file-stored");
        (
            await upsertNotes(pool, owner, [
                { note: { target: "item", path: output.path, note: { description: "results", kind: "result-table" } }, embedding: null, textDigest: null },
            ])
        )._unsafeUnwrap();
        const notes = () => pool.query("SELECT *, xmin::text FROM cortex_file_notes WHERE owner_id = $1", [owner.analysisId]);
        const beforeNotes = (await notes()).rows;
        const before = await rowsOf(owner.analysisId);
        const versions = new Map([
            [output.path, "drive-output"],
            [chat.path, "drive-chat"],
        ]);
        const files = [
            { path: output.path, version: "drive-output", sizeBytes: output.sizeBytes, fileKey: null },
            { path: chat.path, version: "drive-chat", sizeBytes: chat.sizeBytes, fileKey: null },
            { path: wrongSize.path, version: "drive-old", sizeBytes: wrongSize.sizeBytes - 1, fileKey: null },
            { path: input.path, version: "drive-input", sizeBytes: input.sizeBytes, fileKey: null },
            { path: "missing.csv", version: "drive-missing", sizeBytes: 10, fileKey: null },
        ];

        expect((await recordStoredFiles(pool, place, files))._unsafeUnwrap()).toBe(2);
        expect(await rowsOf(owner.analysisId)).toEqual(
            before.map((row) => ({
                ...row,
                stored_version: versions.get(row.path) ?? null,
                stored_index_root_id: versions.has(row.path) ? place.indexRootId : null,
            })),
        );
        expect(await rowsOf(other.analysisId)).toMatchObject([{ path: output.path, stored_version: null, stored_index_root_id: null }]);
        expect((await notes()).rows).toEqual(beforeNotes);
        expect((await recordStoredFiles(pool, place, files))._unsafeUnwrap()).toBe(0);
    });

    it("changes the stored index root when the version stays the same", async () => {
        const owner = analysis("stored-move");
        const file = stepItem("runs/r1/s1/output/a.csv");
        const files = [{ path: file.path, sizeBytes: file.sizeBytes, version: "v1", fileKey: null }];
        (await upsertStepItems(pool, owner, [file]))._unsafeUnwrap();

        expect((await recordStoredFiles(pool, { analysisId: owner.analysisId, indexRootId: "drive-a", folder: "" }, files))._unsafeUnwrap()).toBe(1);
        expect((await recordStoredFiles(pool, { analysisId: owner.analysisId, indexRootId: "drive-b", folder: "" }, files))._unsafeUnwrap()).toBe(1);
        expect(await rowsOf(owner.analysisId)).toMatchObject([{ path: file.path, stored_version: "v1", stored_index_root_id: "drive-b" }]);
    });

    it("keeps the stored copy on the same hash and clears it on a new hash or a synthesis rewrite", async () => {
        const owner = analysis("stored-rewrite");
        const place = { analysisId: owner.analysisId, indexRootId: "drive", folder: "" };
        const step = stepItem("runs/r1/s1/output/a.csv");
        const chat = sessionItem("notes/a.md");
        const synthesis: ItemOf<"run"> = {
            path: "runs/r1/synthesis.json",
            sizeBytes: 1,
            format: "json",
            columns: null,
            origin: { by: "run", runId: "r1", role: "synthesis" },
        };
        (await upsertStepItems(pool, owner, [step]))._unsafeUnwrap();
        (await upsertSessionItem(pool, owner, chat))._unsafeUnwrap();
        (await upsertSynthesisItem(pool, owner, synthesis))._unsafeUnwrap();
        const files = [step, chat, synthesis].map(({ path, sizeBytes }) => ({ path, sizeBytes, version: "drive-v1", fileKey: null }));
        expect((await recordStoredFiles(pool, place, files))._unsafeUnwrap()).toBe(3);

        (await upsertStepItems(pool, owner, [step]))._unsafeUnwrap();
        (await upsertSessionItem(pool, owner, chat))._unsafeUnwrap();
        (await upsertSynthesisItem(pool, owner, synthesis))._unsafeUnwrap();
        expect((await rowsOf(owner.analysisId)).map((row) => [row.path, row.stored_version, row.stored_index_root_id])).toEqual([
            [chat.path, "drive-v1", place.indexRootId],
            [step.path, "drive-v1", place.indexRootId],
            [synthesis.path, null, null],
        ]);

        (await upsertStepItems(pool, owner, [stepItem(step.path, {}, { hash: "sha256:new-step" })]))._unsafeUnwrap();
        (await upsertSessionItem(pool, owner, sessionItem(chat.path, { ...chat.origin, hash: "sha256:new-chat" })))._unsafeUnwrap();
        expect((await rowsOf(owner.analysisId)).map((row) => [row.stored_version, row.stored_index_root_id])).toEqual([
            [null, null],
            [null, null],
            [null, null],
        ]);
    });

    it("gives an output the key of the later answer of a record and of a look", async () => {
        const owner = analysis("stored-keys");
        const place = { analysisId: owner.analysisId, indexRootId: "drive-keys", folder: "" };
        const output = stepItem("runs/r1/s1/output/a.csv");
        const files = [{ path: output.path, version: "v1", sizeBytes: output.sizeBytes, fileKey: "named-key" }];
        (await ensureIndexRootRow(pool, place.indexRootId))._unsafeUnwrap();
        (await upsertStepItems(pool, owner, [output]))._unsafeUnwrap();
        (
            await upsertListedItems(pool, { kind: "index_root", indexRootId: place.indexRootId }, [listed(output.path, "v1", { fileKey: "listed-key" })])
        )._unsafeUnwrap();
        const keyOf = async () =>
            (await pool.query<{ file_id: string | null }>("SELECT file_id FROM cortex_items WHERE owner_id = $1", [owner.analysisId])).rows;

        (await recordStoredFiles(pool, place, files))._unsafeUnwrap();
        expect(await keyOf()).toEqual([{ file_id: "named-key" }]);
        (await copyStoredKeys(pool, place.indexRootId, [place]))._unsafeUnwrap();
        expect(await keyOf()).toEqual([{ file_id: "listed-key" }]);
        (await recordStoredFiles(pool, place, files))._unsafeUnwrap();
        expect(await keyOf()).toEqual([{ file_id: "named-key" }]);
    });

    it("records 2,500 versions in pages and sends no statement for an empty list", async () => {
        const owner = analysis("stored-pages");
        const place = { analysisId: owner.analysisId, indexRootId: "drive", folder: "" };
        const items = Array.from({ length: 2500 }, (_, i) => stepItem(`runs/r1/s1/output/p${i}.csv`));
        (await upsertStepItems(pool, owner, items))._unsafeUnwrap();
        const files = items.map(({ path, sizeBytes }) => ({ path, sizeBytes, version: "drive-v1", fileKey: null }));
        const { querier, calls } = countingQuerier(pool);

        expect((await recordStoredFiles(querier, place, []))._unsafeUnwrap()).toBe(0);
        expect(calls()).toBe(0);
        expect((await recordStoredFiles(querier, place, files))._unsafeUnwrap()).toBe(2500);
        expect(calls()).toBeLessThanOrEqual(6);
        const stored = await rowsOf(owner.analysisId);
        expect(stored.filter((row) => row.stored_version === "drive-v1" && row.stored_index_root_id === place.indexRootId)).toHaveLength(2500);
    });
});

describe("the datasets of the steps", () => {
    const insert = (origin: "step" | "thread", shape: string): Promise<unknown> => {
        const columns = origin === "step" ? "run_id, step_id, step_title, role, artifact_type" : "thread_id";
        const values = origin === "step" ? "'r1', 's1', 't', 'output', 'output'" : "'t1'";
        return pool.query(
            `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, members, size_bytes, hash, ${columns})
             VALUES ('analysis', 'shapes', '${origin}-${shape}', '${origin}', '${shape}', 2, 1, 'h', ${values})`,
        );
    };
    const shapesOf = async (ownerId: string): Promise<unknown[]> =>
        (await pool.query<{ shape: string; members: number | null }>("SELECT shape, members FROM cortex_items WHERE owner_id = $1 ORDER BY path", [ownerId]))
            .rows;

    it("writes the kind and the count, changes them on a second write, and keeps the other shapes refused", async () => {
        const owner = analysis("step-datasets");
        const path = "runs/r1/s1/output/cells";

        (await upsertStepItems(pool, owner, [stepDataset(path, "zarr", 3)]))._unsafeUnwrap();
        expect(await shapesOf(owner.analysisId)).toEqual([{ shape: "zarr", members: 3 }]);

        (await upsertStepItems(pool, owner, [stepDataset(path, "10x", 5)]))._unsafeUnwrap();
        expect(await shapesOf(owner.analysisId)).toEqual([{ shape: "10x", members: 5 }]);

        (await upsertStepItems(pool, owner, [stepItem(path)]))._unsafeUnwrap();
        expect(await shapesOf(owner.analysisId)).toEqual([{ shape: "file", members: null }]);

        await expect(insert("step", "indexed")).rejects.toMatchObject({ constraint: "cortex_items_kind_check" });
        await expect(insert("thread", "zarr")).rejects.toMatchObject({ constraint: "cortex_items_kind_check" });
    });

    it("removes the external ids of a file when its path becomes a dataset, and keeps them off the dataset", async () => {
        const owner = analysis("step-dataset-ids");
        const path = "runs/r1/s1/output/cells";
        const ids = async (): Promise<unknown[]> =>
            (await pool.query<{ shape: string }>("SELECT shape, artifact_id, file_id FROM cortex_items WHERE owner_id = $1", [owner.analysisId])).rows;
        (await upsertStepItems(pool, owner, [stepItem(path)]))._unsafeUnwrap();
        (await setArtifactIds(pool, owner.analysisId, [{ path, artifactId: "art-cells" }]))._unsafeUnwrap();
        await setFileId("art-cells", "file-cells");

        (await upsertStepItems(pool, owner, [stepDataset(path, "zarr")]))._unsafeUnwrap();
        expect(await ids()).toEqual([{ shape: "zarr", artifact_id: null, file_id: null }]);

        (await setArtifactIds(pool, owner.analysisId, [{ path, artifactId: "art-late" }]))._unsafeUnwrap();
        expect(await ids()).toEqual([{ shape: "zarr", artifact_id: null, file_id: null }]);
    });

    it("refuses a dataset of a step with a fact of one file", async () => {
        const insert = (name: string, role: string, column: string, value: string): Promise<unknown> =>
            pool.query(
                `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, members, size_bytes, hash, run_id, step_id, step_title, artifact_type, role${column})
                 VALUES ('analysis', 'one-file-facts', '${name}', 'step', 'zarr', 2, 1, 'h', 'r1', 's1', 't', 'output', '${role}'${value})`,
            );

        await expect(insert("summary", "summary", "", "")).rejects.toMatchObject({ constraint: "cortex_items_kind_check" });
        await expect(insert("file-id", "output", ", file_id", ", 'f'")).rejects.toMatchObject({ constraint: "cortex_items_kind_check" });
        await expect(insert("artifact-id", "output", ", artifact_id", ", 'a'")).rejects.toMatchObject({ constraint: "cortex_items_kind_check" });
        await expect(insert("template", "output", ", template", ", '{}'")).rejects.toMatchObject({ constraint: "cortex_items_kind_check" });
    });

    it("permits a dataset of a step after the migration of a table of the old check, and keeps its rows", async () => {
        const own = await withSchema("items_shape_migration");
        try {
            await restoreTheOldLedgers(own.pool);
            await migrateTo(own.pool, "20261223120000_keep_one_item_for_each_file");
            const owner = analysis("a1");
            const path = "runs/r1/s1/output/cells";
            // The row of the earlier release, because a session write of this release names a column that the table lacks.
            await own.pool.query(
                `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, hash, thread_id)
                 VALUES ('analysis', 'a1', 'notes.md', 'thread', 'file', 3, 'sha256:s', 't1')`,
            );
            await expect(
                own.pool.query(
                    `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, members, size_bytes, hash, run_id, step_id, step_title, role, artifact_type)
                     VALUES ('analysis', 'a1', $1, 'step', 'zarr', 3, 10, 'sha256:h', 'r1', 's1', 'DE', 'output', 'output')`,
                    [path],
                ),
            ).rejects.toMatchObject({ constraint: "cortex_items_kind_check" });

            await initCortexState(own.pool);

            expect((await upsertStepItems(own.pool, owner, [stepDataset(path, "zarr")]))._unsafeUnwrap()).toEqual({ written: 1, refused: 0 });
            const { rows } = await own.pool.query("SELECT path, shape FROM cortex_items ORDER BY path");
            expect(rows).toEqual([
                { path: "notes.md", shape: "file" },
                { path, shape: "zarr" },
            ]);
        } finally {
            await own.drop();
        }
    });

    it("gives the folder datasets of a list of paths of an owner, and whether another item is below each folder", async () => {
        (await ensureIndexRootRow(pool, "set-root"))._unsafeUnwrap();
        const owners = [analysis("set-analysis"), { kind: "index_root", indexRootId: "set-root" } as const];
        for (const owner of owners) {
            (
                await upsertListedItems(pool, owner, [
                    listedDataset("cells.zarr", "zarr", 40),
                    listedDataset("sc", "10x"),
                    listed("sc/README.md"),
                    listedDataset("qc10x", "10x"),
                    listed("qc10x/qc/metrics.csv"),
                    listedDataset("s1", "dicom", 2),
                    listed("s1-old/a.csv"),
                    listed("s1.txt"),
                    listed("s10/a.csv"),
                    listed("plain.csv"),
                    listedDataset("reads.bam", "indexed", 2),
                ])
            )._unsafeUnwrap();
        }
        const paths = ["cells.zarr", "sc", "qc10x", "s1", "plain.csv", "reads.bam", "unknown"];

        for (const owner of owners) {
            const found = (await queryDatasets(pool, owner, paths))._unsafeUnwrap();
            expect(found).toEqual(
                new Map([
                    ["cells.zarr", { kind: "zarr", files: 40, sizeBytes: 10, otherFiles: false }],
                    ["sc", { kind: "10x", files: 3, sizeBytes: 10, otherFiles: true }],
                    ["qc10x", { kind: "10x", files: 3, sizeBytes: 10, otherFiles: true }],
                    ["s1", { kind: "dicom", files: 2, sizeBytes: 10, otherFiles: false }],
                ]),
            );
        }
        expect((await queryDatasets(pool, analysis("set-other"), paths))._unsafeUnwrap()).toEqual(new Map());
    });

    it("sends one statement for each page of paths, and none for an empty list", async () => {
        const { querier, calls } = countingQuerier(pool);
        const paths = Array.from({ length: 2500 }, (_, i) => `d${i}`);

        (await queryDatasets(querier, analysis("set-pages"), paths))._unsafeUnwrap();
        expect(calls()).toBe(3);

        (await queryDatasets(querier, analysis("set-pages"), []))._unsafeUnwrap();
        expect(calls()).toBe(3);
    });

    it("gives a member of a dataset of a step the run and the step of the dataset", async () => {
        const owner = analysis("member-origins");
        const zarr = "runs/r1/s1/output/cells.zarr";
        const tenx = "runs/r2/s2/output/sc";
        const dicom = "runs/r3/s3/output/series";
        (await upsertStepItems(pool, owner, [stepDataset(zarr, "zarr"), stepDataset(tenx, "10x"), stepDataset(dicom, "dicom")]))._unsafeUnwrap();
        (await upsertListedItems(pool, owner, [listedDataset("data/inputs/raw.zarr", "zarr")]))._unsafeUnwrap();
        const paths = [
            zarr,
            `${zarr}/c/0/0`,
            `${zarr}-old/a`,
            `${tenx}/matrix.mtx.gz`,
            `${tenx}/README.md`,
            `${dicom}/1.dcm`,
            `${dicom}/I10`,
            `${dicom}/sub/1.dcm`,
            "data/inputs/raw.zarr/c/0",
        ];
        const origins = async (): Promise<unknown[]> =>
            (await queryArtifactOrigins(pool, owner.analysisId, paths))._unsafeUnwrap().sort((a, b) => (a.path < b.path ? -1 : 1));
        const members = [
            { path: zarr, runId: "r1", stepId: "s1" },
            { path: `${zarr}/c/0/0`, runId: "r1", stepId: "s1" },
            { path: `${tenx}/matrix.mtx.gz`, runId: "r2", stepId: "s2" },
            { path: `${dicom}/1.dcm`, runId: "r3", stepId: "s3" },
        ];

        expect(await origins()).toEqual(members);

        (await upsertStepItems(pool, owner, [stepItem(`${tenx}/README.md`, {}, { runId: "r9", stepId: "s9" })]))._unsafeUnwrap();
        expect(await origins()).toEqual([...members.slice(0, 2), { path: `${tenx}/README.md`, runId: "r9", stepId: "s9" }, ...members.slice(2)]);

        (await upsertStepItems(pool, owner, [stepDataset(dicom, "dicom", 3, true)]))._unsafeUnwrap();
        expect(await origins()).toEqual([
            ...members.slice(0, 2),
            { path: `${tenx}/README.md`, runId: "r9", stepId: "s9" },
            ...members.slice(2),
            { path: `${dicom}/I10`, runId: "r3", stepId: "s3" },
        ]);
    });

    it("refuses `any_slice_name` on a shape that is not `dicom`", async () => {
        const owner = analysis("slice-name-check");
        (await upsertStepItems(pool, owner, [stepItem("runs/r1/s1/output/a.csv"), stepDataset("runs/r1/s1/output/cells", "zarr")]))._unsafeUnwrap();

        for (const path of ["runs/r1/s1/output/a.csv", "runs/r1/s1/output/cells"]) {
            await expect(
                pool.query("UPDATE cortex_items SET any_slice_name = true WHERE owner_id = $1 AND path = $2", [owner.analysisId, path]),
            ).rejects.toMatchObject({ constraint: "cortex_items_any_slice_name_check" });
        }
    });

    it("keeps the names of the slices of a series through each write of a listed item and of a step item", async () => {
        const owner = analysis("slice-names");
        const listedPath = "data/inputs/series";
        const stepPath = "runs/r1/s1/output/series";
        const stored = async (): Promise<unknown> =>
            (await pool.query("SELECT any_slice_name FROM cortex_items WHERE owner_id = $1 AND path = $2", [owner.analysisId, stepPath])).rows;

        for (const [version, anySliceName] of [
            ["v1", true],
            ["v2", false],
            ["v3", true],
        ] as const) {
            (await upsertListedItems(pool, owner, [{ ...listedDataset(listedPath, "dicom", 3, anySliceName), version }]))._unsafeUnwrap();
            (await upsertStepItems(pool, owner, [stepDataset(stepPath, "dicom", 3, anySliceName)]))._unsafeUnwrap();

            expect((await readListedPage(pool, owner, null))._unsafeUnwrap()).toEqual([
                { path: listedPath, version, sizeBytes: 10, kind: "dataset", dataset: "dicom", members: 3, anySliceName, fileKey: null },
            ]);
            expect(await stored()).toEqual([{ any_slice_name: anySliceName }]);
        }
    });
});

describe("the reads of the artifacts of an analysis", () => {
    const id = "reads-a";

    beforeAll(async () => {
        const owner = analysis(id);
        (
            await upsertStepItems(pool, owner, [
                stepItem("runs/r1/s1/output/de.csv"),
                stepItem("runs/r1/s1/figures/Volcano.PNG", { format: "png" }, { artifactType: "figure" }),
                stepItem("runs/r1/s1/scripts/de.py", { format: "py" }, { artifactType: "script", template: { template: "tpl@1", label: "DE" } }),
                stepItem("runs/r1/s1/output/summary.md", { format: "md" }, { role: "summary" }),
                stepItem("runs/r2/s1/output/d.csv"),
            ])
        )._unsafeUnwrap();
        (
            await upsertSynthesisItem(pool, owner, {
                path: "runs/r1/synthesis.json",
                sizeBytes: 5,
                format: "json",
                columns: null,
                origin: { by: "run", runId: "r1", role: "synthesis" },
            })
        )._unsafeUnwrap();
        (await upsertSessionItem(pool, owner, sessionItem("report-sessions/t-1/derived/by.csv", { by: "thread", threadId: "t-1", hash: "h" })))._unsafeUnwrap();
        (await upsertListedItems(pool, owner, [listed("data/inputs/f1/counts.csv")]))._unsafeUnwrap();
        (await upsertStepItems(pool, analysis("reads-b"), [stepItem("runs/r1/s1/output/de.csv")]))._unsafeUnwrap();
    });

    it("gives the page with the role and the owner of each item, and no synthesis", async () => {
        const { querier, calls } = countingQuerier(pool);

        const page = (await queryArtifactPage(querier, id, PATH_SORT))._unsafeUnwrap();

        expect(calls()).toBe(2);
        expect(page.entries.map((entry) => [entry.path, entry.role, entry.ownerKind, entry.threadId, entry.fileType])).toEqual([
            ["data/inputs/f1/counts.csv", "input", "analysis", null, null],
            ["report-sessions/t-1/derived/by.csv", "step_output", "thread", "t-1", null],
            ["runs/r1/s1/figures/Volcano.PNG", "step_output", "run", null, "figure"],
            ["runs/r1/s1/output/de.csv", "step_output", "run", null, "output"],
            ["runs/r1/s1/output/summary.md", "step_summary", "run", null, "output"],
            ["runs/r1/s1/scripts/de.py", "step_output", "run", null, "script"],
            ["runs/r2/s1/output/d.csv", "step_output", "run", null, "output"],
        ]);
        expect(page.total).toBe(7);
        expect(page.extensionCounts).toEqual([
            { extension: "csv", count: 4 },
            { extension: "md", count: 1 },
            { extension: "png", count: 1 },
            { extension: "py", count: 1 },
        ]);
        expect(Date.parse(page.entries[0]?.createdAt ?? "")).toBeGreaterThan(0);
        expect(page.entries[0]?.createdAt.endsWith("Z")).toBe(true);
    });

    it("gives the dataset of each entry from the statement of the page", async () => {
        const owner = analysis("artifact-page-datasets");
        const out = "runs/r1/s1/output";
        (
            await upsertStepItems(pool, owner, [
                stepItem(`${out}/de.csv`),
                stepDataset(`${out}/sc`, "10x", 3),
                stepItem(`${out}/sc/README.md`),
                stepDataset(`${out}/cells.zarr`, "zarr", 40),
            ])
        )._unsafeUnwrap();
        (await upsertListedItems(pool, owner, [{ ...listed("data/inputs/reads.bam"), kind: "dataset", dataset: "indexed", members: 2 }]))._unsafeUnwrap();
        const { querier, calls } = countingQuerier(pool);

        const page = (await queryArtifactPage(querier, owner.analysisId, PATH_SORT))._unsafeUnwrap();
        const folder = (await queryArtifactPage(pool, owner.analysisId, { ...PATH_SORT, path: `${out}/sc` }))._unsafeUnwrap();

        expect(calls()).toBe(2);
        expect(page.entries.map((entry) => [entry.path, entry.dataset])).toEqual([
            ["data/inputs/reads.bam", null],
            [`${out}/cells.zarr`, { kind: "zarr", files: 40, sizeBytes: 10, otherFiles: false }],
            [`${out}/de.csv`, null],
            [`${out}/sc`, { kind: "10x", files: 3, sizeBytes: 10, otherFiles: true }],
            [`${out}/sc/README.md`, null],
        ]);
        expect(folder.entries.map((entry) => entry.dataset)).toEqual([{ kind: "10x", files: 3, sizeBytes: 10, otherFiles: true }]);
    });

    it("filters by the role, the run, and a part of the path where each character matches only itself", async () => {
        const outputs = (await queryArtifactPage(pool, id, { ...PATH_SORT, role: "step_output" }))._unsafeUnwrap();
        const inputs = (await queryArtifactPage(pool, id, { ...PATH_SORT, role: "input" }))._unsafeUnwrap();
        const run = (await queryArtifactPage(pool, id, { ...PATH_SORT, runId: "r1", q: "VOLCANO" }))._unsafeUnwrap();
        const wildcard = (await queryArtifactPage(pool, id, { ...PATH_SORT, q: "d_.csv" }))._unsafeUnwrap();

        expect(outputs.total).toBe(5);
        expect(inputs.entries.map((entry) => entry.path)).toEqual(["data/inputs/f1/counts.csv"]);
        expect(run.entries.map((entry) => entry.path)).toEqual(["runs/r1/s1/figures/Volcano.PNG"]);
        expect(wildcard.total).toBe(0);
    });

    it("combines the run, step, type, extension, exact path, role, and text filters in two statements", async () => {
        const { querier, calls } = countingQuerier(pool);
        const path = "runs/r1/s1/figures/Volcano.PNG";
        const filter: ArtifactPageQuery = {
            ...PATH_SORT,
            runId: "r1",
            stepId: "s1",
            fileType: "figure",
            extensions: ["png"],
            role: "step_output",
            path,
            q: "VOLCANO",
        };
        const match = (await queryArtifactPage(querier, id, filter))._unsafeUnwrap();
        const otherCase = (await queryArtifactPage(querier, id, { ...filter, path: path.toLowerCase(), limit: 200 }))._unsafeUnwrap();
        const otherStep = (await queryArtifactPage(querier, id, { ...filter, stepId: "s2" }))._unsafeUnwrap();

        expect(match.entries.map((entry) => entry.path)).toEqual([path]);
        expect(match.extensionCounts).toEqual([{ extension: "png", count: 1 }]);
        expect(otherCase).toEqual({ entries: [], extensionCounts: [], total: 0 });
        expect(otherStep).toEqual(otherCase);
        expect(calls()).toBe(6);
    });

    it("sorts recent items by registration time and path, and counts extensions past the end", async () => {
        const owner = analysis("artifact-page-window");
        const paths = ["a.PNG", "b.svg", "z.tar.gz", ".env", "README", "notes."];
        (
            await upsertStepItems(
                pool,
                owner,
                paths.map((path) => stepItem(path)),
            )
        )._unsafeUnwrap();
        await pool.query(
            `UPDATE cortex_items SET created_at = CASE
                 WHEN path = 'z.tar.gz' THEN '2026-12-03'::date
                 WHEN path IN ('a.PNG', 'b.svg') THEN '2026-12-02'::date
                 ELSE '2026-12-01'::date END
             WHERE owner_id = $1`,
            [owner.analysisId],
        );
        const page = { ...PATH_SORT, sort: "recent" as const, extensions: [], limit: 2 };
        const first = (await queryArtifactPage(pool, owner.analysisId, page))._unsafeUnwrap();
        const second = (await queryArtifactPage(pool, owner.analysisId, { ...page, limit: 1, offset: 2 }))._unsafeUnwrap();
        const past = (await queryArtifactPage(pool, owner.analysisId, { ...page, offset: 8 }))._unsafeUnwrap();
        const figures = (await queryArtifactPage(pool, owner.analysisId, { ...PATH_SORT, extensions: ["png", "svg"] }))._unsafeUnwrap();

        expect(first.entries.map((entry) => entry.path)).toEqual(["z.tar.gz", "a.PNG"]);
        expect(second.entries.map((entry) => entry.path)).toEqual(["b.svg"]);
        expect(past).toEqual({
            entries: [],
            total: paths.length,
            extensionCounts: [
                { extension: "gz", count: 1 },
                { extension: "png", count: 1 },
                { extension: "svg", count: 1 },
                { extension: null, count: 3 },
            ],
        });
        expect(first.extensionCounts).toEqual(past.extensionCounts);
        expect(second.extensionCounts).toEqual(past.extensionCounts);
        expect(figures.entries.map((entry) => entry.path)).toEqual(["a.PNG", "b.svg"]);
        expect(figures.extensionCounts).toEqual([
            { extension: "png", count: 1 },
            { extension: "svg", count: 1 },
        ]);
    });

    it("gives the step outputs, most consequential first", async () => {
        const paths = (await queryStepArtifactPaths(pool, id, "r1", "s1", 10))._unsafeUnwrap();

        expect(paths.map((ref) => ref.path)).toEqual(["runs/r1/s1/output/de.csv", "runs/r1/s1/figures/Volcano.PNG", "runs/r1/s1/scripts/de.py"]);
    });

    it("gives the pin the items of the steps only", async () => {
        const pinned = (await queryAnalysisArtifacts(pool, id))._unsafeUnwrap();

        expect(pinned.map((ref) => ref.path)).toEqual([
            "runs/r1/s1/figures/Volcano.PNG",
            "runs/r1/s1/output/de.csv",
            "runs/r1/s1/output/summary.md",
            "runs/r1/s1/scripts/de.py",
            "runs/r2/s1/output/d.csv",
        ]);
        expect(pinned[1]).toEqual({ path: "runs/r1/s1/output/de.csv", hash: "sha256:h", fileType: "output" });
    });

    it("gives the pin no dataset of a step", async () => {
        const owner = analysis("pin-dataset");
        const file = "runs/r1/s1/output/de.csv";
        (await upsertStepItems(pool, owner, [stepItem(file), stepDataset("runs/r1/s1/output/cells.zarr", "zarr")]))._unsafeUnwrap();

        const pinned = (await queryAnalysisArtifacts(pool, owner.analysisId))._unsafeUnwrap();

        expect(pinned.map((ref) => ref.path)).toEqual([file]);
    });

    it("gives the origins, the counts of the runs, the summaries, the templates, and the paths of runs", async () => {
        const origins = (await queryArtifactOrigins(pool, id, ["runs/r1/s1/output/de.csv", "runs/r1/synthesis.json", "data/inputs/f1/counts.csv", "no"]))
            ._unsafeUnwrap()
            .sort((a, b) => (a.path < b.path ? -1 : 1));
        const counts = (await countArtifactsByRuns(pool, id, ["r1", "r2", "r3"]))._unsafeUnwrap().sort((a, b) => (a.runId < b.runId ? -1 : 1));
        const summaries = (await queryStepSummaryPaths(pool, id, "r1"))._unsafeUnwrap();
        const templates = (await queryStepTemplateArtifacts(pool, id, "r1", "s1"))._unsafeUnwrap();
        const ofRuns = (
            await pathsOfRuns(pool, id, [
                { runId: "r1", stepId: null },
                { runId: "r2", stepId: "s9" },
            ])
        )._unsafeUnwrap();
        const ofStep = (await pathsOfRuns(pool, id, [{ runId: "r2", stepId: "s1" }]))._unsafeUnwrap();

        expect(origins).toEqual([
            { path: "data/inputs/f1/counts.csv", runId: null, stepId: null },
            { path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1" },
        ]);
        expect(counts).toEqual([
            { runId: "r1", count: 3 },
            { runId: "r2", count: 1 },
        ]);
        expect([...summaries]).toEqual([["s1", "runs/r1/s1/output/summary.md"]]);
        expect(templates).toEqual([{ path: "runs/r1/s1/scripts/de.py", template: { template: "tpl@1", label: "DE" } }]);
        expect(ofRuns.sort()).toEqual([
            "runs/r1/s1/figures/Volcano.PNG",
            "runs/r1/s1/output/de.csv",
            "runs/r1/s1/output/summary.md",
            "runs/r1/s1/scripts/de.py",
            "runs/r1/synthesis.json",
        ]);
        expect(ofStep).toEqual(["runs/r2/s1/output/d.csv"]);
    });

    it("gives the items with an external id and no file id", async () => {
        (
            await setArtifactIds(pool, id, [
                { path: "runs/r1/s1/output/de.csv", artifactId: "art-de" },
                { path: "report-sessions/t-1/derived/by.csv", artifactId: "art-by" },
            ])
        )._unsafeUnwrap();

        const unsynced = (await queryUnsyncedStepArtifacts(pool, id, "r1", "s1"))._unsafeUnwrap();

        expect(unsynced).toMatchObject([
            {
                resourceId: id,
                path: "runs/r1/s1/output/de.csv",
                artifactId: "art-de",
                fileId: null,
                hash: "sha256:h",
                size: 10,
                role: "step_output",
                sourceStep: "s1",
                sourceRun: "r1",
                fileType: "output",
                template: null,
            },
        ]);
        expect(typeof unsynced[0]?.createdAt).toBe("string");
        await setFileId("art-de", "file-de");
        expect((await queryUnsyncedStepArtifacts(pool, id, "r1", "s1"))._unsafeUnwrap()).toEqual([]);
    });

    it("gives a driver failure as an err", async () => {
        const broken = { query: () => Promise.reject(new Error("down")) };

        expect((await queryArtifactPage(broken, id, PATH_SORT))._unsafeUnwrapErr()).toMatchObject({ type: "query_failed", op: "items.queryArtifactPage" });
        expect((await queryArtifactOrigins(broken, id, ["a.csv"]))._unsafeUnwrapErr()).toMatchObject({
            type: "query_failed",
            op: "items.queryArtifactOrigins",
        });
        expect((await countArtifactsByRuns(broken, id, ["r1"]))._unsafeUnwrapErr()).toMatchObject({ type: "query_failed", op: "items.countArtifactsByRuns" });
        expect((await queryAnalysisArtifacts(broken, id))._unsafeUnwrapErr()).toMatchObject({ type: "query_failed", op: "items.queryAnalysisArtifacts" });
        expect((await upsertStepItems(broken, analysis(id), [stepItem("runs/r1/s1/output/z.csv")]))._unsafeUnwrapErr()).toMatchObject({
            type: "mutation_failed",
        });
    });

    it("reads origins and run counts in one statement each and skips empty inputs", async () => {
        const { querier, calls } = countingQuerier(pool);
        const paths = Array.from({ length: 200 }, (_, index) => `unknown-${index}.csv`);
        const runs = Array.from({ length: 20 }, (_, index) => `r${index + 10}`);
        expect((await queryArtifactOrigins(querier, id, []))._unsafeUnwrap()).toEqual([]);
        expect((await countArtifactsByRuns(querier, id, []))._unsafeUnwrap()).toEqual([]);
        expect(calls()).toBe(0);

        expect((await queryArtifactOrigins(querier, id, [...paths, "runs/r1/s1/output/de.csv"]))._unsafeUnwrap()).toEqual([
            { path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1" },
        ]);
        expect(calls()).toBe(1);
        expect((await countArtifactsByRuns(querier, id, [...runs, "r1"]))._unsafeUnwrap()).toEqual([{ runId: "r1", count: 3 }]);
        expect(calls()).toBe(2);
    });
});

describe("the target of a link", () => {
    const work = "runs/r1/s1/work";
    const results = `${work}/results.csv`;
    const latest = `${work}/latest.csv`;
    const targets = async (analysisId: string): Promise<unknown[]> =>
        (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap().entries.map((entry) => [entry.path, entry.linkTarget]);

    it("gives the target of a link in the page of the files, and none for each other item", async () => {
        const owner = analysis("link-page");
        (await upsertStepItems(pool, owner, [stepItem(latest, {}, { linkTarget: results }), stepItem(results)]))._unsafeUnwrap();
        (await upsertSessionItem(pool, owner, sessionItem("conversation-sessions/t1/x.csv")))._unsafeUnwrap();
        (await upsertListedItems(pool, owner, [listed("data/inputs/f1/counts.csv")]))._unsafeUnwrap();

        expect(await targets(owner.analysisId)).toEqual([
            ["conversation-sessions/t1/x.csv", null],
            ["data/inputs/f1/counts.csv", null],
            [latest, results],
            [results, null],
        ]);
    });

    it("replaces the target at a new registration, and drops it when the path is a file again", async () => {
        const owner = analysis("link-again");
        const step = { runId: "r1", stepId: "s1" };
        const register = async (linkTarget: string | null): Promise<unknown[]> => {
            (await replaceStepItems(pool, owner, step, [stepItem(latest, {}, { linkTarget })]))._unsafeUnwrap();
            return targets(owner.analysisId);
        };

        expect(await register(results)).toEqual([[latest, results]]);
        expect(await register(`${work}/other.csv`)).toEqual([[latest, `${work}/other.csv`]]);
        expect(await register(null)).toEqual([[latest, null]]);
    });
});

describe("the hashes of the stored files", () => {
    const out = "runs/r1/s1/output";
    const de = `${out}/de.csv`;
    const stored = async (analysisId: string, files: readonly StoredFile[]): Promise<number> =>
        (await recordStoredFiles(pool, { analysisId, indexRootId: "hash-drive", folder: "" }, files))._unsafeUnwrap();
    const read = async (analysisId: string, path: string, version: string): Promise<unknown[]> =>
        (await readHashesOfStored(pool, [{ analysisId, path, version }]))._unsafeUnwrap();

    beforeAll(async () => {
        (await upsertStepItems(pool, analysis("hash-a"), [stepItem(de, {}, { hash: "sha256:a" }), stepItem(`${out}/unstored.csv`)]))._unsafeUnwrap();
        (await upsertStepItems(pool, analysis("hash-b"), [stepItem(de, {}, { hash: "sha256:b" })]))._unsafeUnwrap();
        (await upsertStepItems(pool, analysis("hash-a"), [stepDataset(`${out}/cells.zarr`, "zarr")]))._unsafeUnwrap();
        (
            await upsertSynthesisItem(pool, analysis("hash-a"), {
                path: "runs/r1/synthesis.json",
                sizeBytes: 5,
                format: "json",
                columns: null,
                origin: { by: "run", runId: "r1", role: "synthesis" },
            })
        )._unsafeUnwrap();
        await stored("hash-a", [
            { path: de, version: "va", sizeBytes: 10, fileKey: null },
            { path: `${out}/cells.zarr`, version: "vz", sizeBytes: 10, fileKey: null },
            { path: "runs/r1/synthesis.json", version: "vs", sizeBytes: 5, fileKey: null },
        ]);
        await stored("hash-b", [{ path: de, version: "vb", sizeBytes: 10, fileKey: null }]);
    });

    it("gives the hash of a file whose item holds the asked stored version", async () => {
        expect(await read("hash-a", de, "va")).toEqual([{ analysisId: "hash-a", path: de, hash: "sha256:a" }]);
    });

    it("gives nothing for another version", async () => {
        expect(await read("hash-a", de, "v-other")).toEqual([]);
    });

    it("gives nothing for an item with no stored version", async () => {
        expect(await read("hash-a", `${out}/unstored.csv`, "va")).toEqual([]);
    });

    it("gives nothing for a dataset, a member of it, or an item with no hash", async () => {
        const { rows } = await pool.query("SELECT path FROM cortex_items WHERE owner_id = 'hash-a' AND stored_version IN ('vz', 'vs') ORDER BY path");
        expect(rows).toEqual([{ path: `${out}/cells.zarr` }, { path: "runs/r1/synthesis.json" }]);

        expect(await read("hash-a", `${out}/cells.zarr`, "vz")).toEqual([]);
        expect(await read("hash-a", `${out}/cells.zarr/c/0/0`, "vz")).toEqual([]);
        expect(await read("hash-a", "runs/r1/synthesis.json", "vs")).toEqual([]);
    });

    it("gives nothing for an item with an empty hash", async () => {
        const path = `${out}/empty-hash.csv`;
        (await upsertStepItems(pool, analysis("hash-a"), [stepItem(path, {}, { hash: "" })]))._unsafeUnwrap();
        expect(await stored("hash-a", [{ path, version: "ve", sizeBytes: 10, fileKey: null }])).toBe(1);

        expect(await read("hash-a", path, "ve")).toEqual([]);
    });

    it("keeps the analyses that have the same path apart", async () => {
        const found = (
            await readHashesOfStored(pool, [
                { analysisId: "hash-b", path: de, version: "va" },
                { analysisId: "hash-b", path: de, version: "vb" },
            ])
        )._unsafeUnwrap();

        expect(found).toEqual([{ analysisId: "hash-b", path: de, hash: "sha256:b" }]);
    });

    it("sends one statement for each page, asks a repeated file once, and sends none for no file", async () => {
        const items = Array.from({ length: ITEM_PAGE_ROWS + 1 }, (_, i) => stepItem(`${out}/f${i}.csv`, {}, { hash: `sha256:${i}` }));
        (await upsertStepItems(pool, analysis("hash-pages"), items))._unsafeUnwrap();
        await stored(
            "hash-pages",
            items.map((item) => ({ path: item.path, version: "v1", sizeBytes: 10, fileKey: null })),
        );
        const files = items.map((item) => ({ analysisId: "hash-pages", path: item.path, version: "v1" }));
        const { querier, calls } = countingQuerier(pool);

        expect((await readHashesOfStored(querier, []))._unsafeUnwrap()).toEqual([]);
        expect(calls()).toBe(0);
        const found = (
            await readHashesOfStored(querier, [...files, ...files.slice(0, 2), { analysisId: "hash-pages", path: "a\u0000b", version: "v1" }])
        )._unsafeUnwrap();

        expect(calls()).toBe(2);
        expect(found.map((row) => row.hash).sort()).toEqual(items.map((_, i) => `sha256:${i}`).sort());
    });
});

describe("the listed items", () => {
    const root = { kind: "index_root", indexRootId: "listed-root" } as const;

    beforeAll(async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('listed-root', 'pending')");
    });

    it("writes the new and the changed items only, and a changed version loses its columns and keeps its group", async () => {
        const first = [listed("a.csv", "v1", { columns: ["x"] }), listed("b.csv", "v1"), listed("c.csv", "v1")];
        expect((await upsertListedItems(pool, root, first))._unsafeUnwrap()).toEqual({ written: 3, refused: 0 });
        (await setItemGroups(pool, root, [{ path: "a.csv", key: "g" }], { kind: "listed", generation: "0" }))._unsafeUnwrap();
        const before = await rowsOf("listed-root");

        const second = [listed("a.csv", "v2"), listed("b.csv", "v1"), listed("d.csv", "v1")];
        expect((await upsertListedItems(pool, root, second))._unsafeUnwrap()).toEqual({ written: 2, refused: 0 });
        expect((await deleteListedItems(pool, root, ["c.csv", "none.csv"]))._unsafeUnwrap()).toBe(1);

        const after = await rowsOf("listed-root");
        expect(after.map((row) => [row.path, row.version, row.columns, row.group_key])).toEqual([
            ["a.csv", "v2", null, "g"],
            ["b.csv", "v1", null, null],
            ["d.csv", "v1", null, null],
        ]);
        expect(after[0]?.changed_at).not.toEqual(before[0]?.changed_at);
        expect(after[0]?.created_at).toEqual(before[0]?.created_at);
        expect(after[1]?.changed_at).toEqual(before[1]?.changed_at);
    });

    it("reads the listed items in pages of 1000 in the byte order of the paths", async () => {
        const items = Array.from({ length: 1500 }, (_, i) => listed(`p/f${String(i).padStart(4, "0")}`));
        (await upsertListedItems(pool, analysis("listed-pages"), [...items, listed("B"), listed("a")]))._unsafeUnwrap();
        (await upsertStepItems(pool, analysis("listed-pages"), [stepItem("runs/r1/s1/output/a.csv")]))._unsafeUnwrap();
        const owner = { kind: "analysis", analysisId: "listed-pages" } as const;

        const first = (await readListedPage(pool, owner, null))._unsafeUnwrap();
        const second = (await readListedPage(pool, owner, first.at(-1)?.path ?? null))._unsafeUnwrap();

        expect(first.length).toBe(1000);
        expect(first.slice(0, 3)).toEqual([
            { path: "B", version: "v1", sizeBytes: 10, kind: "file", fileKey: null },
            { path: "a", version: "v1", sizeBytes: 10, kind: "file", fileKey: null },
            { path: "p/f0000", version: "v1", sizeBytes: 10, kind: "file", fileKey: null },
        ]);
        expect(second.length).toBe(502);
    });

    it("gives the size and the shape of each listed item", async () => {
        const owner = analysis("listed-shapes");
        (
            await upsertListedItems(pool, owner, [
                // Above the range of a 32-bit integer.
                listed("a.csv", "v1", { sizeBytes: 3_000_000_000 }),
                { ...listed("cells.zarr", "v2", { sizeBytes: 40 }), kind: "dataset", dataset: "zarr", members: 7 },
                { ...listed("reads.bam", "v3", { sizeBytes: 20 }), kind: "dataset", dataset: "indexed", members: 2 },
            ])
        )._unsafeUnwrap();

        expect((await readListedPage(pool, owner, null))._unsafeUnwrap()).toEqual([
            { path: "a.csv", version: "v1", sizeBytes: 3_000_000_000, kind: "file", fileKey: null },
            { path: "cells.zarr", version: "v2", sizeBytes: 40, kind: "dataset", dataset: "zarr", members: 7, fileKey: null },
            { path: "reads.bam", version: "v3", sizeBytes: 20, kind: "dataset", dataset: "indexed", members: 2, fileKey: null },
        ]);
    });

    it("keeps the last facts of a repeated path and cleans header and title text", async () => {
        const owner = analysis("clean-facts");
        const path = "runs/r1/s1/output/a.csv";
        const dirty = "a\u0000b\u202ec\u0007d\u2028e\ufefff\ud800g\u2066h";
        const repeated = stepItem(path, { format: dirty, columns: [dirty, "\u0000", "padj"] }, { stepTitle: dirty });

        expect((await upsertStepItems(pool, owner, [stepItem(path), repeated]))._unsafeUnwrap()).toEqual({ written: 1, refused: 0 });
        expect(await rowsOf(owner.analysisId)).toMatchObject([{ path, format: "abcdefgh", step_title: "abcdefgh", columns: ["abcdefgh", "padj"] }]);
    });

    it("rolls back listed writes and deletes in the transaction of the caller", async () => {
        const drive = { kind: "index_root", indexRootId: "listed-transaction" } as const;
        (await ensureIndexRootRow(pool, drive.indexRootId))._unsafeUnwrap();
        (await upsertListedItems(pool, drive, [listed("kept.csv")]))._unsafeUnwrap();
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            (await upsertListedItems(client, drive, [listed("new.csv")]))._unsafeUnwrap();
            expect((await deleteListedItems(client, drive, ["kept.csv"]))._unsafeUnwrap()).toBe(1);
            expect((await readListedPage(client, drive, null))._unsafeUnwrap()).toEqual([
                { path: "new.csv", version: "v1", sizeBytes: 10, kind: "file", fileKey: null },
            ]);
        } finally {
            await client.query("ROLLBACK");
            client.release();
        }

        expect((await readListedPage(pool, drive, null))._unsafeUnwrap()).toEqual([
            { path: "kept.csv", version: "v1", sizeBytes: 10, kind: "file", fileKey: null },
        ]);
    });

    it("writes columns only at the same version, and only where they differ", async () => {
        (await upsertListedItems(pool, root, [listed("col.csv", "v1")]))._unsafeUnwrap();
        const columnsOfCol = async (): Promise<unknown> => (await rowsOf("listed-root")).find((row) => row.path === "col.csv")?.columns;

        (await writeItemColumns(pool, root, [{ path: "col.csv", version: "v0", columns: ["stale"] }]))._unsafeUnwrap();
        expect(await columnsOfCol()).toBeNull();
        (await writeItemColumns(pool, root, [{ path: "col.csv", version: "v1", columns: ["gene\u0000", "padj"] }]))._unsafeUnwrap();
        expect(await columnsOfCol()).toEqual(["gene", "padj"]);
    });

    it("sets the group of exactly the given listed items, and writes only the rows that differ", async () => {
        const owner = analysis("groups");
        const items = Array.from({ length: 2500 }, (_, i) => listed(`f${String(i).padStart(4, "0")}`));
        (await upsertListedItems(pool, owner, items))._unsafeUnwrap();
        const all = items.map((item) => ({ path: item.path, key: "g1" }));

        expect((await setItemGroups(pool, owner, all, { kind: "listed", generation: "0" }))._unsafeUnwrap()).toBe(2500);
        expect((await setItemGroups(pool, owner, all, { kind: "listed", generation: "0" }))._unsafeUnwrap()).toBe(0);
        const next = [{ path: "f0000", key: "g2" }, ...all.slice(1, 1200)];
        expect((await setItemGroups(pool, owner, next, { kind: "listed", generation: "0" }))._unsafeUnwrap()).toBe(1301);
        const { rows } = await pool.query("SELECT group_key, count(*)::int AS n FROM cortex_items WHERE owner_id = 'groups' GROUP BY 1 ORDER BY 1 NULLS LAST");
        expect(rows).toEqual([
            { group_key: "g1", n: 1199 },
            { group_key: "g2", n: 1 },
            { group_key: null, n: 1300 },
        ]);
    });

    it("sets the groups of the items of one step, and leaves each other item", async () => {
        const owner = analysis("step-groups");
        (await upsertStepItems(pool, owner, [stepItem("runs/r1/s1/a"), stepItem("runs/r1/s1/b"), stepItem("runs/r2/s1/c")]))._unsafeUnwrap();
        (await setItemGroups(pool, owner, [{ path: "runs/r2/s1/c", key: "other" }], { kind: "step", runId: "r2", stepId: "s1" }))._unsafeUnwrap();

        (await setItemGroups(pool, owner, [{ path: "runs/r1/s1/a", key: "g" }], { kind: "step", runId: "r1", stepId: "s1" }))._unsafeUnwrap();

        expect((await rowsOf("step-groups")).map((row) => row.group_key)).toEqual(["g", null, "other"]);
    });

    it("copies the columns of an output to the drive item of the same path and stored version", async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('copy-root', 'pending')");
        const drive = { kind: "index_root", indexRootId: "copy-root" } as const;
        (
            await upsertStepItems(pool, analysis("copy-a"), [
                stepItem("runs/r1/s1/output/de.csv", { columns: ["padj"] }),
                stepItem("runs/r1/s1/output/other.csv", { columns: ["x"], sizeBytes: 11 }),
            ])
        )._unsafeUnwrap();
        (await upsertStepItems(pool, analysis("copy-b"), [stepItem("runs/r9/s1/output/b.csv", { columns: ["y"] })]))._unsafeUnwrap();
        const places = [
            { analysisId: "copy-a", folder: "out/copy-a" },
            { analysisId: "copy-b", folder: "" },
        ];
        (
            await recordStoredFiles(pool, { analysisId: "copy-a", indexRootId: drive.indexRootId, folder: "out/copy-a" }, [
                { path: "runs/r1/s1/output/de.csv", sizeBytes: 10, version: "v1", fileKey: null },
            ])
        )._unsafeUnwrap();
        (
            await recordStoredFiles(pool, { analysisId: "copy-b", indexRootId: drive.indexRootId, folder: "" }, [
                { path: "runs/r9/s1/output/b.csv", sizeBytes: 10, version: "v1", fileKey: null },
            ])
        )._unsafeUnwrap();

        (
            await upsertListedItems(pool, drive, [
                listed("out/copy-a/runs/r1/s1/output/de.csv", "v1", { sizeBytes: 12 }),
                listed("out/copy-a/runs/r1/s1/output/other.csv"),
                listed("runs/r9/s1/output/b.csv"),
            ])
        )._unsafeUnwrap();
        expect((await copyOutputColumns(pool, "copy-root", places))._unsafeUnwrap()).toBe(2);
        expect((await copyOutputColumns(pool, "copy-root", places))._unsafeUnwrap()).toBe(0);
        expect((await rowsOf("copy-root")).map((row) => row.columns)).toEqual([["padj"], null, ["y"]]);
    });

    it("copies columns only to the recorded index root when the path and version match in each root", async () => {
        const owner = analysis("copy-owner-roots");
        const place = { analysisId: owner.analysisId, folder: `out/${owner.analysisId}` };
        const storedRoot = "copy-root-stored";
        const otherRoot = "copy-root-other";
        const file = stepItem("runs/r1/s1/output/de.csv", { columns: ["padj"] });
        const copy = listed(`${place.folder}/${file.path}`, "v1");
        (await upsertStepItems(pool, owner, [file]))._unsafeUnwrap();
        (
            await recordStoredFiles(pool, { analysisId: owner.analysisId, indexRootId: storedRoot, folder: place.folder }, [
                { path: file.path, sizeBytes: file.sizeBytes, version: "v1", fileKey: null },
            ])
        )._unsafeUnwrap();
        for (const indexRootId of [storedRoot, otherRoot]) {
            (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
            (await upsertListedItems(pool, { kind: "index_root", indexRootId }, [copy]))._unsafeUnwrap();
        }

        expect((await copyOutputColumns(pool, otherRoot, [place]))._unsafeUnwrap()).toBe(0);
        expect((await rowsOf(otherRoot)).map((row) => row.columns)).toEqual([null]);
        expect((await copyOutputColumns(pool, storedRoot, [place]))._unsafeUnwrap()).toBe(1);
        expect((await rowsOf(storedRoot)).map((row) => row.columns)).toEqual([["padj"]]);
    });

    it.each([
        ["no recorded version", null],
        ["a different recorded version", "v2"],
    ] as const)("copies no columns for an equal path and size with %s", async (_label, storedVersion) => {
        const owner = analysis(`copy-owner-${storedVersion ?? "missing"}`);
        const indexRootId = `copy-root-${storedVersion ?? "missing"}`;
        const file = stepItem("runs/r1/s1/output/de.csv", { columns: ["padj"] });
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        (await upsertStepItems(pool, owner, [file]))._unsafeUnwrap();
        (await upsertListedItems(pool, { kind: "index_root", indexRootId }, [listed(`out/${file.path}`)]))._unsafeUnwrap();
        if (storedVersion !== null) {
            (
                await recordStoredFiles(pool, { analysisId: owner.analysisId, indexRootId, folder: "out" }, [
                    { path: file.path, sizeBytes: file.sizeBytes, version: storedVersion, fileKey: null },
                ])
            )._unsafeUnwrap();
        }

        expect((await copyOutputColumns(pool, indexRootId, [{ analysisId: owner.analysisId, folder: "out" }]))._unsafeUnwrap()).toBe(0);
        expect((await rowsOf(indexRootId)).map((row) => row.columns)).toEqual([null]);
    });

    it.each([
        ["the listing, then the record", "listing-first"],
        ["the record, then the listing", "record-first"],
    ] as const)("gives the file of the drive the columns of its output after %s", async (_label, order) => {
        const owner = analysis(`order-${order}`);
        const indexRootId = `order-root-${order}`;
        const place = { analysisId: owner.analysisId, indexRootId, folder: "out" };
        const file = stepItem("runs/r1/s1/output/de.csv", { columns: ["padj"] });
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        (await upsertStepItems(pool, owner, [file]))._unsafeUnwrap();
        const list = async (): Promise<void> => {
            (await upsertListedItems(pool, { kind: "index_root", indexRootId }, [listed(`out/${file.path}`)]))._unsafeUnwrap();
            (await copyOutputColumns(pool, indexRootId, [place]))._unsafeUnwrap();
        };
        const record = async (): Promise<void> => {
            (await recordStoredFiles(pool, place, [{ path: file.path, sizeBytes: file.sizeBytes, version: "v1", fileKey: null }]))._unsafeUnwrap();
        };

        for (const step of order === "listing-first" ? [list, record] : [record, list]) await step();

        expect((await rowsOf(indexRootId)).map((row) => row.columns)).toEqual([["padj"]]);
    });

    it("copies on a record only to the files of its analysis, in its index root, at its version", async () => {
        const owner = analysis("record-copy-a");
        const other = analysis("record-copy-b");
        const place = { analysisId: owner.analysisId, indexRootId: "record-copy-root", folder: "a" };
        const otherRoot = "record-copy-other-root";
        const de = stepItem("runs/r1/s1/output/de.csv", { columns: ["padj"] });
        const old = stepItem("runs/r1/s1/output/old.csv", { columns: ["old"] });
        const copies = [de, old].map(({ path, sizeBytes }) => ({ path, sizeBytes, version: "v1", fileKey: null }));
        (await upsertStepItems(pool, owner, [de, old]))._unsafeUnwrap();
        (await upsertStepItems(pool, other, [stepItem(de.path, { columns: ["theirs"] })]))._unsafeUnwrap();
        (await recordStoredFiles(pool, { ...place, analysisId: other.analysisId, folder: "b" }, copies))._unsafeUnwrap();
        for (const indexRootId of [place.indexRootId, otherRoot]) (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        const drive = { kind: "index_root", indexRootId: place.indexRootId } as const;
        (await upsertListedItems(pool, drive, [listed(`a/${de.path}`), listed(`a/${old.path}`, "v2"), listed(`b/${de.path}`)]))._unsafeUnwrap();
        (await upsertListedItems(pool, { kind: "index_root", indexRootId: otherRoot }, [listed(`a/${de.path}`)]))._unsafeUnwrap();

        expect((await recordStoredFiles(pool, place, copies))._unsafeUnwrap()).toBe(2);

        expect((await rowsOf(place.indexRootId)).map((row) => [row.path, row.columns])).toEqual([
            [`a/${de.path}`, ["padj"]],
            [`a/${old.path}`, null],
            [`b/${de.path}`, null],
        ]);
        expect((await rowsOf(otherRoot)).map((row) => row.columns)).toEqual([null]);
    });

    it("gives the names that are an analysis", async () => {
        const known = (await knownAnalyses(pool, ["copy-a", "raw", "copy-b"]))._unsafeUnwrap();

        expect([...known].sort()).toEqual(["copy-a", "copy-b"]);
    });

    it("makes a pending profile row for an index root that has none, and keeps one that exists", async () => {
        (await ensureIndexRootRow(pool, "new-root"))._unsafeUnwrap();
        await pool.query("UPDATE cortex_index_root_profiles SET status = 'failed' WHERE index_root_id = 'new-root'");
        (await ensureIndexRootRow(pool, "new-root"))._unsafeUnwrap();

        const [profile] = (await readIndexRootProfiles(pool, ["new-root"]))._unsafeUnwrap();
        expect(profile?.status).toBe("failed");
    });

    it("deletes the items of a removed index root with its profile, and a late writer writes nothing", async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('gone-root', 'pending')");
        const drive = { kind: "index_root", indexRootId: "gone-root" } as const;
        (await upsertListedItems(pool, drive, [listed("a.csv")]))._unsafeUnwrap();

        (await deleteIndexRootProfiles(pool, ["gone-root"]))._unsafeUnwrap();
        expect(await rowsOf("gone-root")).toEqual([]);

        const late = await upsertListedItems(pool, drive, [listed("late.csv")]);
        expect(await rowsOf("gone-root")).toEqual([]);
        expect(late._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_items_index_root_fkey" });
    });

    it("moves an analysis, and writes nothing when the record names the project", async () => {
        expect((await setAnalysisProject(pool, "move-a", "p1"))._unsafeUnwrap()).toBe(true);
        const before = await pool.query("SELECT xmin::text AS xmin, project_id FROM cortex_analysis_projects WHERE analysis_id = 'move-a'");

        expect((await setAnalysisProject(pool, "move-a", "p1"))._unsafeUnwrap()).toBe(false);
        expect((await pool.query("SELECT xmin::text AS xmin, project_id FROM cortex_analysis_projects WHERE analysis_id = 'move-a'")).rows).toEqual(
            before.rows,
        );
        expect((await setAnalysisProject(pool, "move-a", "p2"))._unsafeUnwrap()).toBe(true);
    });
});

type PlanNode = { "Node Type": string; "Index Name"?: string; Plans?: PlanNode[] };

function nodesOf(node: PlanNode): PlanNode[] {
    return [node, ...(node.Plans ?? []).flatMap(nodesOf)];
}

describe("the plans of the reads of one analysis beside 50,000 items of another one", () => {
    let planPool: Pool;
    let dropPlanPool: () => Promise<void>;
    const statements: { text: string; values: unknown[] }[] = [];

    beforeAll(async () => {
        const rig = await setupDbosForTests("items_plans");
        planPool = rig.pool;
        dropPlanPool = () => rig.drop();
        await planPool.query(
            `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, size_bytes, format, shape, hash, run_id, step_id, step_title, role, artifact_type)
             SELECT 'analysis', 'big', 'runs/r' || (n % 50) || '/s1/output/f' || n, 'step', 1, NULL, 'file', 'h', 'r' || (n % 50), 's1', 't', 'output', 'output'
             FROM generate_series(1, 50000) AS n`,
        );
        const owner = analysis("small");
        (await upsertStepItems(planPool, owner, [stepItem("runs/r1/s1/output/a.csv")]))._unsafeUnwrap();
        (await upsertSessionItem(planPool, owner, sessionItem("report-sessions/t-1/a")))._unsafeUnwrap();
        await planPool.query("ANALYZE cortex_items");

        const querier: Querier = {
            query: (...args) => {
                const [config, values] = args;
                // A copy, because a read can add values to its array after it sends a statement.
                const params: readonly unknown[] = (typeof config === "string" ? values : config.values) ?? [];
                statements.push({ text: typeof config === "string" ? config : config.text, values: [...params] });
                return planPool.query(...args);
            },
        };
        (await queryArtifactPage(querier, "small", PATH_SORT))._unsafeUnwrap();
        (await queryStepArtifactPaths(querier, "small", "r1", "s1", 10))._unsafeUnwrap();
        (await queryUnsyncedStepArtifacts(querier, "small", "r1", "s1"))._unsafeUnwrap();
        (await queryAnalysisArtifacts(querier, "small"))._unsafeUnwrap();
        (await queryArtifactOrigins(querier, "small", ["runs/r1/s1/output/a.csv"]))._unsafeUnwrap();
        (await countArtifactsByRuns(querier, "small", ["r1"]))._unsafeUnwrap();
        (await queryStepSummaryPaths(querier, "small", "r1"))._unsafeUnwrap();
        (await queryStepTemplateArtifacts(querier, "small", "r1", "s1"))._unsafeUnwrap();
        (await pathsOfRuns(querier, "small", [{ runId: "r1", stepId: null }]))._unsafeUnwrap();
        (await setArtifactIds(querier, "small", [{ path: "runs/r1/s1/output/a.csv", artifactId: "art-small" }]))._unsafeUnwrap();
        (await readHashesOfStored(querier, [{ analysisId: "small", path: "runs/r1/s1/output/a.csv", version: "v1" }]))._unsafeUnwrap();
    });

    afterAll(async () => {
        await dropPlanPool();
    });

    it("reads no row of the other analysis", async () => {
        expect(statements.length).toBe(12);
        for (const statement of statements) {
            const { rows } = await planPool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(`EXPLAIN (FORMAT JSON) ${statement.text}`, statement.values);
            const plan = rows[0]?.["QUERY PLAN"][0].Plan;
            const nodes = plan === undefined ? [] : nodesOf(plan);
            expect({ text: statement.text, seq: nodes.filter((node) => node["Node Type"] === "Seq Scan").length }).toEqual({ text: statement.text, seq: 0 });
            expect(nodes.some((node) => node["Index Name"] !== undefined)).toBe(true);
        }
    });
});

describe("the key of a file", () => {
    type KeyRow = { path: string; file_id: string | null; columns: string[] | null; changed_at: Date };
    const keysOf = async (ownerId: string): Promise<KeyRow[]> =>
        (await pool.query<KeyRow>("SELECT path, file_id, columns, changed_at FROM cortex_items WHERE owner_id = $1 ORDER BY path", [ownerId])).rows;

    it("keeps the key of a listed file, and reads it", async () => {
        const owner = analysis("key-listed");
        (await upsertListedItems(pool, owner, [listed("a.csv", "v1", { fileKey: "k1" }), listed("b.csv")]))._unsafeUnwrap();

        const page = (await readListedPage(pool, owner, null))._unsafeUnwrap();

        expect(page.map(({ path, fileKey }) => ({ path, fileKey }))).toEqual([
            { path: "a.csv", fileKey: "k1" },
            { path: "b.csv", fileKey: null },
        ]);
    });

    it("scenario: a file with no key", async () => {
        const owner = analysis("key-kept");
        (await upsertListedItems(pool, owner, [listed("a.csv", "v1", { fileKey: "k1" })]))._unsafeUnwrap();

        expect((await upsertListedItems(pool, owner, [listed("a.csv")]))._unsafeUnwrap().written).toBe(0);
        expect(await keysOf("key-kept")).toMatchObject([{ file_id: "k1" }]);
        expect((await upsertListedItems(pool, owner, [listed("a.csv", "v2")]))._unsafeUnwrap().written).toBe(1);
        expect(await keysOf("key-kept")).toMatchObject([{ file_id: "k1" }]);
    });

    it("writes a key that is new for a file of the same version, and keeps what a reader found", async () => {
        const owner = analysis("key-late");
        (await upsertListedItems(pool, owner, [listed("a.csv")]))._unsafeUnwrap();
        (await writeItemColumns(pool, owner, [{ path: "a.csv", version: "v1", columns: ["gene"] }]))._unsafeUnwrap();
        const before = presentAt(await keysOf("key-late"), 0, "the item");

        expect((await upsertListedItems(pool, owner, [listed("a.csv", "v1", { fileKey: "k1" })]))._unsafeUnwrap().written).toBe(1);

        expect(await keysOf("key-late")).toEqual([{ path: "a.csv", file_id: "k1", columns: ["gene"], changed_at: before.changed_at }]);
        expect((await upsertListedItems(pool, owner, [listed("a.csv", "v1", { fileKey: "k1" })]))._unsafeUnwrap().written).toBe(0);
    });

    it("takes no key that no file can have as a key", async () => {
        const owner = analysis("key-bad");
        const bad = ["", "k".repeat(201), "a\u0000b"];
        (
            await upsertListedItems(
                pool,
                owner,
                bad.map((fileKey, at) => listed(`${at}.csv`, "v1", { fileKey })),
            )
        )._unsafeUnwrap();

        expect((await keysOf("key-bad")).map((row) => row.file_id)).toEqual([null, null, null]);
    });

    it("keeps the key of each stored file, also of a synthesis, and a null key removes none", async () => {
        const owner = analysis("key-stored");
        const place = { analysisId: owner.analysisId, indexRootId: "drive", folder: "" };
        const paths = ["runs/r1/s1/output/a.csv", "runs/r1/synthesis.json", "out.csv"] as const;
        (await upsertStepItems(pool, owner, [stepItem(paths[0])]))._unsafeUnwrap();
        (
            await upsertSynthesisItem(pool, owner, {
                path: paths[1],
                sizeBytes: 10,
                format: "json",
                columns: null,
                origin: { by: "run", runId: "r1", role: "synthesis" },
            })
        )._unsafeUnwrap();
        (await upsertSessionItem(pool, owner, sessionItem(paths[2])))._unsafeUnwrap();
        const files = (fileKey: string | null) => paths.map((path) => ({ path, version: "s1", sizeBytes: path === "out.csv" ? 3 : 10, fileKey }));

        expect((await recordStoredFiles(pool, place, files(null)))._unsafeUnwrap()).toBe(3);
        expect((await recordStoredFiles(pool, place, files("k")))._unsafeUnwrap()).toBe(3);
        expect((await recordStoredFiles(pool, place, files(null)))._unsafeUnwrap()).toBe(0);
        expect((await recordStoredFiles(pool, place, files("k")))._unsafeUnwrap()).toBe(0);

        expect((await keysOf("key-stored")).map((row) => row.file_id)).toEqual(["k", "k", "k"]);
    });

    const HOST_ORDERS = [
        ["the listing, then the record", "listing-first"],
        ["the record, then the listing", "record-first"],
    ] as const;

    it.each(HOST_ORDERS)("scenario: a host that stores an output and names no key, with %s", async (_label, order) => {
        const owner = analysis(`key-copy-${order}`);
        const indexRootId = `key-copy-root-${order}`;
        const place = { analysisId: owner.analysisId, indexRootId, folder: "out" };
        const paths = ["runs/r1/s1/output/a.csv", "runs/r1/synthesis.json"] as const;
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        (await upsertStepItems(pool, owner, [stepItem(paths[0])]))._unsafeUnwrap();
        (
            await upsertSynthesisItem(pool, owner, {
                path: paths[1],
                sizeBytes: 10,
                format: "json",
                columns: null,
                origin: { by: "run", runId: "r1", role: "synthesis" },
            })
        )._unsafeUnwrap();
        const list = async (): Promise<void> => {
            (
                await upsertListedItems(
                    pool,
                    { kind: "index_root", indexRootId },
                    paths.map((path, at) => listed(`out/${path}`, "v1", { fileKey: `k${at + 1}` })),
                )
            )._unsafeUnwrap();
            (await copyStoredKeys(pool, indexRootId, [place]))._unsafeUnwrap();
        };
        const record = async (): Promise<void> => {
            const files = paths.map((path) => ({ path, sizeBytes: 10, version: "v1", fileKey: null }));
            (await recordStoredFiles(pool, place, files))._unsafeUnwrap();
        };

        for (const step of order === "listing-first" ? [list, record] : [record, list]) await step();

        expect((await keysOf(owner.analysisId)).map((row) => row.file_id)).toEqual(["k1", "k2"]);
    });

    it("takes the key only from the listed file at the stored place, with the stored version and size", async () => {
        const owner = analysis("key-match");
        const indexRootId = "key-match-root";
        const place = { analysisId: owner.analysisId, indexRootId, folder: "" };
        const names = ["ok", "version", "size", "nokey", "elsewhere"];
        const paths = names.map((name) => `runs/r1/s1/output/${name}.csv`);
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        (
            await upsertStepItems(
                pool,
                owner,
                paths.map((path) => stepItem(path)),
            )
        )._unsafeUnwrap();
        const files = paths.map((path) => ({ path, sizeBytes: 10, version: "v1", fileKey: null }));
        (await recordStoredFiles(pool, place, files))._unsafeUnwrap();
        const [ok = "", version = "", size = "", nokey = "", elsewhere = ""] = paths;
        (
            await upsertListedItems(pool, { kind: "index_root", indexRootId }, [
                listed(ok, "v1", { fileKey: "k-ok" }),
                listed(version, "v2", { fileKey: "k-version" }),
                listed(size, "v1", { fileKey: "k-size", sizeBytes: 11 }),
                listed(nokey),
                listed(`below/${elsewhere}`, "v1", { fileKey: "k-elsewhere" }),
            ])
        )._unsafeUnwrap();

        expect((await copyStoredKeys(pool, indexRootId, [place]))._unsafeUnwrap()).toBe(1);
        expect((await copyStoredKeys(pool, indexRootId, [place]))._unsafeUnwrap()).toBe(0);

        const keys = Object.fromEntries((await keysOf(owner.analysisId)).map((row) => [row.path, row.file_id]));
        expect(keys).toEqual({ [ok]: "k-ok", [version]: null, [size]: null, [nokey]: null, [elsewhere]: null });
    });

    it("keeps the key that a record names over the key of the listing", async () => {
        const owner = analysis("key-named");
        const indexRootId = "key-named-root";
        const place = { analysisId: owner.analysisId, indexRootId, folder: "" };
        const path = "runs/r1/s1/output/a.csv";
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        (await upsertStepItems(pool, owner, [stepItem(path)]))._unsafeUnwrap();
        (await upsertListedItems(pool, { kind: "index_root", indexRootId }, [listed(path, "v1", { fileKey: "old" })]))._unsafeUnwrap();

        (await recordStoredFiles(pool, place, [{ path, sizeBytes: 10, version: "v1", fileKey: "new" }]))._unsafeUnwrap();

        expect((await keysOf(owner.analysisId)).map((row) => row.file_id)).toEqual(["new"]);
    });

    it("finds the outputs of a list of keys, and no listed item", async () => {
        const owner = analysis("key-find");
        const drive = { kind: "index_root", indexRootId: "key-find-root" } as const;
        const path = "runs/r1/s1/output/a.csv";
        (await ensureIndexRootRow(pool, drive.indexRootId))._unsafeUnwrap();
        (await upsertStepItems(pool, owner, [stepItem(path)]))._unsafeUnwrap();
        (
            await recordStoredFiles(pool, { ...drive, analysisId: owner.analysisId, folder: "" }, [{ path, sizeBytes: 10, version: "v1", fileKey: "find-1" }])
        )._unsafeUnwrap();
        (await upsertListedItems(pool, drive, [listed("b.csv", "v1", { fileKey: "find-2" })]))._unsafeUnwrap();
        (await upsertListedItems(pool, owner, [listed("input.csv", "v1", { fileKey: "find-3" })]))._unsafeUnwrap();
        const absent = Array.from({ length: ITEM_PAGE_ROWS }, (_, at) => `absent-${at}`);

        const found = (await findOutputsByKey(pool, [...absent, "find-1", "find-1", "find-2", "find-3", "a\u0000b"]))._unsafeUnwrap();

        expect(found).toEqual([{ analysisId: owner.analysisId, path, fileKey: "find-1" }]);
    });

    it("finds an item by its key with an index", async () => {
        const { rows } = await pool.query<{ indexdef: string }>(
            "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_cortex_items_file'",
        );
        expect(rows[0]?.indexdef).toContain("(file_id) WHERE (file_id IS NOT NULL)");
    });
});
