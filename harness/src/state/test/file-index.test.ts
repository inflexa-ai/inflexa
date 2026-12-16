/**
 * The file index of the projects (`cortex_file_index`): the checks of the table and the predicate that mirrors the check
 * of the entry, the writes on the natural key, the replace of the profile rows of one owner in one transaction, the
 * delete and the move of the rows of an owner, the delete of the rows of the session files, the search over the reach
 * of a view, and the old per-analysis tables that a move reads and drops.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { forgetMigrations, withSchema } from "../../__tests__/setup/postgres.js";
import { searchIndexName } from "../../workspace/search-config.js";
import { deleteSessionArtifacts, deleteSessionArtifactsUnder, upsertSessionArtifact } from "../artifacts.js";
import type { Querier } from "../db.js";
import {
    deleteFileIndexOfAnalysis,
    deleteFileIndexOfSource,
    dropOldSearchTable,
    FILE_INDEX_HIT_DESCRIPTION_CHARS,
    FILE_INDEX_PAGE_ROWS,
    isStagedPath,
    moveFileIndexOfAnalysis,
    oldSearchTableExists,
    readOldSearchRows,
    replaceFileIndexProfile,
    searchFileIndex,
    upsertFileIndexRows,
    type FileIndexOwner,
    type FileIndexProfileRow,
    type FileIndexQuery,
    type FileIndexReach,
    type FileIndexRow,
    type OldSearchPage,
} from "../file-index.js";
import { initCortexState } from "../init.js";
import { createVectorStore } from "../vector-store.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("file-index"));
});

afterEach(async () => {
    await drop();
});

const A: FileIndexOwner = { kind: "analysis", analysisId: "a", projectId: "p" };
const B: FileIndexOwner = { kind: "analysis", analysisId: "b", projectId: "p" };
const C: FileIndexOwner = { kind: "analysis", analysisId: "c", projectId: "p" };
const D: FileIndexOwner = { kind: "analysis", analysisId: "d", projectId: "q" };
const S1: FileIndexOwner = { kind: "source", sourceId: "s1" };
const S2: FileIndexOwner = { kind: "source", sourceId: "s2" };

function output(entry: string, embedding: readonly number[] = [1, 0, 0], more: Partial<FileIndexRow> = {}): FileIndexRow {
    return { type: "output", entry, ownerKind: "run", runId: "r1", stepId: "de", embedding, ...more };
}

function group(entry: string, embedding: readonly number[] = [0, 1, 0]): FileIndexProfileRow {
    return { type: "input-group", entry, details: { count: 2 }, embedding };
}

async function write(owner: FileIndexOwner, rows: readonly FileIndexRow[]): Promise<void> {
    (await upsertFileIndexRows(pool, owner, rows))._unsafeUnwrap();
}

/** The character of a code point, thus a case names a control or a format character in plain ASCII. */
function ch(codePoint: number): string {
    return String.fromCodePoint(codePoint);
}

/** The characters that no text value can hold. */
const NUL = String.fromCharCode(0);
const LONE_SURROGATE = String.fromCharCode(0xd800);

/** Each entry that the check of the entry refuses or takes: one table for the check and for `isStagedPath`. */
const ENTRY_CASES: readonly (readonly [label: string, entry: string, accepted: boolean])[] = [
    ["a parent segment", "../x", false],
    ["a parent segment inside", "a/../b", false],
    ["a parent path", "..", false],
    ["a current segment", "./a", false],
    ["a current path", ".", false],
    ["an absolute path", "/runs/x", false],
    ["an empty segment", "runs//x", false],
    ["a trailing slash", "a/", false],
    ["an empty path", "", false],
    ["a bidi override", `a${ch(0x202e)}b.csv`, false],
    ["a bidi isolate", `a${ch(0x2066)}b`, false],
    ["a right-to-left mark", `a${ch(0x200f)}b`, false],
    ["an Arabic letter mark", `a${ch(0x061c)}b`, false],
    ["a line separator", `a${ch(0x2028)}b`, false],
    ["a paragraph separator", `a${ch(0x2029)}b`, false],
    ["a byte order mark", `${ch(0xfeff)}a`, false],
    ["a control character", `a${ch(0x09)}b`, false],
    ["DEL", `a${ch(0x7f)}b`, false],
    ["a C1 control character", `a${ch(0x85)}b`, false],
    ["a backslash", `a${ch(0x5c)}b`, false],
    ["1025 bytes", "x".repeat(1025), false],
    ["1025 bytes of UTF-8", `${ch(0xe9).repeat(512)}x`, false],
    ["characters outside ASCII", `runs/r1/de/output/${ch(0x6570)}${ch(0x636e)}.tsv`, true],
    ["a name that starts with a dot", "runs/r1/de/.hidden", true],
    ["a name that starts with two dots", "..data/x", true],
    ["a name of three dots", "a/...", true],
    ["exactly 1024 bytes", "x".repeat(1024), true],
    ["exactly 1024 bytes of UTF-8", ch(0xe9).repeat(512), true],
    ["a character outside the basic plane", `emoji/${ch(0x1f9ec)}.csv`, true],
];

type StoredRow = { owner: string; project: string | null; type: string; entry: string; description: string };

async function stored(): Promise<StoredRow[]> {
    const { rows } = await pool.query<StoredRow>(
        `SELECT coalesce(analysis_id, source_id) AS owner, project_id AS project, type, entry, description
         FROM cortex_file_index ORDER BY owner, type, entry`,
    );
    return rows;
}

describe("the checks of the table", () => {
    it.each(ENTRY_CASES)("agrees with isStagedPath on the entry of %s", async (_label, entry, accepted) => {
        const inserted = await pool
            .query({
                text: "INSERT INTO cortex_file_index (analysis_id, project_id, type, entry, embedding) VALUES ('a', 'p', 'output', $1, '[1,0,0]')",
                values: [entry],
            })
            .then(
                () => "inserted",
                (error: unknown) => error,
            );

        expect(isStagedPath(entry)).toBe(accepted);
        if (accepted) expect(inserted).toBe("inserted");
        else expect(inserted).toMatchObject({ constraint: "cortex_file_index_entry_check" });
    });

    it.each([
        ["NUL", `a${NUL}b`, "22P05"],
        ["a lone surrogate", `a${LONE_SURROGATE}b`, "22P02"],
    ])("refuses %s in isStagedPath, because the rows of a page that holds one fail as JSON", async (_label, entry, code) => {
        const parsed = pool.query({ text: "SELECT entry FROM json_to_recordset($1::json) AS r(entry text)", values: [JSON.stringify([{ entry }])] });

        expect(isStagedPath(entry)).toBe(false);
        await expect(parsed).rejects.toMatchObject({ code });
    });

    it.each([
        [{ stepId: "../de" }, "cortex_file_index_step_id_check"],
        [{ runId: "r 1" }, "cortex_file_index_run_id_check"],
        [{ sizeBytes: -1 }, "cortex_file_index_size_check"],
    ])("refuses the row %p of an analysis", async (more, constraint) => {
        const written = await upsertFileIndexRows(pool, A, [output("runs/r1/de/output/x.csv", [1, 0, 0], more)]);
        expect(written._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint });
    });

    it.each([
        [{ kind: "analysis", analysisId: "project", projectId: "p" }, "cortex_file_index_analysis_id_check"],
        [{ kind: "analysis", analysisId: "a", projectId: ".." }, "cortex_file_index_project_id_check"],
        [{ kind: "source", sourceId: "project" }, "cortex_file_index_source_id_check"],
        [{ kind: "source", sourceId: "s/1" }, "cortex_file_index_source_id_check"],
    ] satisfies [FileIndexOwner, string][])("refuses the owner %p", async (owner, constraint) => {
        const written = await upsertFileIndexRows(pool, owner, [{ type: "input-group", entry: "group/g", embedding: [1, 0, 0] }]);
        expect(written._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint });
    });

    it("refuses an owner kind on a row of a source", async () => {
        const written = await upsertFileIndexRows(pool, S1, [output("x.csv")]);
        expect(written._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_file_index_source_owner_kind_check" });
    });

    it.each([
        ["'a', 'p', 's1', 'output', 'x'", "cortex_file_index_owner_check"],
        ["NULL, NULL, NULL, 'output', 'x'", "cortex_file_index_owner_check"],
        ["'a', NULL, NULL, 'output', 'x'", "cortex_file_index_project_check"],
        ["NULL, 'p', 's1', 'output', 'x'", "cortex_file_index_project_check"],
        ["'a', 'p', NULL, 'profile', 'x'", "cortex_file_index_type_check"],
    ])("refuses the owner and the type (%s)", async (values, constraint) => {
        const inserted = pool.query(`INSERT INTO cortex_file_index (analysis_id, project_id, source_id, type, entry, embedding) VALUES (${values}, '[1,0,0]')`);
        await expect(inserted).rejects.toMatchObject({ constraint });
    });

    it.each([
        ["tier", "'top'", "cortex_file_index_tier_check"],
        ["owner_kind", "'person'", "cortex_file_index_owner_kind_check"],
        ["details", `'[1]'`, "cortex_file_index_details_check"],
    ])("refuses the %s %s", async (column, value, constraint) => {
        const inserted = pool.query(
            `INSERT INTO cortex_file_index (analysis_id, project_id, type, entry, embedding, ${column}) VALUES ('a', 'p', 'output', 'x', '[1,0,0]', ${value})`,
        );
        await expect(inserted).rejects.toMatchObject({ constraint });
    });

    it("takes a path with characters outside ASCII and a name that starts with a dot", async () => {
        await write(A, [output("runs/r1/de/output/数据.tsv"), output("runs/r1/de/.hidden"), output("x".repeat(1024))]);
        expect(await stored()).toHaveLength(3);
    });

    it("keeps the table and its rows when the migrations run again", async () => {
        await write(A, [output("runs/r1/de/output/de.csv")]);
        await forgetMigrations(pool);
        await initCortexState(pool);

        expect(await stored()).toHaveLength(1);
        const { rows } = await pool.query<{ indexname: string }>(
            "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'cortex_file_index' ORDER BY indexname",
        );
        expect(rows.map((row) => row.indexname)).toEqual([
            "cortex_file_index_analysis_key",
            "cortex_file_index_pkey",
            "cortex_file_index_source_key",
            "idx_cortex_file_index_project",
        ]);
        const storage = await pool.query<{ attstorage: string; reloptions: string[] }>(
            `SELECT a.attstorage, c.reloptions FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
             WHERE a.attrelid = 'cortex_file_index'::regclass AND a.attname = 'embedding'`,
        );
        expect(storage.rows).toEqual([{ attstorage: "m", reloptions: ["toast_tuple_target=8160"] }]);
    });
});

describe("the writes", () => {
    it("writes a row on its natural key, and a second write changes it", async () => {
        await write(A, [output("runs/r1/de/output/de.csv", [1, 0, 0], { description: "first" })]);
        await write({ ...A, projectId: "q" }, [output("runs/r1/de/output/de.csv", [0, 1, 0], { description: "second" })]);

        expect(await stored()).toEqual([{ owner: "a", project: "q", type: "output", entry: "runs/r1/de/output/de.csv", description: "second" }]);
    });

    it("keeps the last row of a key that one call names twice", async () => {
        await write(A, [output("x.csv", [1, 0, 0], { description: "first" }), output("x.csv", [1, 0, 0], { description: "last" })]);

        expect((await stored()).map((row) => row.description)).toEqual(["last"]);
    });

    it("writes the rows in pages, one statement for each page", async () => {
        const rows = Array.from({ length: FILE_INDEX_PAGE_ROWS * 2 + 1 }, (_, n) => output(`runs/r1/de/output/f${n}.csv`));
        const counted = countingQuerier(pool);

        const written = (await upsertFileIndexRows(counted.querier, A, rows))._unsafeUnwrap();

        expect(written).toEqual({ written: rows.length, refused: 0 });
        expect(counted.calls()).toBe(3);
        expect(await stored()).toHaveLength(rows.length);
    });

    it("skips each row whose entry is not a staged path, writes the other rows of the page, and counts the skipped rows", async () => {
        const rows = [
            output("runs/r1/de/output/a.csv"),
            output("../escape"),
            output(`runs/r1/de/output/a${ch(0x202e)}b.csv`),
            output(`runs/r1/de/output/a${NUL}b.csv`),
            output(`runs/r1/de/output/a${LONE_SURROGATE}b.csv`),
            output("runs/r1/de/output/b.csv"),
        ];
        const counted = countingQuerier(pool);

        const written = (await upsertFileIndexRows(counted.querier, A, rows))._unsafeUnwrap();

        expect(written).toEqual({ written: 2, refused: 4 });
        expect(counted.calls()).toBe(1);
        expect((await stored()).map((row) => row.entry)).toEqual(["runs/r1/de/output/a.csv", "runs/r1/de/output/b.csv"]);
    });

    it("keeps each row that its key has with keepExistingRows, also a row that is no run row, and writes each absent key", async () => {
        await write(A, [output("x.csv", [1, 0, 0], { description: "newer" }), output("t.csv", [1, 0, 0], { description: "newer", ownerKind: "thread" })]);
        await write(S1, [{ ...group("group/g"), description: "newer" }]);
        const older = (entry: string): FileIndexRow => output(entry, [0, 1, 0], { description: "older", ownerKind: undefined, runId: undefined });

        const ofA = (await upsertFileIndexRows(pool, A, [older("x.csv"), older("t.csv"), older("y.csv")], { keepExistingRows: true }))._unsafeUnwrap();
        const ofS1 = (
            await upsertFileIndexRows(
                pool,
                S1,
                [
                    { ...group("group/g"), description: "older" },
                    { ...group("group/h"), description: "older" },
                ],
                {
                    keepExistingRows: true,
                },
            )
        )._unsafeUnwrap();

        expect(ofA).toEqual({ written: 1, refused: 0 });
        expect(ofS1).toEqual({ written: 1, refused: 0 });
        expect((await stored()).map((row) => [row.owner, row.entry, row.description])).toEqual([
            ["a", "t.csv", "newer"],
            ["a", "x.csv", "newer"],
            ["a", "y.csv", "older"],
            ["s1", "group/g", "newer"],
            ["s1", "group/h", "older"],
        ]);
    });

    it("keeps a row of a run with keepRunRows, and changes a row that is no run row", async () => {
        await write(A, [output("x.csv", [1, 0, 0], { description: "of the run" }), output("t.csv", [1, 0, 0], { description: "first", ownerKind: "thread" })]);
        const session = (entry: string): FileIndexRow => output(entry, [0, 1, 0], { description: "of the session", ownerKind: "analysis", runId: undefined });

        (await upsertFileIndexRows(pool, A, [session("x.csv"), session("t.csv")], { keepRunRows: true }))._unsafeUnwrap();

        expect((await stored()).map((row) => [row.entry, row.description])).toEqual([
            ["t.csv", "of the session"],
            ["x.csv", "of the run"],
        ]);
    });

    it("keeps the rows of two analyses and two sources with one type and one entry apart", async () => {
        for (const owner of [A, B, S1, S2])
            await write(owner, [{ type: "input-group", entry: "group/g", description: `of ${owner.kind}`, embedding: [1, 0, 0] }]);
        await write(S1, [{ type: "input-group", entry: "group/g", description: "again", embedding: [1, 0, 0] }]);
        await write(A, [{ type: "input-group", entry: "group/g", description: "again", embedding: [1, 0, 0] }]);

        expect((await stored()).map((row) => [row.owner, row.project, row.description])).toEqual([
            ["a", "p", "again"],
            ["b", "p", "of analysis"],
            ["s1", null, "again"],
            ["s2", null, "of source"],
        ]);
    });

    it("writes the columns, the details, and the facts of a row", async () => {
        await write(A, [
            output("runs/r1/de/output/de.csv", [1, 0, 0], {
                stepTitle: "Differential expression",
                tier: "headline",
                dataType: "table",
                format: "csv",
                sizeBytes: 2048,
                columns: ["gene", "padj"],
            }),
        ]);
        const { rows } = await pool.query<{ step_title: string; tier: string; size_bytes: string; columns: string[]; dims: number }>(
            "SELECT step_title, tier, size_bytes, columns, vector_dims(embedding) AS dims FROM cortex_file_index",
        );
        expect(rows).toEqual([{ step_title: "Differential expression", tier: "headline", size_bytes: "2048", columns: ["gene", "padj"], dims: 3 }]);
    });
});

describe("the replace of the profile rows of an owner", () => {
    it("replaces the profile rows of its owner only", async () => {
        await write(S1, [group("group/old"), group("group/kept")]);
        await write(S2, [group("group/old")]);
        await write(A, [group("group/old"), output("runs/r1/de/output/de.csv")]);

        const replaced = (await replaceFileIndexProfile(pool, S1, [[group("group/kept"), group("group/new")]]))._unsafeUnwrap();
        (await replaceFileIndexProfile(pool, A, [[{ type: "input-dimension", entry: "dimension/time", embedding: [1, 0, 0] }]]))._unsafeUnwrap();

        expect(replaced).toEqual({ deleted: 2, written: 2, refused: 0 });
        expect((await stored()).map((row) => [row.owner, row.type, row.entry])).toEqual([
            ["a", "input-dimension", "dimension/time"],
            ["a", "output", "runs/r1/de/output/de.csv"],
            ["s1", "input-group", "group/kept"],
            ["s1", "input-group", "group/new"],
            ["s2", "input-group", "group/old"],
        ]);
    });

    it("takes the pages lazily", async () => {
        async function* pages(): AsyncGenerator<FileIndexProfileRow[]> {
            yield [group("group/one")];
            const embedding = await Promise.resolve([0, 0, 1]);
            yield [group("group/two"), group("group/one", embedding)];
        }

        (await replaceFileIndexProfile(pool, S1, pages()))._unsafeUnwrap();

        expect((await stored()).map((row) => row.entry)).toEqual(["group/one", "group/two"]);
        const { rows } = await pool.query<{ embedding: string }>("SELECT embedding::text FROM cortex_file_index WHERE entry = 'group/one'");
        expect(rows[0]?.embedding).toBe("[0,0,1]");
    });

    it("rolls back when a page fails, thus the old rows stay", async () => {
        await write(S1, [group("group/old")]);

        const replaced = await replaceFileIndexProfile(pool, S1, [[group("group/new")], [{ ...group("group/bad"), runId: "r 1" }]]);

        expect(replaced._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_file_index_run_id_check" });
        expect((await stored()).map((row) => row.entry)).toEqual(["group/old"]);
    });

    it("skips each row whose entry is not a staged path, and keeps the other rows of the profile", async () => {
        await write(S1, [group("group/old")]);
        const inputRow = (entry: string): FileIndexProfileRow => ({ type: "input", entry, embedding: [0, 1, 0] });

        const replaced = (
            await replaceFileIndexProfile(pool, S1, [
                [group("group/new"), inputRow(`data/inputs/a${ch(0x202e)}b.csv`)],
                [inputRow("data/inputs/ok.csv"), inputRow(`data/inputs/a${NUL}b.csv`)],
            ])
        )._unsafeUnwrap();

        expect(replaced).toEqual({ deleted: 1, written: 2, refused: 2 });
        expect((await stored()).map((row) => [row.type, row.entry])).toEqual([
            ["input", "data/inputs/ok.csv"],
            ["input-group", "group/new"],
        ]);
    });

    it("rolls back when the pages throw, and gives the throw to the caller", async () => {
        await write(S1, [group("group/old")]);
        async function* pages(): AsyncGenerator<FileIndexProfileRow[]> {
            yield [group("group/new")];
            await Promise.reject(new Error("the embedding failed"));
        }

        const settled = replaceFileIndexProfile(pool, S1, pages()).match(
            () => "ok",
            () => "err",
        );

        await expect(settled).rejects.toThrow("the embedding failed");

        expect((await stored()).map((row) => row.entry)).toEqual(["group/old"]);
    });
});

describe("the delete and the move of the rows of an owner", () => {
    it("deletes the rows of an analysis and of a source, and no other row", async () => {
        await write(A, [output("x.csv"), group("group/g")]);
        await write(B, [output("x.csv")]);
        await write(S1, [group("group/g")]);
        await write(S2, [group("group/g")]);

        expect((await deleteFileIndexOfAnalysis(pool, "a"))._unsafeUnwrap()).toBe(2);
        expect((await deleteFileIndexOfSource(pool, "s1"))._unsafeUnwrap()).toBe(1);
        expect((await deleteFileIndexOfAnalysis(pool, "a"))._unsafeUnwrap()).toBe(0);
        expect((await stored()).map((row) => row.owner)).toEqual(["b", "s2"]);
    });

    it("moves the rows of an analysis that name another project, and moves nothing the second time", async () => {
        await write(A, [output("x.csv"), output("y.csv")]);
        await write(B, [output("x.csv")]);

        expect((await moveFileIndexOfAnalysis(pool, "a", "q"))._unsafeUnwrap()).toBe(2);
        expect((await moveFileIndexOfAnalysis(pool, "a", "q"))._unsafeUnwrap()).toBe(0);
        expect((await stored()).map((row) => [row.owner, row.project])).toEqual([
            ["a", "q"],
            ["a", "q"],
            ["b", "p"],
        ]);
    });
});

describe("the delete of the rows of the session files", () => {
    function sessionFile(entry: string, more: Partial<FileIndexRow> = {}): FileIndexRow {
        return { type: "output", entry, ownerKind: "thread", embedding: [1, 0, 0], ...more };
    }

    it("deletes the rows of the session files at the entries, and keeps a row of a run, of another type, and of another analysis", async () => {
        await write(A, [
            sessionFile("notes/a.md"),
            sessionFile("notes/b.md", { ownerKind: "analysis" }),
            sessionFile("notes/early.md", { ownerKind: undefined }),
            sessionFile("notes/kept.md"),
            output("runs/r1/de/output/x.csv"),
            { type: "input", entry: "notes/a.md", embedding: [1, 0, 0] },
        ]);
        await write(B, [sessionFile("notes/a.md")]);

        (await deleteSessionArtifacts(pool, "a", ["notes/a.md", "notes/b.md", "notes/early.md", "runs/r1/de/output/x.csv", "notes/absent.md"]))._unsafeUnwrap();

        expect((await stored()).map((row) => [row.owner, row.type, row.entry])).toEqual([
            ["a", "input", "notes/a.md"],
            ["a", "output", "notes/kept.md"],
            ["a", "output", "runs/r1/de/output/x.csv"],
            ["b", "output", "notes/a.md"],
        ]);
    });

    it("deletes the rows of the session files under each folder, and keeps each row outside the folders", async () => {
        const outside = [
            "conversation-sessions/t-1",
            "conversation-sessions/t-1.csv",
            "conversation-sessions/t-10",
            "conversation-sessions/t-10/derived/a.csv",
            "report-sessions/tx1/page.json",
        ];
        await write(A, [
            sessionFile("conversation-sessions/t-1/derived/a.csv"),
            sessionFile("conversation-sessions/t-1/scripts/b.js", { ownerKind: "analysis" }),
            sessionFile("report-sessions/t_1/page.json"),
            ...outside.map((entry) => sessionFile(entry)),
            output("conversation-sessions/t-1/run.csv"),
        ]);
        await write(B, [sessionFile("conversation-sessions/t-1/derived/a.csv")]);

        (await deleteSessionArtifactsUnder(pool, "a", ["conversation-sessions/t-1", "report-sessions/t_1"]))._unsafeUnwrap();

        expect((await stored()).map((row) => [row.owner, row.entry])).toEqual([
            ...[...outside, "conversation-sessions/t-1/run.csv"].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))).map((entry) => ["a", entry]),
            ["b", "conversation-sessions/t-1/derived/a.csv"],
        ]);
    });

    it("keeps the ledger rows and the index rows when the delete of the index rows fails, with a pool as the querier", async () => {
        const files = ["notes/b.md", "report-sessions/t-1/derived/a.csv"];
        for (const path of files) {
            (
                await upsertSessionArtifact(pool, { analysisId: "a", path, hash: "sha256:x", size: 1, owner: { kind: "thread", threadId: "t-1" } })
            )._unsafeUnwrap();
        }
        await write(
            A,
            files.map((entry) => sessionFile(entry)),
        );
        await pool.query(
            "CREATE FUNCTION refuse_the_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'the index refuses the delete'; END $$",
        );
        await pool.query("CREATE TRIGGER refuse_the_delete BEFORE DELETE ON cortex_file_index FOR EACH ROW EXECUTE FUNCTION refuse_the_delete()");

        const under = await deleteSessionArtifactsUnder(pool, "a", ["report-sessions/t-1"]);
        const at = await deleteSessionArtifacts(pool, "a", ["notes/b.md"]);

        const ledger = await pool.query<{ path: string }>("SELECT path FROM cortex_artifacts WHERE analysis_id = 'a' ORDER BY path");
        expect(ledger.rows.map((row) => row.path)).toEqual(files);
        expect((await stored()).map((row) => row.entry)).toEqual(files);
        expect(under._unsafeUnwrapErr()).toMatchObject({ type: "mutation_failed", op: "artifacts.deleteSessionArtifactsUnder" });
        expect(under._unsafeUnwrapErr().cause).toMatchObject({ message: "the index refuses the delete" });
        expect(at._unsafeUnwrapErr()).toMatchObject({ type: "mutation_failed", op: "artifacts.deleteSessionArtifacts" });
        expect(at._unsafeUnwrapErr().cause).toMatchObject({ message: "the index refuses the delete" });
    });

    it("sends one statement for the ledger and the index of a list longer than a page, and none for an empty list", async () => {
        const counted = countingQuerier(pool);
        const many = Array.from({ length: FILE_INDEX_PAGE_ROWS * 2 + 1 }, (_, n) => `notes/f${n}`);

        (await deleteSessionArtifacts(counted.querier, "a", many))._unsafeUnwrap();
        (await deleteSessionArtifactsUnder(counted.querier, "a", many))._unsafeUnwrap();
        (await deleteSessionArtifacts(counted.querier, "a", []))._unsafeUnwrap();
        (await deleteSessionArtifactsUnder(counted.querier, "a", []))._unsafeUnwrap();

        expect(counted.calls()).toBe(2);
    });

    it("plans the delete under 500 folders as one range scan of the key for each folder", async () => {
        // The rows of the other analyses are necessary: in a table of one analysis, a join plan gets the range scans too.
        await pool.query(`INSERT INTO cortex_file_index (project_id, analysis_id, type, entry, owner_kind, embedding)
                          SELECT 'p', 'a', 'output', 'conversation-sessions/t-' || t || '/derived/f' || f || '.csv', 'thread', '[1,0,0]'
                          FROM generate_series(1, 100) t, generate_series(1, 100) f`);
        await pool.query(`INSERT INTO cortex_file_index (project_id, analysis_id, type, entry, owner_kind, run_id, embedding)
                          SELECT 'p', 'a', 'output', 'runs/r1/s' || s || '/output/f' || f || '.csv', 'run', 'r1', '[1,0,0]'
                          FROM generate_series(1, 30) s, generate_series(1, 1000) f`);
        await pool.query(`INSERT INTO cortex_file_index (project_id, analysis_id, type, entry, owner_kind, run_id, embedding)
                          SELECT 'p', 'o' || o, 'output', 'runs/r1/s1/output/f' || f || '.csv', 'run', 'r1', '[1,0,0]'
                          FROM generate_series(1, 50) o, generate_series(1, 1000) f`);
        await pool.query("ANALYZE cortex_file_index");
        const plans: string[] = [];
        const explaining: Querier = {
            query: async (config) => {
                const statement = typeof config === "string" ? { text: config, values: [] } : config;
                const { rows } = await pool.query<{ "QUERY PLAN": string }>({ text: `EXPLAIN ${statement.text}`, values: statement.values });
                plans.push(rows.map((row) => row["QUERY PLAN"]).join("\n"));
                return { rows: [], rowCount: 0 };
            },
        };

        const folders = Array.from({ length: 500 }, (_, n) => `conversation-sessions/t-${n + 1}`);
        (await deleteSessionArtifactsUnder(explaining, "a", folders))._unsafeUnwrap();

        expect(plans).toHaveLength(1);
        const plan = plans[0] ?? "";
        expect(plan.split("\n").filter((line) => line.includes("Index Cond") && line.includes("(entry > (d.folder || '/'::text))"))).toHaveLength(1);
        expect(plan).not.toContain("Join Filter");
    });
});

describe("the search over the reach of a view", () => {
    function reachOfA(readable: Extract<FileIndexReach, { kind: "analysis" }>["readable"], sourceIds: readonly string[] = ["s1"]): FileIndexReach {
        return { kind: "analysis", projectId: "p", analysisId: "a", readable, sourceIds };
    }

    function query(reach: FileIndexReach, more: Partial<FileIndexQuery> = {}): FileIndexQuery {
        return { reach, vector: [1, 0, 0], text: "", limit: 50, ...more };
    }

    async function owners(q: FileIndexQuery): Promise<string[]> {
        const hits = (await searchFileIndex(pool, q))._unsafeUnwrap();
        return [...new Set(hits.map((hit) => (hit.owner.kind === "analysis" ? hit.owner.analysisId : hit.owner.sourceId)))].sort();
    }

    beforeEach(async () => {
        for (const owner of [A, B, C, D]) await write(owner, [output("runs/r1/de/output/de.csv")]);
        for (const owner of [S1, S2]) await write(owner, [group("group/g")]);
    });

    it("reads the own rows, each analysis of the project, and the sources of the view with the set all", async () => {
        expect(await owners(query(reachOfA({ kind: "all" })))).toEqual(["a", "b", "c", "s1"]);
    });

    it("leaves out the analyses that the set allExcept names", async () => {
        expect(await owners(query(reachOfA({ kind: "allExcept", analysisIds: ["c"] })))).toEqual(["a", "b", "s1"]);
    });

    it("keeps the own rows when the set allExcept names the own analysis", async () => {
        expect(await owners(query(reachOfA({ kind: "allExcept", analysisIds: ["a", "b"] })))).toEqual(["a", "c", "s1"]);
    });

    it("reads only the analyses that the set only names", async () => {
        expect(await owners(query(reachOfA({ kind: "only", analysisIds: ["b", "d"] })))).toEqual(["a", "b", "s1"]);
    });

    it("reads only the own rows with an empty set only and no project part", async () => {
        expect(await owners(query(reachOfA({ kind: "only", analysisIds: [] }, [])))).toEqual(["a"]);
    });

    it("reads the rows of its source only for a source scope", async () => {
        expect(await owners(query({ kind: "source", sourceId: "s2" }))).toEqual(["s2"]);
    });

    it("gives no row of a moved analysis in its old project, and gives them in its new project", async () => {
        (await moveFileIndexOfAnalysis(pool, "b", "q"))._unsafeUnwrap();

        expect(await owners(query(reachOfA({ kind: "all" })))).toEqual(["a", "c", "s1"]);
        expect(await owners(query({ kind: "analysis", projectId: "q", analysisId: "d", readable: { kind: "all" }, sourceIds: [] }))).toEqual(["b", "d"]);
    });

    it("gives an exact match on a column name first, then a match on the path, then the cosine rank", async () => {
        await write(A, [
            output("runs/r1/de/output/near.csv", [1, 0, 0]),
            output("runs/r1/de/output/table.csv", [0, 0, 1], { columns: ["gene", "PADJ"] }),
            output("runs/r1/padj/output/plot.png", [0, 1, 0], { stepId: "padj" }),
        ]);

        const hits = (await searchFileIndex(pool, query(reachOfA({ kind: "only", analysisIds: [] }, []), { text: "padj", limit: 3 })))._unsafeUnwrap();

        expect(hits.map((hit) => [hit.entry, hit.match])).toEqual([
            ["runs/r1/de/output/table.csv", "column"],
            ["runs/r1/padj/output/plot.png", "path"],
            ["runs/r1/de/output/de.csv", "semantic"],
        ]);
        expect(hits[2]?.score).toBeCloseTo(1, 6);
    });

    it("matches a part of the path with no regard to case, and gives no row twice", async () => {
        await write(A, [output("runs/r1/de/output/Volcano.PNG", [0, 1, 0])]);

        const hits = (await searchFileIndex(pool, query(reachOfA({ kind: "only", analysisIds: [] }, []), { text: "volcano.png" })))._unsafeUnwrap();

        expect(hits.map((hit) => [hit.entry, hit.match])).toEqual([
            ["runs/r1/de/output/Volcano.PNG", "path"],
            ["runs/r1/de/output/de.csv", "semantic"],
        ]);
    });

    it("leaves out a raw row unless the call asks for raw rows", async () => {
        await write(A, [output("runs/r1/de/logs/run.log", [1, 0, 0], { tier: "raw" }), output("runs/r1/de/scripts/de.R", [1, 0, 0], { tier: "supporting" })]);
        const reach = reachOfA({ kind: "only", analysisIds: [] }, []);

        const entries = async (includeRaw: boolean): Promise<string[]> =>
            (await searchFileIndex(pool, query(reach, { text: "run log", includeRaw })))._unsafeUnwrap().map((hit) => hit.entry);

        expect(await entries(false)).not.toContain("runs/r1/de/logs/run.log");
        expect(await entries(false)).toContain("runs/r1/de/scripts/de.R");
        expect(await entries(true)).toContain("runs/r1/de/logs/run.log");
    });

    it("filters by type", async () => {
        expect(await owners(query(reachOfA({ kind: "all" }), { types: ["input-group"] }))).toEqual(["s1"]);
    });

    it("leaves out a row of another embedding width", async () => {
        await write(A, [output("runs/r1/de/output/wide.csv", [1, 0, 0, 0], { columns: ["padj"] })]);

        const hits = (await searchFileIndex(pool, query(reachOfA({ kind: "only", analysisIds: [] }, []), { text: "padj" })))._unsafeUnwrap();

        expect(hits.map((hit) => hit.entry)).toEqual(["runs/r1/de/output/de.csv"]);
    });

    it("gives the facts of a row, the description cut, and no embedding and no column names", async () => {
        await write(B, [
            output("runs/r1/de/output/de.csv", [1, 0, 0], {
                description: "d".repeat(FILE_INDEX_HIT_DESCRIPTION_CHARS + 50),
                stepTitle: "Differential expression",
                bundle: "core",
                bundleTitle: "Core results",
                tier: "headline",
                dataType: "table",
                format: "csv",
                sizeBytes: 2048,
                columns: ["gene"],
            }),
        ]);

        const hits = (await searchFileIndex(pool, query(reachOfA({ kind: "only", analysisIds: ["b"] }, []))))._unsafeUnwrap();
        const ofB = hits.find((hit) => hit.owner.kind === "analysis" && hit.owner.analysisId === "b");
        if (ofB === undefined) throw new Error("no hit of b");
        const { score, ...facts } = ofB;

        expect(score).toBeCloseTo(1, 6);
        expect(facts).toEqual({
            owner: { kind: "analysis", analysisId: "b" },
            type: "output",
            entry: "runs/r1/de/output/de.csv",
            match: "semantic",
            ownerKind: "run",
            runId: "r1",
            stepId: "de",
            stepTitle: "Differential expression",
            bundle: "core",
            bundleTitle: "Core results",
            tier: "headline",
            description: "d".repeat(FILE_INDEX_HIT_DESCRIPTION_CHARS),
            dataType: "table",
            format: "csv",
            sizeBytes: 2048,
            details: null,
        });
    });

    it("gives the details of a pattern row and its source", async () => {
        const hits = (await searchFileIndex(pool, query({ kind: "source", sourceId: "s1" })))._unsafeUnwrap();

        expect(hits.map((hit) => [hit.owner, hit.entry, hit.details])).toEqual([[{ kind: "source", sourceId: "s1" }, "group/g", { count: 2 }]]);
    });

    it("sends one statement, and ranks up to the limit", async () => {
        const counted = countingQuerier(pool);

        const hits = (await searchFileIndex(counted.querier, query(reachOfA({ kind: "all" }), { text: "de", limit: 2 })))._unsafeUnwrap();

        expect(hits).toHaveLength(2);
        expect(counted.calls()).toBe(1);
    });
});

describe("the old per-analysis tables", () => {
    const ANALYSIS = "0a1b-2c3d";

    beforeEach(async () => {
        const store = createVectorStore(pool);
        (await store.createIndex({ indexName: searchIndexName(ANALYSIS), dimension: 3 }))._unsafeUnwrap();
        (
            await store.upsert({
                indexName: searchIndexName(ANALYSIS),
                ids: [1, 2, 3, 4, 5].map((n) => `/${ANALYSIS}/runs/r1/s${n}/output/f.csv`),
                vectors: [1, 2, 3, 4, 5].map(() => [1, 0, 0]),
                metadata: [1, 2, 3, 4, 5].map((n) => ({ type: "output", text: `file ${n}`, path: `runs/r1/s${n}/output/f.csv` })),
            })
        )._unsafeUnwrap();
    });

    it("reads the rows in pages with their stored text, then drops the table once", async () => {
        expect((await oldSearchTableExists(pool, ANALYSIS))._unsafeUnwrap()).toBe(true);

        const texts: unknown[] = [];
        let after: number | null = 0;
        let pages = 0;
        while (after !== null) {
            const page: OldSearchPage = (await readOldSearchRows(pool, ANALYSIS, after, 2))._unsafeUnwrap();
            texts.push(...page.rows.map((row) => row.metadata.text));
            after = page.next;
            pages += 1;
        }

        expect(texts).toEqual(["file 1", "file 2", "file 3", "file 4", "file 5"]);
        expect(pages).toBe(3);
        expect((await dropOldSearchTable(pool, ANALYSIS))._unsafeUnwrap()).toBe(true);
        expect((await oldSearchTableExists(pool, ANALYSIS))._unsafeUnwrap()).toBe(false);
        expect((await dropOldSearchTable(pool, ANALYSIS))._unsafeUnwrap()).toBe(false);
        expect((await readOldSearchRows(pool, ANALYSIS))._unsafeUnwrap()).toEqual({ rows: [], next: null });
    });

    it("finds no old table of an analysis id that no old table can have, and sends no statement", async () => {
        const counted = countingQuerier(pool);

        expect((await oldSearchTableExists(counted.querier, "Upper.Case"))._unsafeUnwrap()).toBe(false);
        expect((await readOldSearchRows(counted.querier, "Upper.Case"))._unsafeUnwrap()).toEqual({ rows: [], next: null });
        expect((await dropOldSearchTable(counted.querier, "Upper.Case"))._unsafeUnwrap()).toBe(false);
        expect(counted.calls()).toBe(0);
    });
});
