/** The words of agents on a key, on an output, and on the groups of a drive. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import { planRecording, workOf } from "../../__tests__/setup/plan-work.js";
import type { Querier } from "../db.js";
import { completeEmpty } from "../__fixtures__/index-root-profiles.js";
import { seedStepItem } from "../__fixtures__/items.js";
import {
    hasUnembeddedNote,
    noteKeyOf,
    queryEmbeddedDigests,
    queryFileNotes,
    readProfileWords,
    deleteOlderProfileNotes,
    replaceProfileNotes,
    setListedGroups,
    setOutputGroups,
    upsertStepNotes,
    type FileNotesAccess,
    type NoteWrite,
    type ProfileNote,
    type StepNote,
} from "../file-notes.js";
import { upsertListedFiles, type ListedFile } from "../listed-files.js";
import { recordStoredFiles } from "../outputs.js";
import { begin, blockedBehind } from "./__fixtures__/locks.js";

let pool: Pool;
let drop: () => Promise<void>;

const ANALYSIS = { analysisId: "a1", projectId: "p1" } as const;
const PATH = "runs/r1/s1/output/a.csv";

beforeEach(async () => {
    const rig = await setupDbosForTests("file_notes");
    pool = rig.pool;
    drop = () => rig.drop();
    await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('src1', 'pending'), ('src2', 'pending')");
});

afterEach(async () => {
    await drop();
});

function listed(path: string, fileKey: string): ListedFile {
    return { kind: "file", path, sizeBytes: 1, format: null, columns: null, version: "v", modifiedAt: "2026-12-01T00:00:00.000Z", fileKey };
}

async function list(indexRootId: string, ...files: ListedFile[]): Promise<void> {
    (await upsertListedFiles(pool, indexRootId, files))._unsafeUnwrap();
}

function stepNote(path: string, description: string): NoteWrite<StepNote> {
    return { note: { target: "item", path, note: { description, kind: "other" } }, embedding: null, textDigest: null };
}

function fileNote(fileKey: string, description: string, textDigest: string | null = null): NoteWrite<ProfileNote> {
    return { note: { target: "item", fileKey, note: { description, kind: "other" } }, embedding: textDigest === null ? null : [1, 0, 0], textDigest };
}

function groupNote(key: string): NoteWrite<ProfileNote> {
    return {
        note: { target: "group", key, name: key, pattern: "*", files: 2, note: { description: key, kind: "other" }, header: null },
        embedding: [0, 1, 0],
        textDigest: `d-${key}`,
    };
}

async function replace(indexRootId: string, writes: readonly NoteWrite<ProfileNote>[], keepsOlder = false): Promise<string> {
    return (await replaceProfileNotes(pool, indexRootId, [writes], { keepsOlder }))._unsafeUnwrap().generation;
}

async function words(): Promise<unknown[]> {
    return (await pool.query<Record<string, unknown>>("SELECT file_key, path, analysis_id, index_root_id, words FROM cortex_file_notes ORDER BY words")).rows;
}

const wordsOnly = async (): Promise<string[]> =>
    (await pool.query<{ words: string }>("SELECT words FROM cortex_file_notes ORDER BY words")).rows.map((row) => row.words);

describe("upsertStepNotes", () => {
    it("writes on the output with no key and on the key of an output with one, and counts a path with no output", async () => {
        await seedStepItem(pool, "a1", PATH);
        await seedStepItem(pool, "a1", "runs/r1/s1/output/b.csv");
        await pool.query("UPDATE cortex_outputs SET file_key = 'kb' WHERE path LIKE '%b.csv'");

        const written = await upsertStepNotes(pool, ANALYSIS, [
            stepNote(PATH, "a"),
            stepNote("runs/r1/s1/output/b.csv", "b"),
            stepNote("runs/r1/s1/output/none.csv", "none"),
        ]);

        expect(written._unsafeUnwrap()).toEqual({ written: 2, refused: 1 });
        expect(await words()).toEqual([
            { file_key: null, path: PATH, analysis_id: "a1", index_root_id: null, words: "a" },
            { file_key: "kb", path: null, analysis_id: "a1", index_root_id: null, words: "b" },
        ]);
    });

    it("is the last writer on a key that a profile wrote, and a profile is the last one after it", async () => {
        await seedStepItem(pool, "a1", PATH);
        await pool.query("UPDATE cortex_outputs SET file_key = 'k1'");
        await replace("src1", [fileNote("k1", "profile")]);

        (await upsertStepNotes(pool, ANALYSIS, [stepNote(PATH, "step")]))._unsafeUnwrap();
        expect(await words()).toEqual([{ file_key: "k1", path: null, analysis_id: "a1", index_root_id: null, words: "step" }]);

        await replace("src1", [fileNote("k1", "profile again")]);
        expect(await words()).toEqual([{ file_key: "k1", path: null, analysis_id: null, index_root_id: "src1", words: "profile again" }]);
    });
});

describe("replaceProfileNotes", () => {
    it("deletes the older words of a profile on the listed keys only, and never words of a step", async () => {
        await list("src1", listed("own", "k-own"), listed("other", "k-other"), listed("step", "k-step"), listed("new", "k-new"));
        await replace("src1", [fileNote("k-own", "own"), fileNote("k-unlisted", "not listed"), groupNote("g-old")]);
        await replace("src2", [fileNote("k-other", "of another drive")]);
        await seedStepItem(pool, "a1", PATH);
        await pool.query("UPDATE cortex_outputs SET file_key = 'k-step'");
        (await upsertStepNotes(pool, ANALYSIS, [stepNote(PATH, "of a step")]))._unsafeUnwrap();

        await replace("src1", [fileNote("k-new", "new")], true);
        expect(await wordsOnly()).toEqual(["new", "not listed", "of another drive", "of a step", "own"]);

        const done = await replaceProfileNotes(pool, "src1", [[fileNote("k-new", "new")]]);

        expect(done._unsafeUnwrap().deleted).toBe(3);
        expect(await wordsOnly()).toEqual(["new", "not listed", "of a step"]);
    });

    /** The output folders of the drive, and the older words of a profile on a file at each kind of place. */
    const OUTPUT_FOLDERS = ["out/a1", "out/a2"];
    const OLDER = ["moved", "deep", "dataset", "near", "both"].map((name) => fileNote(`k-${name}`, name));

    async function listAroundOutputFolders(): Promise<void> {
        await list(
            "src1",
            listed("out/a1/moved.csv", "k-moved"),
            listed("out/a1/deep/er/moved.csv", "k-deep"),
            { ...listed("out/a2", "k-dataset"), kind: "dataset", dataset: "zarr", members: 2 },
            listed("out/a10/near.csv", "k-near"),
            listed("out/a1/copy.csv", "k-both"),
            listed("data/copy.csv", "k-both"),
        );
        await replace("src1", OLDER);
    }

    it("keeps the older words of a file that the drive lists only in an output folder", async () => {
        await listAroundOutputFolders();

        const done = await replaceProfileNotes(pool, "src1", [], { outputFolders: OUTPUT_FOLDERS });

        expect(await wordsOnly()).toEqual(["dataset", "deep", "moved"]);
        expect(done._unsafeUnwrap().deleted).toBe(2);
    });

    it("keeps the same words at the completion of a drive with no file to describe", async () => {
        await listAroundOutputFolders();

        (await completeEmpty(pool, "src1", false, OUTPUT_FOLDERS))._unsafeUnwrap();

        expect(await wordsOnly()).toEqual(["dataset", "deep", "moved"]);
    });

    it("gives to a profile no words that a step wrote on a listed key", async () => {
        await list("src1", listed("a.csv", "k-step"));
        await seedStepItem(pool, "a1", PATH);
        await pool.query("UPDATE cortex_outputs SET file_key = 'k-step'");
        (await upsertStepNotes(pool, ANALYSIS, [stepNote(PATH, "of a step")]))._unsafeUnwrap();

        expect((await readProfileWords(pool, "src1"))._unsafeUnwrap()).toEqual([]);
    });

    it("gives the words and the digests of the listed keys, and keeps a vector of an equal digest", async () => {
        await list("src1", listed("a.csv", "k1"));
        await replace("src2", [fileNote("k1", "from src2", "d1"), fileNote("k2", "not listed in src1", "d2")]);
        const generation = await replace("src1", [groupNote("g")], true);

        expect((await readProfileWords(pool, "src1"))._unsafeUnwrap()).toEqual([
            { path: "a.csv", fileKey: "k1", isDataset: false, note: { description: "from src2", kind: "other" } },
        ]);
        expect([...(await queryEmbeddedDigests(pool, "src1"))._unsafeUnwrap()].sort()).toEqual([
            [noteKeyOf(groupNote("g").note), "d-g"],
            [noteKeyOf(fileNote("k1", "").note), "d1"],
        ]);
        expect((await hasUnembeddedNote(pool, "src1", generation))._unsafeUnwrap()).toBe(false);

        await replace("src1", [{ ...fileNote("k1", "again", "d1"), embedding: null }], true);
        expect((await pool.query("SELECT FROM cortex_file_notes WHERE file_key = 'k1' AND embedding IS NOT NULL")).rowCount).toBe(1);
    });

    it("deletes by the same rule at the completion of a drive with no file to describe", async () => {
        await list("src1", listed("a.csv", "k1"));
        await replace("src1", [fileNote("k1", "listed"), fileNote("k2", "not listed"), groupNote("g")]);

        (await completeEmpty(pool, "src1", true))._unsafeUnwrap();
        expect(await wordsOnly()).toEqual(["listed", "not listed"]);

        (await completeEmpty(pool, "src1"))._unsafeUnwrap();
        expect(await wordsOnly()).toEqual(["not listed"]);
        expect((await pool.query("SELECT FROM cortex_group_notes")).rowCount).toBe(0);
    });
});

describe("the groups", () => {
    it("leaves exactly the given files of the scope in their group, and writes nothing for an older replace", async () => {
        await list("src1", listed("a", "k1"), listed("b", "k2"));
        const older = await replace("src1", [], true);
        const newer = await replace("src1", [], true);

        expect((await setListedGroups(pool, "src1", [{ path: "a", key: "g" }], older))._unsafeUnwrap()).toBe(0);
        expect((await setListedGroups(pool, "src1", [{ path: "a", key: "g" }], newer))._unsafeUnwrap()).toBe(1);
        expect((await setListedGroups(pool, "src1", [{ path: "b", key: "g" }], newer))._unsafeUnwrap()).toBe(2);
        expect((await pool.query("SELECT path, group_key FROM cortex_listed_files ORDER BY path")).rows).toEqual([
            { path: "a", group_key: null },
            { path: "b", group_key: "g" },
        ]);

        await seedStepItem(pool, "a1", PATH);
        expect((await setOutputGroups(pool, "a1", { runId: "r1", stepId: "s1" }, [{ path: PATH, key: "g" }]))._unsafeUnwrap()).toBe(1);
        expect((await setOutputGroups(pool, "a1", { runId: "r1", stepId: "s1" }, []))._unsafeUnwrap()).toBe(1);
    });
});

describe("queryFileNotes", () => {
    const [OPEN, CLINIC, LOCAL] = ["runs/r1/s1/output/open.csv", "runs/r1/s1/output/clinic.csv", "runs/r1/s1/output/local.csv"];
    /** `src1` is open, and `src2` is protected. */
    const access: FileNotesAccess = {
        indexRoots: [
            { indexRootId: "src1", protected: false },
            { indexRootId: "src2", protected: true },
        ],
        output: { indexRootId: "src1", folder: "out" },
        outputsProtected: false,
    };

    beforeEach(async () => {
        for (const path of [OPEN, CLINIC, LOCAL]) await seedStepItem(pool, "a1", path);
        (await upsertStepNotes(pool, ANALYSIS, [stepNote(OPEN, "open"), stepNote(CLINIC, "clinic"), stepNote(LOCAL, "local")]))._unsafeUnwrap();
    });

    async function stored(indexRootId: string, path: string, fileKey: string): Promise<void> {
        const files = [{ path, sizeBytes: 128, version: "v", fileKey }];
        (await recordStoredFiles(pool, { analysisId: "a1", indexRootId, folder: "out" }, files))._unsafeUnwrap();
    }

    const read = async (over: Partial<FileNotesAccess> = {}): Promise<string[]> =>
        [...(await queryFileNotes(pool, "a1", [OPEN, CLINIC, LOCAL], { ...access, ...over }))._unsafeUnwrap().values()].map((note) => note.description).sort();

    it("gives the notes that a search of the view gives, for one path on a protected drive", async () => {
        await stored("src1", OPEN, "k-open");
        await stored("src2", CLINIC, "k-clinic");

        expect(await read()).toEqual(["local", "open"]);
    });

    it("gives no note of an output with no key while the outputs of the analysis are protected", async () => {
        expect(await read()).toEqual(["clinic", "local", "open"]);
        expect(await read({ output: null })).toEqual(["clinic", "local", "open"]);
        expect(await read({ outputsProtected: true })).toEqual([]);
        expect(await read({ output: { indexRootId: "src2", folder: "out" } })).toEqual([]);
        expect(await read({ output: { indexRootId: "gone", folder: "out" } })).toEqual([]);
    });

    it("reads an output with a key by the index roots that list the key, wherever the file is", async () => {
        await stored("src1", OPEN, "k-open");
        await stored("gone", CLINIC, "k-clinic");

        // `clinic` is in no index root of the view. `open` is listed, whatever the outputs of the analysis are.
        expect(await read({ outputsProtected: true })).toEqual(["open"]);
        await list("src1", listed("moved/open.csv", "k-open"));
        await pool.query("DELETE FROM cortex_listed_files WHERE path = $1", [`out/${OPEN}`]);
        expect(await read({ output: null })).toEqual(["local", "open"]);
        await list("src2", listed("copy.csv", "k-open"));
        expect(await read()).toEqual(["local"]);
    });

    it("follows a file from an open drive to a protected drive and back, and to both and to neither", async () => {
        const at = async (path: string, ...indexRootIds: string[]): Promise<string[]> => {
            await pool.query("DELETE FROM cortex_listed_files");
            for (const indexRootId of indexRootIds) await list(indexRootId, listed(path, "k-open"));
            return read({ outputsProtected: true });
        };
        await stored("src1", OPEN, "k-open");

        expect(await at("a.csv", "src1")).toEqual(["open"]);
        expect(await at("b.csv", "src2")).toEqual([]);
        expect(await at("c.csv", "src1")).toEqual(["open"]);
        expect(await at("d.csv", "src1", "src2")).toEqual([]);
        expect(await at("e.csv")).toEqual([]);
    });

    it("takes an index root that the call names as open and as protected as protected", async () => {
        await stored("src1", OPEN, "k-open");
        const indexRoots = [...access.indexRoots, { indexRootId: "src1", protected: true }];

        expect(await read({ indexRoots })).toEqual([]);
    });

    it("gives the words of a profile on the key, and no words of an analysis that the call does not name", async () => {
        await stored("src1", OPEN, "k-open");
        await replace("src1", [fileNote("k-open", "profile")]);
        expect(await read({ outputsProtected: true })).toEqual(["profile"]);

        await seedStepItem(pool, "a2", PATH);
        await pool.query("UPDATE cortex_outputs SET file_key = 'k-open' WHERE analysis_id = 'a2'");
        (await upsertStepNotes(pool, { analysisId: "a2", projectId: "p1" }, [stepNote(PATH, "of a2")]))._unsafeUnwrap();

        expect(await read({ outputsProtected: true })).toEqual([]);
    });
});

describe("the order of the locks of the end of a replace", () => {
    it("locks the words before the group notes", async () => {
        await list("src1", listed("a.csv", "k1"));
        const generation = await replace("src1", [fileNote("k1", "old"), groupNote("g")], true);
        const writer = await begin(pool);
        await writer.client.query("SELECT FROM cortex_file_notes WHERE file_key = 'k1' FOR UPDATE");

        const newer = String(BigInt(generation) + 1n);
        const deleted = deleteOlderProfileNotes(pool, "src1", newer, []);
        try {
            await blockedBehind(pool, writer.pid, 1);
            await writer.client.query("SELECT FROM cortex_group_notes FOR UPDATE");
        } finally {
            await writer.client.query("COMMIT");
            writer.client.release();
        }

        expect((await deleted)._unsafeUnwrap()).toBe(2);
    });
});

describe("the ends of two profiles whose drives list the same files", () => {
    it("write their words one after the other, and none of them fails", async () => {
        for (const root of ["src1", "src2"]) await list(root, listed("a", "k1"), listed("b", "k2"));
        await replace("src1", [fileNote("k1", "old"), fileNote("k2", "old")]);
        const [first, second] = [await begin(pool), await begin(pool)];
        let other: ReturnType<typeof replaceProfileNotes> | undefined;
        // The first replace stops after its write of the new words, until the second one ended or waits for it.
        const stops: Querier = {
            query: async (...args) => {
                const answer = await first.client.query(...args);
                const text = typeof args[0] === "string" ? args[0] : args[0].text;
                if (text.startsWith("INSERT INTO cortex_file_notes") && other === undefined) {
                    other = replaceProfileNotes(second.client, "src2", [[fileNote("k1", "of src2")]]);
                    await Promise.race([other.unwrapOr(null), blockedBehind(pool, first.pid, 1)]);
                }
                return answer;
            },
        };
        try {
            const done = await replaceProfileNotes(stops, "src1", [[fileNote("k2", "of src1")]]);
            await first.client.query(done.isOk() ? "COMMIT" : "ROLLBACK");
            const otherDone = await other;
            await second.client.query(otherDone?.isOk() === true ? "COMMIT" : "ROLLBACK");

            expect([done.isOk(), otherDone?.isOk()]).toEqual([true, true]);
        } finally {
            first.client.release();
            second.client.release();
        }
    });
});

describe("the end of a profile and a step that write words on the same keys", () => {
    it("write one after the other, and none of them fails", async () => {
        const at = (name: string): string => `runs/r1/s1/output/${name}.csv`;
        for (const [name, key] of [
            ["a", "k1"],
            ["b", "k9"],
        ] as const) {
            await seedStepItem(pool, ANALYSIS.analysisId, at(name));
            await pool.query("UPDATE cortex_outputs SET file_key = $2 WHERE path = $1", [at(name), key]);
        }
        await list("src1", listed("a", "k1"), listed("b", "k9"));
        await replace("src1", [fileNote("k9", "old")]);
        const { client, pid } = await begin(pool);
        let step: ReturnType<typeof upsertStepNotes> | undefined;
        // The replace stops after its first statement on the words, until the step ended or waits for it.
        const stops: Querier = {
            query: async (...args) => {
                const answer = await client.query(...args);
                const text = typeof args[0] === "string" ? args[0] : args[0].text;
                if (text.includes("cortex_file_notes") && step === undefined) {
                    step = upsertStepNotes(pool, ANALYSIS, [stepNote(at("a"), "of the step"), stepNote(at("b"), "of the step")]);
                    await Promise.race([step.unwrapOr(null), blockedBehind(pool, pid, 1)]);
                }
                return answer;
            },
        };
        try {
            const done = await replaceProfileNotes(stops, "src1", [[fileNote("k1", "new")]]);
            await client.query(done.isOk() ? "COMMIT" : "ROLLBACK");
            const stepDone = await step;

            expect([done.isOk(), stepDone?.isOk()]).toEqual([true, true]);
        } finally {
            client.release();
        }
    });

    it("write one after the other also when the profile of a third writer ended in between", async () => {
        const at = (name: string): string => `runs/r1/s1/output/${name}.csv`;
        for (const [name, key] of [
            ["a", "k1"],
            ["b", "k9"],
        ] as const) {
            await seedStepItem(pool, ANALYSIS.analysisId, at(name));
            await pool.query("UPDATE cortex_outputs SET file_key = $2 WHERE path = $1", [at(name), key]);
        }
        for (const root of ["src1", "src2"]) await list(root, listed("a", "k1"), listed("b", "k9"));
        const [first, second] = [await begin(pool), await begin(pool)];
        let step: ReturnType<typeof upsertStepNotes> | undefined;
        // After its first statement on the words, the replace stops until the other profile committed and the step waits for the replace.
        const stops: Querier = {
            query: async (...args) => {
                const answer = await first.client.query(...args);
                const text = typeof args[0] === "string" ? args[0] : args[0].text;
                if (text.includes("cortex_file_notes") && step === undefined) {
                    await second.client.query("COMMIT");
                    step = upsertStepNotes(pool, ANALYSIS, [stepNote(at("a"), "of the step"), stepNote(at("b"), "of the step")]);
                    await Promise.race([step.unwrapOr(null), blockedBehind(pool, first.pid, 1)]);
                }
                return answer;
            },
        };
        try {
            (await replaceProfileNotes(second.client, "src2", [[fileNote("k1", "of src2")]]))._unsafeUnwrap();
            const done = await replaceProfileNotes(stops, "src1", [[fileNote("k9", "new")]]);
            await first.client.query(done.isOk() ? "COMMIT" : "ROLLBACK");
            const stepDone = await step;

            expect([done.isOk(), stepDone?.isOk()]).toEqual([true, true]);
            const { rows } = await pool.query("SELECT file_key, words FROM cortex_file_notes ORDER BY file_key");
            expect(rows).toEqual([
                { file_key: "k1", words: "of the step" },
                { file_key: "k9", words: "of the step" },
            ]);
        } finally {
            first.client.release();
            second.client.release();
        }
    });
});

describe("a replace of the notes", () => {
    it("brings back no words that went while it waited", async () => {
        await list("src1", listed("a", "k1"), listed("b", "k9"));
        await replace("src1", [fileNote("k9", "old")]);
        const { client, pid } = await begin(pool);
        let running: Promise<string> | undefined;
        try {
            await client.query("DELETE FROM cortex_file_notes WHERE file_key = 'k9'");
            running = replace("src1", [fileNote("k1", "new")]);
            running.catch(() => undefined);
            await blockedBehind(pool, pid, 1);
        } finally {
            await client.query("COMMIT");
            client.release();
        }
        await running;

        expect((await pool.query("SELECT file_key, words FROM cortex_file_notes")).rows).toEqual([{ file_key: "k1", words: "new" }]);
    });

    it("takes the last note of a key that two pages hold", async () => {
        await list("src1", listed("a", "k1"));

        (await replaceProfileNotes(pool, "src1", [[fileNote("k1", "first")], [fileNote("k1", "last")]]))._unsafeUnwrap();

        expect((await pool.query("SELECT file_key, words FROM cortex_file_notes")).rows).toEqual([{ file_key: "k1", words: "last" }]);
    });
});

describe("the work of a write of the groups", () => {
    // The table holds more rows than the scope, thus the planner can use an index at each size of the scope.
    const others = 30_000;
    const sizes = [4_000, 16_000] as const;
    const name = "'f' || lpad(g::text, 6, '0')";

    const newGroups = (count: number) => Array.from({ length: count }, (_, i) => ({ path: `f${String(i + 1).padStart(6, "0")}`, key: "new" }));

    /** A read of the whole table for each page has the same ratio at the two sizes, thus the rows also have a limit. */
    function expectSameSmallWork(rowsOfEach: readonly number[]): void {
        const [small, large] = rowsOfEach;
        expect(large).toBeLessThanOrEqual(1.5 * (small ?? 0));
        expect(Math.max(...rowsOfEach)).toBeLessThanOrEqual(4);
    }

    async function withNoStatistics(table: string): Promise<void> {
        await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
    }

    it("reads the same rows for each listed file of a drive at two sizes, with no statistics", async () => {
        await withNoStatistics("cortex_listed_files");
        const fill = async (indexRootId: string, count: number): Promise<void> => {
            await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ($1, 'pending')", [indexRootId]);
            await pool.query(
                `INSERT INTO cortex_listed_files (index_root_id, path, version, size_bytes, shape, modified_at, group_key)
                 SELECT $1, ${name}, 'v1', 1, 'file', now(), 'g' FROM generate_series(1, $2::int) g`,
                [indexRootId, count],
            );
        };
        for (const [at, count] of sizes.entries()) await fill(`r${at}`, count);
        // Below this size of the table the planner reads the whole drive for each page.
        await fill("other", 4 * others);

        const rowsOfClear: number[] = [];
        const rowsOfSet: number[] = [];
        for (const [at, count] of sizes.entries()) {
            const { querier, statements } = planRecording(pool);
            expect((await setListedGroups(querier, `r${at}`, [], "0"))._unsafeUnwrap()).toBe(count);
            rowsOfClear.push(workOf(statements).rows / count);
            const { querier: again, statements: written } = planRecording(pool);
            expect((await setListedGroups(again, `r${at}`, newGroups(count), "0"))._unsafeUnwrap()).toBe(count);
            rowsOfSet.push(workOf(written).rows / count);
        }

        expectSameSmallWork(rowsOfClear);
        expectSameSmallWork(rowsOfSet);
    }, 120_000);

    it("writes the outputs of a step with the same rows for each one at two sizes, with no statistics", async () => {
        await withNoStatistics("cortex_outputs");
        const fill = async (analysisId: string, count: number): Promise<void> => {
            await pool.query(
                `INSERT INTO cortex_outputs
                     (analysis_id, path, origin, shape, size_bytes, hash, run_id, step_id, step_title, role, artifact_type, group_key)
                 SELECT $1, ${name}, 'step', 'file', 1, 'h', 'r1', 's1', 'S', 'output', 'table', 'g' FROM generate_series(1, $2::int) g`,
                [analysisId, count],
            );
        };
        for (const [at, count] of sizes.entries()) await fill(`an${at}`, count);
        await fill("other", others);

        const rowsOfClear: number[] = [];
        const rowsOfSet: number[] = [];
        for (const [at, count] of sizes.entries()) {
            const { querier, statements } = planRecording(pool);
            expect((await setOutputGroups(querier, `an${at}`, { runId: "r1", stepId: "s1" }, []))._unsafeUnwrap()).toBe(count);
            // The read of a page is not in the count: no index holds the path after the step, thus it reads the step.
            rowsOfClear.push(workOf(statements.filter(({ text }) => text.includes("UPDATE"))).rows / count);
            const { querier: again, statements: written } = planRecording(pool);
            expect((await setOutputGroups(again, `an${at}`, { runId: "r1", stepId: "s1" }, newGroups(count)))._unsafeUnwrap()).toBe(count);
            rowsOfSet.push(workOf(written.filter(({ text }) => text.includes("UPDATE"))).rows / count);
        }

        expectSameSmallWork(rowsOfClear);
        expectSameSmallWork(rowsOfSet);
    }, 120_000);
});
