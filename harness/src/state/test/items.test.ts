/**
 * The items (`cortex_items`): the checks of the table, each write, each read, and the plans of the reads of one
 * analysis beside 50,000 items of another one.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { createThreadStore } from "../../memory/thread-store.js";
import type { Querier } from "../db.js";
import { setItemGroups, upsertNotes } from "../file-notes.js";
import { deleteIndexRootProfiles, ensureIndexRootRow, readIndexRootProfiles } from "../index-root-profiles.js";
import {
    copyOutputColumns,
    countArtifactsByRuns,
    deleteListedItems,
    deleteSessionItems,
    isItemPath,
    knownAnalyses,
    setAnalysisProject,
    pathsOfRuns,
    queryAnalysisArtifacts,
    queryArtifactOrigins,
    queryArtifactPage,
    queryStepArtifactPaths,
    queryStepSummaryPaths,
    queryStepTemplateArtifacts,
    queryUnsyncedStepArtifacts,
    readItemsBefore,
    readListedPage,
    recordStoredFiles,
    setArtifactIds,
    updateFileIds,
    upsertListedItems,
    upsertSessionItem,
    upsertStepItems,
    upsertSynthesisItem,
    writeItemColumns,
    type AnalysisOwner,
    type ArtifactPageQuery,
    type ItemOf,
    type ListedItem,
} from "../items.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("items"));
});

afterAll(async () => {
    await drop();
});

function analysis(analysisId: string, projectId = "p1"): AnalysisOwner {
    return { kind: "analysis", analysisId, projectId };
}

function stepItem(path: string, over: Partial<ItemOf<"step">> = {}, origin: Partial<ItemOf<"step">["origin"]> = {}): ItemOf<"step"> {
    const [, runId = "r1", stepId = "s1"] = path.split("/");
    return {
        path,
        sizeBytes: 10,
        format: "csv",
        columns: null,
        ...over,
        origin: { by: "step", runId, stepId, stepTitle: "DE", role: "output", hash: "sha256:h", artifactType: "output", template: null, ...origin },
    };
}

function sessionItem(path: string, origin: ItemOf<"thread">["origin"] = { by: "thread", threadId: "t1", hash: "sha256:s" }): ItemOf<"thread"> {
    return { path, sizeBytes: 3, format: null, columns: null, origin };
}

function listed(path: string, version = "v1", over: Partial<{ sizeBytes: number; columns: string[] | null }> = {}): ListedItem {
    return { path, sizeBytes: 10, format: "csv", columns: null, version, modifiedAt: "2026-12-01T00:00:00.000Z", kind: "file", ...over };
}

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
        (await updateFileIds(pool, [{ artifactId: "art-1", fileId: "file-1" }]))._unsafeUnwrap();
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
        (await updateFileIds(pool, [{ artifactId: "art-stored", fileId: "file-stored" }]))._unsafeUnwrap();
        (
            await upsertNotes(pool, owner, [
                { note: { target: "item", path: output.path, note: { description: "results", kind: "result-table" } }, embedding: null },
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
            { path: output.path, version: "drive-output", sizeBytes: output.sizeBytes },
            { path: chat.path, version: "drive-chat", sizeBytes: chat.sizeBytes },
            { path: wrongSize.path, version: "drive-old", sizeBytes: wrongSize.sizeBytes - 1 },
            { path: input.path, version: "drive-input", sizeBytes: input.sizeBytes },
            { path: "missing.csv", version: "drive-missing", sizeBytes: 10 },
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
        const files = [{ path: file.path, sizeBytes: file.sizeBytes, version: "v1" }];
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
        const files = [step, chat, synthesis].map(({ path, sizeBytes }) => ({ path, sizeBytes, version: "drive-v1" }));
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

    it("keeps the stored copy when the thread is purged", async () => {
        const owner = analysis("stored-purge");
        const place = { analysisId: owner.analysisId, indexRootId: "drive", folder: "" };
        const store = createThreadStore(pool);
        const file = sessionItem("conversation-sessions/stored-thread/output.csv", { by: "thread", threadId: "stored-thread", hash: "sha256:chat" });
        (await store.createThread({ threadId: file.origin.threadId, analysisId: owner.analysisId, userId: "u1" }))._unsafeUnwrap();
        (await upsertSessionItem(pool, owner, file))._unsafeUnwrap();
        expect((await recordStoredFiles(pool, place, [{ path: file.path, sizeBytes: file.sizeBytes, version: "drive-v1" }]))._unsafeUnwrap()).toBe(1);

        (await store.purgeThread(file.origin.threadId))._unsafeUnwrap();
        expect(await rowsOf(owner.analysisId)).toMatchObject([
            { path: file.path, origin: "analysis", thread_id: null, stored_version: "drive-v1", stored_index_root_id: place.indexRootId },
        ]);
    });

    it("records 2,500 versions in pages and sends no statement for an empty list", async () => {
        const owner = analysis("stored-pages");
        const place = { analysisId: owner.analysisId, indexRootId: "drive", folder: "" };
        const items = Array.from({ length: 2500 }, (_, i) => stepItem(`runs/r1/s1/output/p${i}.csv`));
        (await upsertStepItems(pool, owner, items))._unsafeUnwrap();
        const files = items.map(({ path, sizeBytes }) => ({ path, sizeBytes, version: "drive-v1" }));
        const { querier, calls } = countingQuerier(pool);

        expect((await recordStoredFiles(querier, place, []))._unsafeUnwrap()).toBe(0);
        expect(calls()).toBe(0);
        expect((await recordStoredFiles(querier, place, files))._unsafeUnwrap()).toBe(2500);
        expect(calls()).toBeLessThanOrEqual(6);
        const stored = await rowsOf(owner.analysisId);
        expect(stored.filter((row) => row.stored_version === "drive-v1" && row.stored_index_root_id === place.indexRootId)).toHaveLength(2500);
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
        (await updateFileIds(pool, [{ artifactId: "art-de", fileId: "file-de" }]))._unsafeUnwrap();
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
            { path: "B", version: "v1" },
            { path: "a", version: "v1" },
            { path: "p/f0000", version: "v1" },
        ]);
        expect(second.length).toBe(502);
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
            expect((await readListedPage(client, drive, null))._unsafeUnwrap()).toEqual([{ path: "new.csv", version: "v1" }]);
        } finally {
            await client.query("ROLLBACK");
            client.release();
        }

        expect((await readListedPage(pool, drive, null))._unsafeUnwrap()).toEqual([{ path: "kept.csv", version: "v1" }]);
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
                { path: "runs/r1/s1/output/de.csv", sizeBytes: 10, version: "v1" },
            ])
        )._unsafeUnwrap();
        (
            await recordStoredFiles(pool, { analysisId: "copy-b", indexRootId: drive.indexRootId, folder: "" }, [
                { path: "runs/r9/s1/output/b.csv", sizeBytes: 10, version: "v1" },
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
                { path: file.path, sizeBytes: file.sizeBytes, version: "v1" },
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
                    { path: file.path, sizeBytes: file.sizeBytes, version: storedVersion },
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
            (await recordStoredFiles(pool, place, [{ path: file.path, sizeBytes: file.sizeBytes, version: "v1" }]))._unsafeUnwrap();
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
        const copies = [de, old].map(({ path, sizeBytes }) => ({ path, sizeBytes, version: "v1" }));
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

    it("gives the item at a path, or the dataset whose folder holds it, that changed before the step started", async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('before-root', 'pending')");
        const drive = { kind: "index_root", indexRootId: "before-root" } as const;
        const dataset = (path: string, shape: "zarr" | "10x"): ListedItem => ({
            ...listed(path, "d1"),
            kind: "dataset",
            dataset: shape,
            members: 3,
        });
        (await upsertListedItems(pool, drive, [listed("a.csv"), dataset("cells", "zarr"), dataset("sc", "10x"), listed("sc/web.html", "w1")]))._unsafeUnwrap();
        await pool.query(
            `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status, started_at)
             VALUES ('before-run', 's1', 'a1', 0, 'x', 'running', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))`,
        );
        (await upsertListedItems(pool, drive, [listed("late.csv")]))._unsafeUnwrap();

        const found = (
            await readItemsBefore(
                pool,
                ["a.csv", "cells/c/0/0", "sc/web.html", "sc/matrix.mtx.gz", "late.csv", "a.csv/x", "none"].map((path) => ({
                    indexRootId: "before-root",
                    path,
                })),
                { runId: "before-run", stepId: "s1" },
            )
        )._unsafeUnwrap();

        expect(found.map((row) => [row.path, row.item, row.shape, row.version]).sort()).toEqual([
            ["a.csv", "a.csv", "file", "v1"],
            ["cells/c/0/0", "cells", "dataset", "d1"],
            ["sc/matrix.mtx.gz", "sc", "dataset", "d1"],
            ["sc/web.html", "sc/web.html", "file", "w1"],
        ]);

        const keys = [{ indexRootId: drive.indexRootId, path: "a.csv" }];
        await pool.query(
            `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status)
             VALUES ('before-run', 'pending', 'a1', 0, 'x', 'pending')`,
        );
        expect((await readItemsBefore(pool, keys, { runId: "before-run", stepId: "pending" }))._unsafeUnwrap()).toEqual([]);
        expect((await readItemsBefore(pool, keys, { runId: "before-run", stepId: "missing" }))._unsafeUnwrap()).toEqual([]);
        (await upsertListedItems(pool, drive, [listed("a.csv", "v2")]))._unsafeUnwrap();
        expect((await readItemsBefore(pool, keys, { runId: "before-run", stepId: "s1" }))._unsafeUnwrap()).toEqual([]);
    });

    it("reads versions before a step across drives in pages, and ignores duplicate keys", async () => {
        const drives = ["before-page-a", "before-page-b"];
        const items = Array.from({ length: 600 }, (_, i) => listed(`raw/f${i}.csv`, `v${i}`, { sizeBytes: i }));
        for (const indexRootId of drives) {
            (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
            (await upsertListedItems(pool, { kind: "index_root", indexRootId }, items))._unsafeUnwrap();
        }
        await pool.query(
            `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status, started_at)
             VALUES ('before-pages', 's1', 'a1', 0, 'x', 'running', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))`,
        );
        const keys = drives.flatMap((indexRootId) => items.map(({ path }) => ({ indexRootId, path })));
        const { querier, calls } = countingQuerier(pool);

        const found = (await readItemsBefore(querier, [...keys, ...keys.slice(0, 2)], { runId: "before-pages", stepId: "s1" }))._unsafeUnwrap();

        expect(calls()).toBe(2);
        expect(found).toHaveLength(keys.length);
        expect(found).toContainEqual({
            indexRootId: "before-page-b",
            path: "raw/f599.csv",
            item: "raw/f599.csv",
            shape: "file",
            version: "v599",
            sizeBytes: 599,
        });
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
        ({ pool: planPool, drop: dropPlanPool } = await withSchema("items_plans"));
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
        (await updateFileIds(querier, [{ artifactId: "art-small", fileId: "f" }]))._unsafeUnwrap();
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
