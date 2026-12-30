/** The keys of the files that left an index root (file-key spec, "A look erases the facts of a gone file"). */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { okAsync } from "neverthrow";
import type { Pool, PoolClient } from "pg";

import { planRecording, workOf } from "../../__tests__/setup/plan-work.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { writeDownloads } from "../downloads.js";
import { deleteIndexRootProfiles, ensureIndexRootRow } from "../index-root-profiles.js";
import { initCortexState } from "../init.js";
import { deleteListedFiles, upsertListedFiles, type ListedFile } from "../listed-files.js";
import { recordStoredFiles, upsertStepOutputs } from "../outputs.js";
import { createAnalysisPurge } from "../purge-analysis.js";
import { eraseGoneKeys, readKeysToAsk } from "../unlisted-keys.js";
import { begin, blockedBehind } from "./__fixtures__/locks.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("unlisted_keys"));
    await initCortexState(pool);
    for (const id of ["src1", "src2"]) (await ensureIndexRootRow(pool, id))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

const listedFile = (path: string, fileKey: string | null, version = "v"): ListedFile => ({
    kind: "file",
    path,
    sizeBytes: 1,
    format: null,
    columns: null,
    version,
    modifiedAt: "2026-12-01T00:00:00.000Z",
    fileKey,
});

async function list(indexRootId: string, files: Readonly<Record<string, string | null>>, version = "v"): Promise<void> {
    const listed = Object.entries(files).map(([path, fileKey]) => listedFile(path, fileKey, version));
    (await upsertListedFiles(pool, indexRootId, listed))._unsafeUnwrap();
}

async function unlist(indexRootId: string, ...paths: string[]): Promise<void> {
    (await deleteListedFiles(pool, indexRootId, paths, []))._unsafeUnwrap();
}

/** Words of a profile of `src1`, a download row, and a region for each key. */
async function know(...keys: string[]): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_file_notes (file_key, index_root_id, generation, target, words, kind)
         SELECT k, 'src1', 1, 'item', k, 'other' FROM unnest($1::text[]) AS k`,
        [keys],
    );
    await pool.query(
        `INSERT INTO cortex_downloads (file_key, index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
         SELECT k, 'src1', k, 'v', 1, k, k, 1, '{}', 'a1' FROM unnest($1::text[]) AS k`,
        [keys],
    );
    await pool.query(
        `INSERT INTO cortex_file_regions (id, project_id, file_key, name, place, by_agent)
         SELECT gen_random_uuid(), 'p1', k, 'r', '{}', false FROM unnest($1::text[]) AS k`,
        [keys],
    );
}

async function keepKeys(indexRootId: string, ...keys: string[]): Promise<void> {
    await pool.query("INSERT INTO cortex_unlisted_keys (index_root_id, file_key) SELECT $1, k FROM unnest($2::text[]) AS k", [indexRootId, keys]);
}

async function leave(indexRootId: string, ...keys: string[]): Promise<void> {
    await pool.query("INSERT INTO cortex_left_files (index_root_id, file_key, any_group) SELECT $1, k, false FROM unnest($2::text[]) AS k", [
        indexRootId,
        keys,
    ]);
}

const downloadRow = (indexRootId: string, fileKey: string) => ({
    fileKey,
    indexRootId,
    path: fileKey,
    version: "v",
    sizeBytes: 1,
    requestKey: fileKey,
    requestPath: fileKey,
    requestFiles: 1,
    source: { kind: "url", url: "https://example.org/f" } as const,
    analysisId: "a1",
    reason: "r",
});

/** The kept keys, each as `indexRootId:fileKey`. */
async function kept(): Promise<string[]> {
    const { rows } = await pool.query<{ kept: string }>(
        `SELECT index_root_id || ':' || file_key AS kept FROM cortex_unlisted_keys ORDER BY index_root_id COLLATE "C", file_key COLLATE "C"`,
    );
    return rows.map((row) => row.kept);
}

async function keysIn(table: string): Promise<string[]> {
    const { rows } = await pool.query<{ file_key: string }>(`SELECT file_key FROM ${table} WHERE file_key IS NOT NULL ORDER BY file_key COLLATE "C"`);
    return rows.map((row) => row.file_key);
}

async function ask(indexRootId: string, after: string | null = null): Promise<string[]> {
    return (await readKeysToAsk(pool, indexRootId, after))._unsafeUnwrap();
}

async function erase(indexRootId: string, ...gone: string[]): Promise<number> {
    return (await eraseGoneKeys(pool, indexRootId, gone))._unsafeUnwrap();
}

const STEP_PATH = "runs/r1/de/output/t.csv";
const STEP = {
    kind: "file",
    path: STEP_PATH,
    sizeBytes: 9,
    format: "csv",
    columns: null,
    origin: {
        by: "step",
        runId: "r1",
        stepId: "de",
        stepTitle: "DE",
        role: "output",
        hash: "h",
        artifactType: "output",
        template: null,
        linkTarget: null,
    },
} as const;
const PLACE = { analysisId: "a1", indexRootId: "src1", folder: "out/a1" };

async function seedStepOutput(): Promise<void> {
    const client = await pool.connect();
    try {
        (await upsertStepOutputs(client, { kind: "analysis", analysisId: "a1", projectId: "p1" }, [STEP]))._unsafeUnwrap();
    } finally {
        client.release();
    }
}

async function record(fileKey: string | null, version = "v", place = PLACE): Promise<void> {
    (await recordStoredFiles(pool, place, [{ path: STEP_PATH, version, sizeBytes: 9, fileKey }]))._unsafeUnwrap();
}

async function stepWords(fileKey: string): Promise<void> {
    await pool.query("INSERT INTO cortex_file_notes (file_key, analysis_id, target, words, kind) VALUES ($1, 'a1', 'item', 'w', 'other')", [fileKey]);
}

describe("a key that leaves the listed files", () => {
    it("is kept at a delete, with no group and no result", async () => {
        await list("src1", { a: "ka", b: null });

        await unlist("src1", "a", "b");

        expect(await kept()).toEqual(["src1:ka"]);
    });

    it("is kept also below the folder of an analysis", async () => {
        await list("src1", { "out/a1/x.csv": "kx" });

        (await deleteListedFiles(pool, "src1", ["out/a1/x.csv"], ["out/a1"]))._unsafeUnwrap();

        expect(await kept()).toEqual(["src1:kx"]);
    });

    it("is not asked about while the same index root lists it at another path", async () => {
        await know("k");
        await list("src1", { a: "k", b: "k" });

        await unlist("src1", "a");
        expect(await ask("src1")).toEqual([]);
        expect(await kept()).toEqual([]);

        await unlist("src1", "b");
        expect(await ask("src1")).toEqual(["k"]);
    });

    it("is kept when a row gets another key or loses its key", async () => {
        await list("src1", { a: "old-a", b: "old-b", c: "same" });

        await list("src1", { a: "new-a", b: null, c: "same" }, "v2");

        expect(await kept()).toEqual(["src1:old-a", "src1:old-b"]);
    });

    it("is not asked about when the row moves in its index root", async () => {
        await know("k");
        await list("src1", { a: "k" });

        await list("src1", { b: "k" });
        await unlist("src1", "a");

        expect(await ask("src1")).toEqual([]);
        expect(await kept()).toEqual([]);
    });

    it("is kept when a record of stored files gives the row another key", async () => {
        await seedStepOutput();
        await record("k1");

        await record("k2", "v2");
        expect(await kept()).toEqual(["src1:k1"]);
    });

    it("is kept when a record of stored files puts an output with no key on a row that has one", async () => {
        await seedStepOutput();
        await list("src1", { [`out/a1/${STEP_PATH}`]: "k-looked" });

        await record(null, "v2");

        expect(await kept()).toEqual(["src1:k-looked"]);
    });

    it("stays kept when it leaves a second time", async () => {
        await list("src1", { a: "k" });
        await unlist("src1", "a");
        await list("src1", { a: "k" });

        await unlist("src1", "a");

        expect(await kept()).toEqual(["src1:k"]);
    });

    it("goes with the profile row of its index root", async () => {
        await list("src1", { a: "k" });
        await unlist("src1", "a");
        expect(await kept()).toEqual(["src1:k"]);

        (await deleteIndexRootProfiles(pool, ["src1"]))._unsafeUnwrap();

        expect(await kept()).toEqual([]);
    });

    it("is asked about after a download, unless an index root lists it", async () => {
        await list("src1", { here: "k-here" });
        await list("src2", { elsewhere: "k-elsewhere" });
        const rows = [downloadRow("src1", "k-here"), downloadRow("src1", "k-elsewhere"), downloadRow("src2", "k-new")];

        (await writeDownloads(pool, rows))._unsafeUnwrap();

        expect(await ask("src1")).toEqual([]);
        expect(await ask("src2")).toEqual(["k-new"]);
        expect(await kept()).toEqual(["src2:k-new"]);
    });
});

describe("readKeysToAsk", () => {
    it("drops the kept keys that an index root lists or that have nothing to delete, and gives the rest of its index root", async () => {
        await list("src2", { a: "k-listed" });
        await know("k-listed", "k-known");
        await leave("src2", "k-left");
        await keepKeys("src1", "k-listed", "k-known", "k-left", "k-nothing");
        await keepKeys("src2", "k-other");

        expect(await ask("src1")).toEqual(["k-known", "k-left"]);

        expect(await kept()).toEqual(["src1:k-known", "src1:k-left", "src2:k-other"]);
    });

    it("asks nothing more about a moved file after the look at its new index root", async () => {
        await know("k");
        await list("src1", { a: "k" });
        await unlist("src1", "a");
        expect(await ask("src1")).toEqual(["k"]);
        expect(await erase("src1")).toBe(0);

        await list("src2", { a: "k" });

        expect(await ask("src1")).toEqual([]);
        expect(await kept()).toEqual([]);
        expect(await keysIn("cortex_file_notes")).toEqual(["k"]);
    });

    it("gives a key again until the host calls it gone", async () => {
        await know("k");
        await keepKeys("src1", "k");

        expect(await ask("src1")).toEqual(["k"]);
        expect(await ask("src1")).toEqual(["k"]);
        expect(await erase("src1", "k")).toBe(1);
        expect(await ask("src1")).toEqual([]);
    });

    it("does not let 1,000 kept keys that stay hide the next one", async () => {
        const staying = Array.from({ length: 1000 }, (_, i) => `k${String(i).padStart(4, "0")}`);
        await know(...staying, "z-gone");
        await keepKeys("src1", ...staying, "z-gone");

        const first = await ask("src1");
        expect(first).toEqual(staying);
        const second = await ask("src1", first.at(-1) ?? null);
        expect(second).toEqual(["z-gone"]);
        expect(await erase("src1", ...second)).toBe(1);
        expect(await ask("src1", "z-gone")).toEqual([]);
    });

    it("drops the keys with nothing also after the first 1,000 kept keys", async () => {
        const nothing = Array.from({ length: 2000 }, (_, i) => `k${String(i).padStart(4, "0")}`);
        await know("z-known");
        await keepKeys("src1", ...nothing, "z-known");

        expect(await ask("src1")).toEqual(["z-known"]);
        expect(await kept()).toEqual(["src1:z-known"]);
    });
});

describe("eraseGoneKeys", () => {
    it("erases the words, the download row, the left files of each index root, and the kept key, and keeps the regions", async () => {
        await know("k1", "k2");
        await leave("src1", "k1", "k2");
        await leave("src2", "k1");
        await keepKeys("src1", "k1", "k2");

        expect(await erase("src1", "k1", "k1", "not-kept")).toBe(1);

        expect(await keysIn("cortex_file_notes")).toEqual(["k2"]);
        expect(await keysIn("cortex_downloads")).toEqual(["k2"]);
        expect(await keysIn("cortex_left_files")).toEqual(["k2"]);
        expect(await keysIn("cortex_file_regions")).toEqual(["k1", "k2"]);
        expect(await kept()).toEqual(["src1:k2"]);
    });

    it("erases nothing of a key that is not kept for this index root, or that an index root lists", async () => {
        await know("k-unkept", "k-listed");
        await keepKeys("src2", "k-unkept");
        await list("src2", { a: "k-listed" });
        await keepKeys("src1", "k-listed");

        expect(await erase("src1", "k-unkept", "k-listed")).toBe(0);

        expect(await keysIn("cortex_file_notes")).toEqual(["k-listed", "k-unkept"]);
        expect(await kept()).toEqual(["src1:k-listed", "src2:k-unkept"]);
    });

    it("erases the words of a step whose file is gone, and keeps the output", async () => {
        await seedStepOutput();
        await record("k-step");
        await stepWords("k-step");
        (await deleteListedFiles(pool, "src1", [`out/a1/${STEP_PATH}`], ["out/a1"]))._unsafeUnwrap();

        expect(await ask("src1")).toEqual(["k-step"]);
        expect(await erase("src1", "k-step")).toBe(1);

        expect(await keysIn("cortex_file_notes")).toEqual([]);
        expect((await pool.query("SELECT path, file_key FROM cortex_outputs")).rows).toEqual([{ path: STEP_PATH, file_key: "k-step" }]);
    });

    it("erases the words of the key that a stored output had before", async () => {
        await seedStepOutput();
        await record("k1");
        await stepWords("k1");
        await record("k2", "v2");

        expect(await ask("src1")).toEqual(["k1"]);
        expect(await erase("src1", "k1")).toBe(1);

        expect(await keysIn("cortex_file_notes")).toEqual([]);
    });
});

/** Run `during` while `start` waits for a row that `hold` locks in a transaction of its own. */
async function whileItWaits<T>(
    hold: (client: PoolClient) => Promise<unknown>,
    start: () => Promise<T>,
    during: (client: PoolClient) => Promise<unknown>,
): Promise<T> {
    const writer = await begin(pool);
    let running: Promise<T> | undefined;
    try {
        await hold(writer.client);
        running = start();
        running.catch(() => undefined);
        await blockedBehind(pool, writer.pid, 1);
        await during(writer.client);
    } finally {
        await writer.client.query("COMMIT");
        writer.client.release();
    }
    return running;
}

const lockRow = (table: string) => (client: PoolClient) => client.query(`SELECT FROM ${table} WHERE file_key = 'k1' FOR UPDATE`);

describe("eraseGoneKeys and another transaction", () => {
    async function oneGoneKey(): Promise<void> {
        await know("k1");
        await leave("src1", "k1");
        await keepKeys("src1", "k1");
    }

    it("takes the words before the kept keys also for a key with no download row and no left file", async () => {
        await know("k1");
        await pool.query("DELETE FROM cortex_downloads");
        await keepKeys("src1", "k1");

        const erased = await whileItWaits(lockRow("cortex_file_notes"), () => erase("src1", "k1"), lockRow("cortex_unlisted_keys"));

        expect(erased).toBe(1);
    });

    it("takes the words, then the download rows, then the left files, then the kept keys", async () => {
        const order = ["cortex_file_notes", "cortex_downloads", "cortex_left_files", "cortex_unlisted_keys"];
        for (const [held, table] of order.entries()) {
            await oneGoneKey();
            const erased = await whileItWaits(
                lockRow(table),
                () => erase("src1", "k1"),
                async (client) => {
                    for (const later of order.slice(held + 1)) await lockRow(later)(client);
                },
            );
            expect(erased).toBe(1);
        }
    });

    it("waits for a removal of a drive at its profile row, before it takes a word", async () => {
        await oneGoneKey();

        const erased = await whileItWaits(
            (client) => client.query("SELECT FROM cortex_index_root_profiles WHERE index_root_id = 'src1' FOR UPDATE"),
            () => erase("src1", "k1"),
            lockRow("cortex_file_notes"),
        );

        expect(erased).toBe(1);
    });

    it("does not deadlock with a look that lists a key that it erases and then keeps another one", async () => {
        await know("k1", "k5");
        await leave("src1", "k1", "k5");
        await keepKeys("src1", "k1", "k5");
        await list("src1", { z: "kz" });
        const look = await begin(pool);
        let erased: Promise<number> | undefined;
        try {
            (await upsertListedFiles(look.client, "src1", [listedFile("a", "k5")]))._unsafeUnwrap();
            erased = erase("src1", "k1", "k5");
            erased.catch(() => undefined);
            await blockedBehind(pool, look.pid, 1);
            (await deleteListedFiles(look.client, "src1", ["z"], []))._unsafeUnwrap();
        } finally {
            await look.client.query("COMMIT");
            look.client.release();
        }

        expect(await erased).toBe(2);
        expect(await kept()).toEqual(["src1:kz"]);
        expect((await pool.query("SELECT file_key FROM cortex_listed_files")).rows).toEqual([{ file_key: "k5" }]);
    });

    it("keeps all of a key whose listing is committed before it starts", async () => {
        await oneGoneKey();
        await list("src2", { a: "k1" });

        expect(await erase("src1", "k1")).toBe(0);

        expect(await keysIn("cortex_file_notes")).toEqual(["k1"]);
        expect(await keysIn("cortex_downloads")).toEqual(["k1"]);
    });

    it("keeps the key that a download keeps again after the erase decided on it", async () => {
        await know("k1");
        await pool.query("DELETE FROM cortex_downloads");
        await keepKeys("src1", "k1");

        // The erase stops at the words: after its snapshot, before its lock of the kept key.
        await whileItWaits(
            lockRow("cortex_file_notes"),
            () => erase("src1", "k1"),
            async () => (await writeDownloads(pool, [downloadRow("src1", "k1")]))._unsafeUnwrap(),
        );

        expect(await keysIn("cortex_downloads")).toEqual(["k1"]);
        expect(await kept()).toEqual(["src1:k1"]);
        expect(await ask("src1")).toEqual(["k1"]);
    });

    it("counts a listing that is not committed as no listing", async () => {
        await know("k1");
        await keepKeys("src1", "k1");
        const look = await begin(pool);
        try {
            (await upsertListedFiles(look.client, "src2", [listedFile("a", "k1")]))._unsafeUnwrap();
            expect(await erase("src1", "k1")).toBe(1);
        } finally {
            await look.client.query("COMMIT");
            look.client.release();
        }

        expect(await keysIn("cortex_listed_files")).toEqual(["k1"]);
        expect(await keysIn("cortex_file_notes")).toEqual([]);
    });
});

describe("a record of stored files and another transaction", () => {
    it("takes the words on keys before the left files", async () => {
        await seedStepOutput();
        await pool.query("INSERT INTO cortex_file_notes (analysis_id, path, target, words, kind) VALUES ('a1', $1, 'item', 'of the output', 'other')", [
            STEP_PATH,
        ]);
        await know("k1");
        await leave("src1", "k1");

        await whileItWaits(lockRow("cortex_file_notes"), () => record("k1", "v", { ...PLACE, folder: "" }), lockRow("cortex_left_files"));

        expect(await keysIn("cortex_left_files")).toEqual([]);
    });
});

describe("a record of stored files with no left file", () => {
    it("takes the words before the kept keys", async () => {
        await seedStepOutput();
        await pool.query("INSERT INTO cortex_file_notes (analysis_id, path, target, words, kind) VALUES ('a1', $1, 'item', 'of the output', 'other')", [
            STEP_PATH,
        ]);
        await list("src1", { [`out/a1/${STEP_PATH}`]: "k-looked" });
        await know("k1");
        await keepKeys("src1", "k-looked");

        await whileItWaits(
            lockRow("cortex_file_notes"),
            () => record("k1"),
            (client) => client.query("SELECT FROM cortex_unlisted_keys WHERE file_key = 'k-looked' FOR UPDATE"),
        );

        expect(await kept()).toEqual(["src1:k-looked"]);
    });
});

describe("a purge and a record of stored files", () => {
    it("takes the outputs before the words", async () => {
        await seedStepOutput();
        await stepWords("k1");
        const workflows = { findByIdPrefix: () => okAsync([]), cancel: () => okAsync(undefined), deleteWorkflows: () => okAsync(0) };

        await whileItWaits(
            (client) => client.query("SELECT FROM cortex_outputs WHERE analysis_id = 'a1' FOR NO KEY UPDATE"),
            async () => (await createAnalysisPurge({ pool, workflows }).purgeAnalysis("a1"))._unsafeUnwrap(),
            lockRow("cortex_file_notes"),
        );

        expect(await keysIn("cortex_file_notes")).toEqual([]);
    });
});

describe("a drop of the listed keys and a write that keeps one of them", () => {
    it("keeps the key that the write takes out of the listed files", async () => {
        await know("k");
        await list("src1", { a: "k" });
        await keepKeys("src1", "k");
        const look = await begin(pool);
        try {
            (await deleteListedFiles(look.client, "src1", ["a"], []))._unsafeUnwrap();
            // The delete is not committed, thus this read sees the listed row, and it must leave the row that the write holds.
            await ask("src1");
        } finally {
            await look.client.query("COMMIT");
            look.client.release();
        }

        expect(await kept()).toEqual(["src1:k"]);
    });

    it("keeps the key that a write keeps again after the drop decided on its row", async () => {
        await know("k", "z");
        await list("src1", { a: "k" });
        await keepKeys("src1", "k", "z");
        // The drop probes the words of `z`, which no index root lists, thus it stops there: after its snapshot, before its locks.
        await pool.query(`
            ALTER TABLE cortex_file_notes RENAME TO notes_behind_a_gate;
            CREATE FUNCTION gate() RETURNS boolean LANGUAGE sql AS $$ SELECT pg_advisory_xact_lock_shared(hashtext(current_schema()))::text IS NOT NULL $$;
            CREATE VIEW cortex_file_notes AS SELECT * FROM notes_behind_a_gate WHERE gate()`);

        await whileItWaits(
            (client) => client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()))"),
            () => ask("src1"),
            () => unlist("src1", "a"),
        );

        expect(await kept()).toEqual(["src1:k", "src1:z"]);
    });
});

describe("a write and an insert at its path that is not committed", () => {
    /** Run `write` while the insert of a listed file with the key `k1`, in a group, holds `path`. */
    async function afterTheInsert(path: string, write: () => Promise<void>): Promise<void> {
        await whileItWaits(
            async (client) => {
                (await upsertListedFiles(client, "src1", [listedFile(path, "k1")]))._unsafeUnwrap();
                await client.query("UPDATE cortex_listed_files SET group_key = 'group/g' WHERE path = $1", [path]);
            },
            write,
            () => Promise.resolve(),
        );
    }

    it("keeps the key and the left file of the row that a listing writes over", async () => {
        await afterTheInsert("a", () => list("src1", { a: "k2" }, "v2"));

        expect(await kept()).toEqual(["src1:k1"]);
        expect((await pool.query("SELECT index_root_id, file_key, group_key, any_group FROM cortex_left_files")).rows).toEqual([
            { index_root_id: "src1", file_key: "k1", group_key: "group/g", any_group: false },
        ]);
    });

    it("keeps the key of the row that a record of stored files writes over", async () => {
        await seedStepOutput();

        await afterTheInsert(`out/a1/${STEP_PATH}`, () => record("k2", "v2"));

        expect(await kept()).toEqual(["src1:k1"]);
    });
});

describe("two writes of one key", () => {
    it("keep the key, thus the next look asks about it", async () => {
        await know("k");
        await list("src1", { a: "k", b: "k" });
        const first = await begin(pool);
        let second: Promise<void> | undefined;
        try {
            (await deleteListedFiles(first.client, "src1", ["a"], []))._unsafeUnwrap();
            second = unlist("src1", "b");
            second.catch(() => undefined);
            // The second write ends, or it waits for the first one.
            await Promise.race([second, blockedBehind(pool, first.pid, 1)]);
        } finally {
            await first.client.query("COMMIT");
            first.client.release();
        }
        await second;

        expect(await ask("src1")).toEqual(["k"]);
    });
});

describe("the work of the kept keys", () => {
    const sizes = [30_000, 60_000] as const;
    const TABLES = ["cortex_listed_files", "cortex_file_notes", "cortex_downloads", "cortex_left_files", "cortex_unlisted_keys"];

    /** A kept key, words, a download row, and a left file for each key from `first` to `last`, and as many listed files of other keys. */
    async function fill(first: number, last: number): Promise<void> {
        const keys = "(SELECT 'k' || lpad(g::text, 6, '0') AS k FROM generate_series($1::int, $2::int) g) AS s";
        await pool.query(
            `INSERT INTO cortex_listed_files (index_root_id, path, file_key, version, size_bytes, shape, modified_at)
             SELECT 'src2', 'other/' || k, 'other-' || k, 'v', 1, 'file', now() FROM ${keys}`,
            [first, last],
        );
        await pool.query(
            `INSERT INTO cortex_file_notes (file_key, index_root_id, generation, target, kind, words)
             SELECT k, 'src1', 1, 'item', 'document', 'w' FROM ${keys}`,
            [first, last],
        );
        await pool.query(
            `INSERT INTO cortex_downloads (file_key, index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
             SELECT k, 'src1', k, 'v1', 1, 'url:x', '', 1, '{}', 'a1' FROM ${keys}`,
            [first, last],
        );
        await pool.query(`INSERT INTO cortex_left_files (index_root_id, file_key, any_group) SELECT 'src1', k, false FROM ${keys}`, [first, last]);
        await pool.query(`INSERT INTO cortex_unlisted_keys (index_root_id, file_key) SELECT 'src1', k FROM ${keys}`, [first, last]);
    }

    it("reads the same rows for each key at two sizes, with no statistics", async () => {
        for (const table of TABLES) await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);

        const asked: number[] = [];
        const erased: number[] = [];
        let filled = 0;
        for (const count of sizes) {
            await fill(filled + 1, count);
            filled = count;
            const read = planRecording(pool);
            const pages: string[][] = [];
            let after: string | null = null;
            for (;;) {
                const page: string[] = (await readKeysToAsk(read.querier, "src1", after))._unsafeUnwrap();
                after = page.at(-1) ?? null;
                if (after === null) break;
                pages.push(page);
            }
            expect(pages.flat()).toHaveLength(count);
            asked.push(workOf(read.statements).rows / count);

            const gone = planRecording(pool);
            const page = pages[Math.floor(pages.length / 2)] ?? [];
            expect((await eraseGoneKeys(gone.querier, "src1", page))._unsafeUnwrap()).toBe(page.length);
            erased.push(workOf(gone.statements).rows / page.length);
            await pool.query(`INSERT INTO cortex_unlisted_keys (index_root_id, file_key) SELECT 'src1', k FROM unnest($1::text[]) AS k`, [page]);
            await pool.query(
                `INSERT INTO cortex_file_notes (file_key, index_root_id, generation, target, kind, words)
                 SELECT k, 'src1', 1, 'item', 'document', 'w' FROM unnest($1::text[]) AS k`,
                [page],
            );
        }

        for (const [small, large] of [asked, erased]) expect(large).toBeLessThanOrEqual(1.5 * (small ?? 0));
        // A walk of a key index reads one row of each table for each key. A table that a page reads whole gives many more.
        expect(Math.max(...asked)).toBeLessThanOrEqual(12);
        expect(Math.max(...erased)).toBeLessThanOrEqual(20);
    }, 240_000);
});
