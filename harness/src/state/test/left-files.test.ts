/**
 * The files that left an index root: the rows of `cortex_left_files`, what they shut in a stored profile and in a
 * search, and their cleanup.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { searchedText } from "../../__tests__/setup/search-query.js";
import { presentFirst } from "../../lib/present.js";
import type { Querier } from "../db.js";
import { searchFiles } from "../file-search.js";
import { deleteIndexRootProfiles } from "../index-root-profiles.js";
import { initCortexState } from "../init.js";
import { deleteListedFiles, upsertListedFiles, writeListedKeys, type ListedFile } from "../listed-files.js";
import { recordStoredFiles } from "../outputs.js";
import { eraseGoneKeys, readKeysToAsk } from "../unlisted-keys.js";
import { queryShutParts, type AskedItem, type ViewRoot } from "../word-rights.js";
import { begin, blockedBehind } from "./__fixtures__/locks.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("left_files"));
    await initCortexState(pool);
    await pool.query(
        `INSERT INTO cortex_index_root_profiles (index_root_id, status, started_at, completed_at, result)
         VALUES ('src', 'completed', now(), now(), '{}'), ('other', 'completed', now(), now(), '{}'), ('clinic', 'pending', NULL, NULL, NULL)`,
    );
});

afterEach(async () => {
    await drop();
});

const view = (protectedIds: readonly string[] = ["clinic"]): ViewRoot[] =>
    ["src", "other", "clinic"].map((indexRootId) => ({ indexRootId, protected: protectedIds.includes(indexRootId) }));

/** Each file has its path as its key, unless `files` gives one. */
type Files = readonly string[] | Readonly<Record<string, string | null>>;

// The one other member of `Files` is a record, which is no array.
const isPaths = (files: Files): files is readonly string[] => Array.isArray(files);

const listedFile = (path: string, fileKey: string | null): ListedFile => ({
    kind: "file",
    path,
    sizeBytes: 1,
    format: null,
    columns: null,
    version: "v",
    modifiedAt: "2026-12-01T00:00:00.000Z",
    fileKey,
});

async function list(indexRootId: string, files: Files, group: string | null = null, folders: readonly string[] = []): Promise<void> {
    const entries: [string, string | null][] = isPaths(files) ? files.map((path) => [path, path]) : Object.entries(files);
    const listed = entries.map(([path, fileKey]) => listedFile(path, fileKey));
    (await upsertListedFiles(pool, indexRootId, listed, folders))._unsafeUnwrap();
    if (group !== null) {
        await pool.query("UPDATE cortex_listed_files SET group_key = $3 WHERE index_root_id = $1 AND path = ANY($2::text[])", [
            indexRootId,
            entries.map(([path]) => path),
            group,
        ]);
    }
}

async function unlist(indexRootId: string, paths: readonly string[], folders: readonly string[] = []): Promise<void> {
    (await deleteListedFiles(pool, indexRootId, paths, folders))._unsafeUnwrap();
}

type LeftRow = { index_root_id: string; file_key: string; group_key: string | null; any_group: boolean };

async function leftRows(): Promise<LeftRow[]> {
    const { rows } = await pool.query<LeftRow>(
        `SELECT index_root_id, file_key, group_key, any_group FROM cortex_left_files ORDER BY index_root_id, file_key COLLATE "C"`,
    );
    return rows;
}

const left = (file_key: string, group_key: string | null, any_group = false, index_root_id = "src"): LeftRow => ({
    index_root_id,
    file_key,
    group_key,
    any_group,
});

const groupItem = (id: string): AskedItem => ({ id, kind: "group", headerPath: null });
const ITEMS = [groupItem("group/reads"), groupItem("group/tables")];

/** The shut parts of `src`: whether its overview is, and its shut items. */
async function shutOfSrc(viewRoots: readonly ViewRoot[] = view(), items: readonly AskedItem[] = ITEMS): Promise<[boolean, string[]]> {
    const answer = (await queryShutParts(pool, viewRoots, [{ indexRootId: "src", items }]))._unsafeUnwrap();
    const parts = presentFirst([...answer.values()], "the parts of the one asked root");
    return [parts.overview, [...parts.items.keys()].sort()];
}

/** The groups and dimensions of the index roots that a search for `alpha` gives. */
async function searched(protectedIds: readonly string[] = ["clinic"]): Promise<string[]> {
    const hits = (
        await searchFiles(pool, {
            reach: {
                ownAnalysisId: null,
                analysisIds: [],
                indexRootIds: ["src", "other", "clinic"],
                outputs: [],
                namesOnly: { analysisIds: [], indexRootIds: protectedIds },
            },
            ...searchedText("alpha"),
            vector: null,
            types: ["project-file-group", "dimension"],
            limit: 20,
        })
    )._unsafeUnwrap();
    return hits.hits.map((hit) => hit.entry).sort();
}

async function describeSrc(): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_group_notes (owner_id, owner_kind, target, key, name, pattern, files, words, kind, seen_in)
         VALUES ('src', 'index_root', 'group', 'group/reads', 'reads', 'r/{n}', 2, 'alpha', 'other', NULL),
                ('src', 'index_root', 'group', 'group/tables', 'tables', 't/{n}', 1, 'alpha', 'other', NULL),
                ('src', 'index_root', 'dimension', 'dimension/site', 'alpha', NULL, NULL, NULL, NULL, '[]')`,
    );
}

/** The words of the profile of `src` about one file alone. */
async function describeAlone(fileKey: string): Promise<void> {
    await pool.query("INSERT INTO cortex_file_notes (file_key, index_root_id, generation, target, words, kind) VALUES ($1, 'src', 1, 'item', 'w', 'other')", [
        fileKey,
    ]);
}

const ALL_HITS = ["dimension/site", "group/reads", "group/tables"];

async function driveOfTwoGroups(): Promise<void> {
    await describeSrc();
    await list("src", ["r/1", "r/2"], "group/reads");
    await list("src", ["t/1"], "group/tables");
    await list("src", ["solo.csv"]);
    await describeAlone("solo.csv");
}

describe("a file that leaves into a protected index root", () => {
    const cases = [
        { moved: "r/1", group: "group/reads", shut: ["group/reads"], hits: ["group/tables"] },
        { moved: "solo.csv", group: null, shut: [], hits: ["group/reads", "group/tables"] },
    ];

    for (const { moved, group, shut, hits } of cases) {
        it(`shuts what speaks for ${moved}, with the look at the source first`, async () => {
            await driveOfTwoGroups();
            expect(await shutOfSrc()).toEqual([false, []]);
            expect(await searched()).toEqual(ALL_HITS);

            await unlist("src", [moved]);
            await list("clinic", [moved]);

            expect(await leftRows()).toEqual([left(moved, group)]);
            expect(await shutOfSrc()).toEqual([true, shut]);
            expect(await searched()).toEqual(hits);
        });

        it(`shuts what speaks for ${moved}, with the look at the target first`, async () => {
            await driveOfTwoGroups();

            await list("clinic", [moved]);
            expect(await shutOfSrc()).toEqual([true, shut]);
            await unlist("src", [moved]);

            expect(await shutOfSrc()).toEqual([true, shut]);
            expect(await searched()).toEqual(hits);
        });
    }

    it("shuts each group for a file with no group that no profile of its index root described alone", async () => {
        await driveOfTwoGroups();
        await list("src", ["new.csv"]);

        await unlist("src", ["new.csv"]);
        await list("clinic", ["new.csv"]);

        expect(await leftRows()).toEqual([left("new.csv", null, true)]);
        expect(await shutOfSrc()).toEqual([true, ["group/reads", "group/tables"]]);
        expect(await searched()).toEqual([]);
    });

    it("keeps one row for each of 1,000 files of two groups that leave at once", async () => {
        await describeSrc();
        const paths = (folder: string): string[] => Array.from({ length: 500 }, (_, index) => `${folder}/${index}`);
        await list("src", paths("r"), "group/reads");
        await list("src", paths("t"), "group/tables");

        await unlist("src", [...paths("r"), ...paths("t")]);
        await list("clinic", [...paths("r"), ...paths("t")]);

        expect((await leftRows()).length).toBe(1000);
        expect(await shutOfSrc()).toEqual([true, ["group/reads", "group/tables"]]);
        expect(await searched()).toEqual([]);
    });

    it("shuts the item of a folder that an agent called a dataset", async () => {
        await list("src", { "set/a": "ka", "set/b": "kb" }, "dataset/set");
        const folder: AskedItem[] = [{ id: "folder", kind: "file", path: "set", fileKey: null }];

        await unlist("src", ["set/a"]);
        expect(await shutOfSrc(view(), folder)).toEqual([false, []]);
        await list("clinic", { "moved/a": "ka" });

        expect(await shutOfSrc(view(), folder)).toEqual([true, ["folder"]]);
    });
});

describe("a move between two open index roots", () => {
    it("shuts nothing, and then follows the protection of the target", async () => {
        await driveOfTwoGroups();

        await list("other", ["r/1"]);
        await unlist("src", ["r/1"]);

        expect(await shutOfSrc()).toEqual([false, []]);
        expect(await searched()).toEqual(ALL_HITS);
        expect(await shutOfSrc(view(["clinic", "other"]))).toEqual([true, ["group/reads"]]);
        expect(await searched(["clinic", "other"])).toEqual(["group/tables"]);
        expect(await shutOfSrc()).toEqual([false, []]);
        expect(await searched()).toEqual(ALL_HITS);
    });
});

describe("the record of a file that left", () => {
    beforeEach(async () => {
        await list("src", ["a.csv", "b.csv"], "g");
    });

    it("goes when the index root lists the key again, by a look and by a write of the key", async () => {
        await unlist("src", ["a.csv", "b.csv"]);
        expect(await leftRows()).toEqual([left("a.csv", "g"), left("b.csv", "g")]);

        await list("src", { "back.csv": "a.csv", "later.csv": null });
        (await writeListedKeys(pool, "src", [{ path: "later.csv", version: "v", fileKey: "b.csv" }]))._unsafeUnwrap();

        expect(await leftRows()).toEqual([]);
    });

    it("is not written for a file that only moved in its index root, also in two pages of a look", async () => {
        await list("src", { "moved.csv": "a.csv" });
        await unlist("src", ["a.csv"]);

        expect(await leftRows()).toEqual([]);
    });

    it("is not written when two files change places", async () => {
        await list("src", { "a.csv": "b.csv", "b.csv": "a.csv" });
        expect(await leftRows()).toEqual([]);

        // Two pages of a look: between them the index root lists one of the keys at no path.
        await list("src", { "a.csv": "a.csv" });
        expect(await leftRows()).toEqual([left("b.csv", "g")]);
        await list("src", { "b.csv": "b.csv" });

        expect(await leftRows()).toEqual([]);
    });

    it("is written for the old key of a row that gets another key, or loses its key with a new version", async () => {
        await list("src", { "a.csv": "new" });
        await pool.query("UPDATE cortex_listed_files SET version = 'old' WHERE path = 'b.csv'");
        await list("src", { "b.csv": null });

        expect(await leftRows()).toEqual([left("a.csv", "g"), left("b.csv", "g")]);
    });

    // The first save of the facts sets the groups before it writes the result.
    it("is written for a file that names a group, also with no stored result", async () => {
        await list("clinic", ["c.csv", "d.csv"], "g");

        await unlist("clinic", ["c.csv"]);
        await list("clinic", { "d.csv": "new" });

        expect(await leftRows()).toEqual([left("c.csv", "g", false, "clinic"), left("d.csv", "g", false, "clinic")]);
    });

    it("is not written for a file with no group of an index root with no stored result, or for a file with no key", async () => {
        await list("clinic", ["c.csv"]);
        await list("src", { "plain.csv": null });

        await unlist("clinic", ["c.csv"]);
        await unlist("src", ["plain.csv"]);

        expect(await leftRows()).toEqual([]);
    });

    it("goes with the profile row of its index root", async () => {
        await unlist("src", ["a.csv"]);

        await pool.query("DELETE FROM cortex_index_root_profiles WHERE index_root_id = 'src'");

        expect(await leftRows()).toEqual([]);
    });

    it("goes with the words of a gone file", async () => {
        await unlist("src", ["a.csv", "b.csv"]);
        await list("clinic", ["b.csv"]);

        expect((await readKeysToAsk(pool, "src", null))._unsafeUnwrap()).toEqual(["a.csv"]);
        expect((await eraseGoneKeys(pool, "src", ["a.csv"]))._unsafeUnwrap()).toBe(1);

        expect(await leftRows()).toEqual([left("b.csv", "g")]);
    });
});

describe("the words of a drive and a file in the folder of an analysis", () => {
    const FOLDERS = ["out/a1"];
    const IN_FOLDER = "out/a1/x.csv";

    /** The analysis `a1` holds a saved output with the key. */
    async function saveOutput(fileKey: string): Promise<void> {
        await pool.query(
            `INSERT INTO cortex_outputs (analysis_id, path, origin, shape, size_bytes, hash, thread_id, file_key, stored_version)
             VALUES ('a1', $1, 'thread', 'file', 1, 'h', 't1', $1, 'v')`,
            [fileKey],
        );
    }

    /** One look at `src` that finds the file `k` at the path `to` and no longer at `from`. */
    async function moveInSrc(from: string, to: string): Promise<void> {
        await list("src", { [to]: "k" }, null, FOLDERS);
        await unlist("src", [from], FOLDERS);
    }

    it.each([
        ["of a group", "group/reads", [true, ["group/reads"]]],
        ["of no group", null, [true, ["group/reads", "group/tables"]]],
    ] as const)("stay shut for a protected file %s of a person", async (_name, group, shut) => {
        await list("src", { "a.csv": "k" }, group);
        await moveInSrc("a.csv", IN_FOLDER);

        await unlist("src", [IN_FOLDER], FOLDERS);
        await list("clinic", ["k"]);

        expect(await shutOfSrc()).toEqual([shut[0], [...shut[1]]]);
    });

    it("stay shut for a protected file of a person, whatever its place holds now", async () => {
        await list("src", { "a.csv": "k" }, "group/reads");
        await moveInSrc("a.csv", IN_FOLDER);

        await list("src", { [IN_FOLDER]: "new" }, null, FOLDERS);
        await list("clinic", ["k"]);

        expect(await shutOfSrc()).toEqual([true, ["group/reads"]]);
    });

    it.each([
        ["of a group", "group/reads"],
        ["of no group", null],
    ])("stay shut for a protected output %s that they can speak about", async (_name, group) => {
        await saveOutput("k");
        await list("src", { "a.csv": "k" }, group);
        await moveInSrc("a.csv", IN_FOLDER);

        await unlist("src", [IN_FOLDER], FOLDERS);
        await list("clinic", ["k"]);

        expect((await shutOfSrc())[0]).toBe(true);
    });

    it("stay shut for a protected output that they can speak about, whatever its stored copy is", async () => {
        await saveOutput("k");
        await list("src", { "a.csv": "k" }, "group/reads");
        await moveInSrc("a.csv", IN_FOLDER);
        const place = { analysisId: "a1", indexRootId: "src", folder: "out/a1" };
        (await recordStoredFiles(pool, place, [{ path: "k", version: "v2", sizeBytes: 1, fileKey: "k" }]))._unsafeUnwrap();

        await unlist("src", [IN_FOLDER, "out/a1/k"], FOLDERS);
        await list("clinic", ["k"]);

        expect((await shutOfSrc())[0]).toBe(true);
    });

    it("stay open for an output that they never speak about", async () => {
        await saveOutput("k");
        await saveOutput("k2");
        await list("src", { [IN_FOLDER]: "k", "out/a1/y.csv": "k2" }, null, FOLDERS);

        await list("src", { "out/a1/y.csv": "new" }, null, FOLDERS);
        await unlist("src", [IN_FOLDER], FOLDERS);
        await list("clinic", ["k", "k2"]);

        expect(await leftRows()).toEqual([]);
        expect(await shutOfSrc()).toEqual([false, []]);
    });
});

describe("a write of left files that meets another transaction", () => {
    async function aStatementWaits(): Promise<void> {
        for (let waited = false; !waited;) {
            const { rows } = await pool.query<{ waited: boolean }>(
                `SELECT pg_sleep(0.02) IS NOT NULL AND EXISTS (
                     SELECT FROM pg_stat_activity
                     WHERE wait_event_type = 'Lock' AND datname = current_database() AND pid <> pg_backend_pid()
                       AND query LIKE '%cortex_%') AS waited`,
            );
            waited = rows[0]?.waited ?? false;
        }
    }

    /** Run `held` in an open transaction, start `other`, run `during` when `other` waits for a lock, then commit. */
    async function behind(held: string, other: () => Promise<unknown>, during: () => Promise<unknown> = () => Promise.resolve()): Promise<void> {
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query(held);
            const waiting = other();
            try {
                await aStatementWaits();
                await during();
            } finally {
                await client.query("COMMIT");
                await waiting;
            }
        } finally {
            client.release();
        }
    }

    const lockedLeft = (indexRootId: string, fileKey: string): string =>
        `SELECT FROM cortex_left_files WHERE index_root_id = '${indexRootId}' AND file_key = '${fileKey}' FOR UPDATE`;

    async function insertLeft(indexRootId: string, fileKey: string, group: string | null = null, anyGroup = false): Promise<void> {
        await pool.query("INSERT INTO cortex_left_files (index_root_id, file_key, group_key, any_group) VALUES ($1, $2, $3, $4)", [
            indexRootId,
            fileKey,
            group,
            anyGroup,
        ]);
    }

    it("locks the left files that it updates after those that it deletes", async () => {
        await list("src", { "a.csv": "moving" });
        await insertLeft("src", "moving");
        await insertLeft("src", "back");

        await behind(
            lockedLeft("src", "back"),
            () => list("src", { "a.csv": "new", "b.csv": "back" }),
            () => pool.query(`${lockedLeft("src", "moving")} NOWAIT`),
        );
    });

    it("records the key that another write gave a row while it waited for the row", async () => {
        await list("src", { "a.csv": "first" });

        await behind("UPDATE cortex_listed_files SET file_key = 'second' WHERE path = 'a.csv'", () => list("src", { "a.csv": "third" }));

        expect(await leftRows()).toEqual([left("second", null, true)]);
    });

    it("keeps what a left file said when its key leaves again", async () => {
        await list("src", { "a.csv": "other-group", "b.csv": "any", "c.csv": "same" }, "group/reads");
        await insertLeft("src", "other-group", "group/tables");
        await insertLeft("src", "any", "group/reads", true);
        await insertLeft("src", "same", "group/reads");

        await unlist("src", ["a.csv", "b.csv", "c.csv"]);

        expect(await leftRows()).toEqual([left("any", "group/reads", true), left("other-group", "group/tables", true), left("same", "group/reads")]);
    });

    it("locks the left files of removed index roots by key, not root by root", async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('r1', 'pending'), ('r2', 'pending')");
        await insertLeft("r1", "z");
        await insertLeft("r2", "a");

        await behind(
            lockedLeft("r2", "a"),
            async () => (await deleteIndexRootProfiles(pool, ["r1", "r2"]))._unsafeUnwrap(),
            () => pool.query(`${lockedLeft("r1", "z")} NOWAIT`),
        );

        expect(await leftRows()).toEqual([]);
    });
});

describe("the writers of one listing", () => {
    type Write = (q: Querier, path: string) => Promise<unknown>;
    const deletes: Write = async (q, path) => (await deleteListedFiles(q, "src", [path], []))._unsafeUnwrap();
    const givesAnotherKey: Write = async (q, path) => (await upsertListedFiles(q, "src", [listedFile(path, `new-${path}`)]))._unsafeUnwrap();

    /** Run `first` in an open transaction, start `second`, and commit when `second` ends or waits for `first`. */
    async function together(first: (q: Querier) => Promise<unknown>, second: (q: Querier) => Promise<unknown>): Promise<void> {
        const { client, pid } = await begin(pool);
        let running: Promise<unknown> | undefined;
        try {
            await first(client);
            running = second(pool);
            await Promise.race([running, blockedBehind(pool, pid, 1)]);
        } finally {
            await client.query("COMMIT");
            client.release();
            await running;
        }
    }

    it.each([
        ["two deletes", deletes, deletes],
        ["two new keys", givesAnotherKey, givesAnotherKey],
        ["a delete and a new key", deletes, givesAnotherKey],
        ["a new key and a delete", givesAnotherKey, deletes],
    ])("keep the words of a protected file shut: %s", async (_name, first, second) => {
        await list("src", { "a.csv": "k", "b.csv": "k" }, "group/reads");

        await together(
            (q) => first(q, "a.csv"),
            (q) => second(q, "b.csv"),
        );
        await list("clinic", ["k"]);

        expect(await leftRows()).toEqual([left("k", "group/reads")]);
        expect(await shutOfSrc()).toEqual([true, ["group/reads"]]);
    });

    it("write no left file for a key that the index root still lists", async () => {
        await list("src", { "a.csv": "k", "b.csv": "k", "c.csv": "k" }, "group/reads");

        await together(
            (q) => deletes(q, "a.csv"),
            (q) => deletes(q, "b.csv"),
        );

        expect(await leftRows()).toEqual([]);
    });
});
