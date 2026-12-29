/**
 * The save of the facts of an index root: the result and the search rows, for a refresh and for the attempt that holds
 * the row, the words that it must keep, the read of the described groups, and the read that says if the saved result
 * covers a listing. Each test runs against the real `dbos.workflow_status` of a launched engine.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Pool } from "pg";

import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import { searchedText } from "../../__tests__/setup/search-query.js";
import { fileItem, groupItem, profileResult } from "../../contracts/__fixtures__/data-profile.js";
import type { DataProfileResult } from "../../contracts/data-profile.js";
import { withTransaction } from "../../lib/db-result.js";
import { completeEmpty } from "../__fixtures__/index-root-profiles.js";
import { readDescribedGroups, replaceProfileNotes, setListedGroups, type NoteWrite, type ProfileNote } from "../file-notes.js";
import { searchFiles, type FileHit, type FileSearchReach } from "../file-search.js";
import {
    beginIndexRootProfile,
    claimIndexRootProfile,
    claimWaitingWords,
    completeEmptyIndexRootProfile,
    deleteIndexRootProfiles,
    endIndexRootProfile,
    ensureIndexRootRow,
    readAttemptState,
    readBoundedIndexRootProfiles,
    readFactsCover,
    setIndexRootProtected,
    readIndexRootProfiles,
    updateIndexRootFacts,
    type FactsHolder,
    type FactsSearchRows,
    type IndexRootProfile,
    type IndexRootProfileEnding,
} from "../index-root-profiles.js";
import { deleteListedFiles, upsertListedFiles, type ListedFile } from "../listed-files.js";

const RESULT = profileResult([fileItem("counts.csv", null)]);
const DIGEST = RESULT.inputSignature.digest;
const NO_ROWS: FactsSearchRows = { columns: [], groups: [], members: [], versions: new Map() };

let pool: Pool;
let drop: () => Promise<void>;
/** The workflow rows of the test, which go after it, because `dbos.workflow_status` is shared. */
const workflows = new Set<string>();

beforeEach(async () => {
    const rig = await setupDbosForTests("index_root_facts_save");
    pool = rig.pool;
    drop = () => rig.drop();
    (await ensureIndexRootRow(pool, "d1"))._unsafeUnwrap();
});

afterEach(async () => {
    await pool.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = ANY($1)", [[...workflows]]);
    workflows.clear();
    await drop();
});

/** The claim and the workflow row in one transaction, as a launch commits them. */
async function claim(workflowId: string): Promise<void> {
    workflows.add(workflowId);
    const claimed = await withTransaction(pool, "test.claim", (client) =>
        claimIndexRootProfile(client, "d1", workflowId).map(async (made) => {
            if (made.kind === "claimed") {
                await client.query("INSERT INTO dbos.workflow_status (workflow_uuid, status, name) VALUES ($1, 'PENDING', 'index-root-profile')", [workflowId]);
            }
        }),
    );
    claimed._unsafeUnwrap();
}

async function end(workflowId: string, ending: IndexRootProfileEnding): Promise<void> {
    (await withTransaction(pool, "test.end", (client) => endIndexRootProfile(client, "d1", workflowId, ending, `${workflowId}-next`)))._unsafeUnwrap();
}

const complete = (workflowId: string): Promise<void> => end(workflowId, { status: "completed", result: RESULT, attempt: null, rewritten: false });

async function read(): Promise<IndexRootProfile | undefined> {
    return (await readIndexRootProfiles(pool, ["d1"]))._unsafeUnwrap()[0];
}

async function stored(): Promise<Record<string, unknown> | undefined> {
    return (await pool.query<Record<string, unknown>>("SELECT * FROM cortex_index_root_profiles WHERE index_root_id = 'd1'")).rows[0];
}

/** The key that a look gives a file which no test moves. */
const keyIn = (indexRootId: string, path: string): string => `${indexRootId}:${path}`;

async function list(paths: readonly string[], indexRootId = "d1", fileKey = (path: string): string => keyIn(indexRootId, path), version = "v1"): Promise<void> {
    const files = paths.map((path): ListedFile => ({
        kind: "file",
        path,
        sizeBytes: 10,
        format: "csv",
        columns: null,
        version,
        modifiedAt: "2026-12-01T00:00:00.000Z",
        fileKey: fileKey(path),
    }));
    (await upsertListedFiles(pool, indexRootId, files))._unsafeUnwrap();
}

type Member = readonly [path: string, key: string | null];

/** The search rows of a scan: a group for each key of the members, with the members of the key as its files. */
function rowsOf(members: readonly Member[], columns: Readonly<Record<string, readonly string[]>> = {}): FactsSearchRows {
    const grouped = members.flatMap(([path, key]) => (key === null ? [] : [{ path, key }]));
    const keys = [...new Set(grouped.map((member) => member.key))];
    return {
        columns: Object.entries(columns).map(([path, names]) => ({ path, version: "v1", columns: names })),
        groups: keys.map((key) => ({
            key,
            name: `${key}/{sample}.csv`,
            pattern: `${key}/{sample}.csv`,
            files: grouped.filter((member) => member.key === key).length,
            header: null,
        })),
        members: grouped,
        versions: new Map(),
    };
}

async function save(holder: FactsHolder, rows: FactsSearchRows, result: DataProfileResult = RESULT, on: Pool = pool): Promise<boolean> {
    return (await updateIndexRootFacts(on, "d1", holder, result, rows))._unsafeUnwrap();
}

/** The holder of a refresh that reads the row now. */
async function seenNow(): Promise<FactsHolder> {
    const seen = await read();
    if (seen === undefined) throw new Error("no row to see");
    return { seen, completeListing: true, describesAll: false };
}

const refresh = async (rows: FactsSearchRows, result: DataProfileResult = RESULT): Promise<boolean> => save(await seenNow(), rows, result);

/** The group of each listed file of the drive. */
async function groupsOfFiles(): Promise<Record<string, string | null>> {
    const { rows } = await pool.query<{ path: string; group_key: string | null }>(
        "SELECT path, group_key FROM cortex_listed_files WHERE index_root_id = 'd1' ORDER BY path",
    );
    return Object.fromEntries(rows.map((row) => [row.path, row.group_key]));
}

async function columnsOfFiles(): Promise<Record<string, readonly string[] | null>> {
    const { rows } = await pool.query<{ path: string; columns: string[] | null }>(
        "SELECT path, columns FROM cortex_listed_files WHERE index_root_id = 'd1' ORDER BY path",
    );
    return Object.fromEntries(rows.map((row) => [row.path, row.columns]));
}

type StoredNote = { target: string; key: string; words: string | null; name: string | null; files: number | null; embedding: string | null };

async function groupNotes(): Promise<StoredNote[]> {
    const { rows } = await pool.query<StoredNote>(
        "SELECT target, key, words, name, files, embedding::text AS embedding FROM cortex_group_notes WHERE owner_id = 'd1' ORDER BY target, key",
    );
    return rows;
}

const groupKeys = async (): Promise<string[]> => (await groupNotes()).filter((note) => note.target === "group").map((note) => note.key);

/** The group note of a profile: with words and an embedding, or with neither for a `description` of `null`. */
function profileGroup(key: string, description: string | null, files = 2): NoteWrite<ProfileNote> {
    return {
        note: {
            target: "group",
            key,
            name: `name of ${key}`,
            pattern: `${key}/{}.csv`,
            files,
            note: description === null ? null : { description, kind: "result-table" },
            header: null,
        },
        embedding: description === null ? null : [1, 0, 0],
        textDigest: description === null ? null : `digest of ${key}`,
    };
}

function dimension(key: string): NoteWrite<ProfileNote> {
    return { note: { target: "dimension", key, name: key, seenIn: [] }, embedding: [1, 0, 0], textDigest: null };
}

async function replace(writes: readonly NoteWrite<ProfileNote>[], members: readonly Member[] = []): Promise<void> {
    const { generation } = (await replaceProfileNotes(pool, "d1", [writes]))._unsafeUnwrap();
    const grouped = members.flatMap(([path, key]) => (key === null ? [] : [{ path, key }]));
    (await setListedGroups(pool, "d1", grouped, generation))._unsafeUnwrap();
}

/** `pool`, which runs `act` one time before the first statement that holds `text`. */
function actingBefore(text: string, act: () => Promise<unknown>): Pool {
    let acted = false;
    const query = async (...args: Parameters<Pool["query"]>): Promise<unknown> => {
        // The JSON of a statement holds its text, for a text and for a config.
        if (!acted && JSON.stringify(args[0]).includes(text)) {
            acted = true;
            await act();
        }
        return pool.query(...args);
    };
    return Object.assign(new Pool(), { query, connect: () => pool.connect() });
}

const OPEN: FileSearchReach = {
    ownAnalysisId: null,
    analysisIds: [],
    indexRootIds: ["d1"],
    outputs: [],
    namesOnly: { analysisIds: [], indexRootIds: [] },
};
const PROTECTED: FileSearchReach = { ...OPEN, namesOnly: { analysisIds: [], indexRootIds: ["d1"] } };

async function search(text: string, reach: FileSearchReach = OPEN): Promise<readonly FileHit[]> {
    return (await searchFiles(pool, { reach, limit: 10, ...searchedText(text), vector: null }))._unsafeUnwrap().hits;
}

const entries = async (text: string, reach?: FileSearchReach): Promise<string[]> => (await search(text, reach)).map((hit) => hit.entry).sort();

describe("the save of the facts", () => {
    const FILES = ["raw/a.csv", "raw/b.csv", "counts.csv"];
    const ROWS = rowsOf(
        [
            ["raw/a.csv", "group/raw"],
            ["raw/b.csv", "group/raw"],
            ["counts.csv", null],
        ],
        { "counts.csv": ["gene", "dose"] },
    );

    beforeEach(async () => {
        await list(FILES);
    });

    it("writes the result, the columns, the group of each file, and a group note with no words and no embedding", async () => {
        expect(await refresh(ROWS)).toBe(true);

        expect(await read()).toMatchObject({ status: "completed", result: RESULT });
        expect(await columnsOfFiles()).toEqual({ "counts.csv": ["gene", "dose"], "raw/a.csv": null, "raw/b.csv": null });
        expect(await groupsOfFiles()).toEqual({ "counts.csv": null, "raw/a.csv": "group/raw", "raw/b.csv": "group/raw" });
        expect(await groupNotes()).toEqual([{ target: "group", key: "group/raw", words: null, name: "group/raw/{sample}.csv", files: 2, embedding: null }]);
        expect(await entries("dose")).toEqual(["counts.csv"]);
    });

    it("changes no row of a group at a second save with no change", async () => {
        await refresh(ROWS);
        const rowVersions = async (): Promise<{ version: string }[]> =>
            (
                await pool.query<{ version: string }>(
                    `SELECT xmin::text AS version FROM cortex_group_notes UNION ALL SELECT xmin::text FROM cortex_listed_files ORDER BY version`,
                )
            ).rows;
        const before = await rowVersions();

        expect(await refresh(ROWS)).toBe(true);

        expect(await rowVersions()).toEqual(before);
    });

    it("of the workflow that holds the row keeps its status, its workflow, its request flag, its start, and its last attempt", async () => {
        await claim("wf-1");
        await end("wf-1", { status: "failed", reason: "boom", failedListing: { digest: "earlier", listedAt: "2026-12-01 10:00:00+00" } });
        await claim("wf-2");
        await claim("wf-3");
        (await beginIndexRootProfile(pool, "d1", "wf-2"))._unsafeUnwrap();
        const before = await stored();
        expect(before).toMatchObject({ status: "running", workflow_id: "wf-2", requested: true, attempt_digest: "earlier", completed_at: null });

        expect(await save({ workflowId: "wf-2" }, ROWS)).toBe(true);

        expect(await stored()).toEqual({ ...before, result: RESULT });
        expect(await columnsOfFiles()).toMatchObject({ "counts.csv": ["gene", "dose"] });
        expect(await groupKeys()).toEqual(["group/raw"]);
    });

    /** No row and no search row changed. */
    async function wroteNothing(before: Record<string, unknown> | undefined): Promise<void> {
        expect(await stored()).toEqual(before);
        expect(await columnsOfFiles()).toEqual({ "counts.csv": null, "raw/a.csv": null, "raw/b.csv": null });
        expect(await groupsOfFiles()).toEqual({ "counts.csv": null, "raw/a.csv": null, "raw/b.csv": null });
        expect(await groupNotes()).toEqual([]);
    }

    it.each([
        ["another workflow holds the row", async () => claim("wf-1")],
        [
            "the attempt ended",
            async () => {
                await claim("wf-other");
                await complete("wf-other");
            },
        ],
    ])("writes nothing for a workflow when %s", async (_name, arrange) => {
        await arrange();
        const before = await stored();

        expect(await save({ workflowId: "wf-other" }, ROWS)).toBe(false);

        await wroteNothing(before);
    });

    it.each([
        ["a claim took the row", async () => claim("wf-1")],
        [
            "a profile ran and ended",
            async () => {
                await claim("wf-1");
                await complete("wf-1");
            },
        ],
        ["an empty completion came", async () => (await completeEmpty(pool, "d1", true))._unsafeUnwrap()],
    ])("writes nothing for a refresh when %s after its read", async (_name, change) => {
        const holder = await seenNow();
        await change();
        const before = await stored();

        expect(await save(holder, ROWS)).toBe(false);

        await wroteNothing(before);
    });

    it("makes no row after a removal, for a refresh and for a workflow", async () => {
        const holder = await seenNow();
        (await deleteIndexRootProfiles(pool, ["d1"]))._unsafeUnwrap();

        expect([await save(holder, ROWS), await save({ workflowId: "wf-1" }, ROWS)]).toEqual([false, false]);

        expect(await stored()).toBeUndefined();
        expect(await groupNotes()).toEqual([]);
    });

    describe("beside the words of a profile", () => {
        const ALL = ["raw/a.csv", "raw/b.csv", "raw/c.csv", "raw/d.csv", "raw/e.csv"];

        /** `a` and `b` in a described group, `d` in a group with no words, and a dimension. */
        beforeEach(async () => {
            await list(ALL);
            await replace(
                [profileGroup("group/described", "reads of the run"), profileGroup("group/bare", null, 1), dimension("dimension/site")],
                [
                    ["raw/a.csv", "group/described"],
                    ["raw/b.csv", "group/described"],
                    ["raw/d.csv", "group/bare"],
                ],
            );
        });

        it("never changes a note with words or its embedding, and a file of such a group keeps it", async () => {
            const described = (await groupNotes()).find((note) => note.key === "group/described");
            expect(described).toMatchObject({ words: "reads of the run", embedding: "[1,0,0]" });

            expect(
                await refresh(
                    rowsOf([
                        ["raw/a.csv", "group/new"],
                        ["raw/b.csv", null],
                        ["raw/c.csv", "group/described"],
                        ["raw/d.csv", null],
                        ["raw/e.csv", "group/new"],
                    ]),
                ),
            ).toBe(true);

            expect(await groupsOfFiles()).toEqual({
                "counts.csv": null,
                "raw/a.csv": "group/described",
                "raw/b.csv": "group/described",
                "raw/c.csv": "group/described",
                "raw/d.csv": null,
                "raw/e.csv": "group/new",
            });
            expect((await groupNotes()).find((note) => note.key === "group/described")).toEqual(described);
            expect(await groupKeys()).toEqual(["group/described", "group/new"]);
            expect((await groupNotes()).filter((note) => note.target === "dimension").map((note) => note.key)).toEqual(["dimension/site"]);
        });

        it("keeps a described group that no file names", async () => {
            (await deleteListedFiles(pool, "d1", ["raw/a.csv", "raw/b.csv"], []))._unsafeUnwrap();

            await refresh(rowsOf([["raw/c.csv", "group/new"]]));

            expect(await groupKeys()).toEqual(["group/described", "group/new"]);
        });

        it("keeps no group with no words that the facts no longer have, over many saves", async () => {
            for (const round of [1, 2, 3, 4, 5]) await refresh(rowsOf([["raw/e.csv", `group/round-${round}`]]));

            expect(await groupKeys()).toEqual(["group/described", "group/round-5"]);
        });
    });

    describe("beside a replace of a profile", () => {
        it("leaves no group with no words that the profile does not have after the replace of a completed profile", async () => {
            await refresh(ROWS);
            await claim("wf-1");

            await replace([profileGroup("group/kept", "the kept files")], [["counts.csv", "group/kept"]]);
            await complete("wf-1");

            expect(await groupKeys()).toEqual(["group/kept"]);
            expect(await groupsOfFiles()).toEqual({ "counts.csv": "group/kept", "raw/a.csv": null, "raw/b.csv": null });
        });

        it("writes nothing over a replace that starts during the save", async () => {
            const holder = await seenNow();
            const during = actingBefore("INSERT INTO cortex_group_notes", () => replace([profileGroup("group/raw", null, 9)], [["counts.csv", "group/raw"]]));

            await save(holder, ROWS, RESULT, during);

            expect(await groupNotes()).toMatchObject([{ key: "group/raw", name: "name of group/raw", files: 9 }]);
            expect(await groupsOfFiles()).toEqual({ "counts.csv": "group/raw", "raw/a.csv": null, "raw/b.csv": null });
        });

        it("gives way to a replace that runs at the same time", async () => {
            await claim("wf-1");
            async function* pages(): AsyncGenerator<NoteWrite<ProfileNote>[]> {
                yield [profileGroup("group/raw", null, 9), profileGroup("group/theirs", null, 7)];
                expect(await save({ workflowId: "wf-1" }, ROWS)).toBe(true);
                yield [profileGroup("group/kept", "the kept files")];
            }

            const { generation } = (await replaceProfileNotes(pool, "d1", pages()))._unsafeUnwrap();
            (await setListedGroups(pool, "d1", [{ path: "counts.csv", key: "group/kept" }], generation))._unsafeUnwrap();

            expect(await groupNotes()).toMatchObject([{ key: "group/kept" }, { key: "group/raw", files: 9 }, { key: "group/theirs", files: 7 }]);
            expect(await groupsOfFiles()).toEqual({ "counts.csv": "group/kept", "raw/a.csv": null, "raw/b.csv": null });
        });
    });

    it("writes the groups of a drive of more than one page, and clears them again", async () => {
        const many = Array.from({ length: 2500 }, (_, n) => `many/${String(n).padStart(4, "0")}.csv`);
        await list(many);
        const members = many.map((path, n): Member => [path, `group/${n % 3}`]);

        await refresh(rowsOf(members));
        const grouped = async (): Promise<number> =>
            (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_listed_files WHERE group_key IS NOT NULL")).rows[0]?.n ?? 0;
        expect(await grouped()).toBe(2500);
        expect(await groupKeys()).toEqual(["group/0", "group/1", "group/2"]);

        await refresh(NO_ROWS);

        expect([await grouped(), await groupKeys()]).toEqual([0, []]);
    });

    it("gives no column and no group of the facts of a protected drive in a search, and gives them again when it is open", async () => {
        await refresh(ROWS);
        const open = await search("csv");
        expect(open.map((hit) => hit.type).sort()).toEqual(["project-file", "project-file", "project-file", "project-file-group"]);
        expect(await entries("dose")).toEqual(["counts.csv"]);

        expect(await entries("dose", PROTECTED)).toEqual([]);
        const shut = await search("csv", PROTECTED);
        expect(shut.map((hit) => hit.type)).toEqual(["project-file", "project-file", "project-file"]);
        expect(JSON.stringify(shut)).not.toContain("dose");
        expect(JSON.stringify(shut)).not.toContain("group/raw");

        expect(await search("csv")).toEqual(open);
    });
});

describe("the words of the described groups", () => {
    const described = async (except: readonly string[] = []) => (await readDescribedGroups(pool, "d1", except))._unsafeUnwrap();

    it("gives the key, the name, and the note of each group of the drive that has words and that the call does not except", async () => {
        (await ensureIndexRootRow(pool, "other"))._unsafeUnwrap();
        (await replaceProfileNotes(pool, "other", [[profileGroup("group/elsewhere", "of another drive")]]))._unsafeUnwrap();
        (
            await replaceProfileNotes(pool, "d1", [
                [profileGroup("group/a", "words a"), profileGroup("group/b", "words b"), profileGroup("group/bare", null), dimension("dimension/site")],
            ])
        )._unsafeUnwrap();

        expect((await described()).map((group) => group.key)).toEqual(["group/a", "group/b"]);
        expect(await described(["group/a"])).toEqual([{ key: "group/b", name: "name of group/b", note: { description: "words b", kind: "result-table" } }]);
    });

    it("gives at most one page, the newest words first, then the key", async () => {
        const many = Array.from({ length: 1001 }, (_, n) => profileGroup(`group/g${String(n).padStart(4, "0")}`, `words ${n}`));
        (await replaceProfileNotes(pool, "d1", [many]))._unsafeUnwrap();
        (await replaceProfileNotes(pool, "d1", [[profileGroup("group/z-newest", "words of now")]], { keepsOlder: true }))._unsafeUnwrap();

        const groups = await described();

        expect(groups).toHaveLength(1000);
        expect(groups.slice(0, 2).map((group) => group.key)).toEqual(["group/z-newest", "group/g1000"]);
        expect(groups.at(-1)?.key).toBe("group/g0997");
    });
});

describe("whether the saved result covers a listing", () => {
    const covers = async (digest = DIGEST, outputFolders: readonly string[] = []): Promise<boolean> =>
        (await readFactsCover(pool, "d1", { digest, outputFolders }))._unsafeUnwrap();

    const comeBack = async (path: string): Promise<void> => {
        (await deleteListedFiles(pool, "d1", [path], []))._unsafeUnwrap();
        await list([path]);
    };

    const now = async (): Promise<string> => (await pool.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0]?.now ?? "";

    it("does not for no row, a pending row, and a running row", async () => {
        expect((await readFactsCover(pool, "none", { digest: DIGEST, outputFolders: [] }))._unsafeUnwrap()).toBe(false);
        expect(await covers()).toBe(false);
        await claim("wf-1");
        await save({ workflowId: "wf-1" }, NO_ROWS);
        expect(await covers()).toBe(false);
    });

    it("does after a save over the same digest, and not over another one", async () => {
        await list(["a.csv"]);
        await refresh(NO_ROWS);

        expect([await covers(), await covers("another")]).toEqual([true, false]);
    });

    it("does not after a described file went and came back, and does for a file of an output folder", async () => {
        await list(["a.csv", "out/x.csv"]);
        await refresh(NO_ROWS);

        await comeBack("out/x.csv");
        expect(await covers(DIGEST, ["out"])).toBe(true);
        await comeBack("a.csv");
        expect(await covers(DIGEST, ["out"])).toBe(false);

        await refresh(NO_ROWS);
        expect(await covers(DIGEST, ["out"])).toBe(true);
    });

    it("does not after a failed attempt whose file came back between the save of the facts and the end", async () => {
        await list(["a.csv"]);
        await claim("wf-1");
        const listedAt = await now();
        await save({ workflowId: "wf-1" }, NO_ROWS);
        await end("wf-1", { status: "failed", reason: "boom", failedListing: { digest: DIGEST, listedAt } });
        expect(await covers()).toBe(true);

        await claim("wf-2");
        const again = await now();
        await save({ workflowId: "wf-2" }, NO_ROWS);
        await comeBack("a.csv");
        await end("wf-2", { status: "failed", reason: "boom", failedListing: { digest: DIGEST, listedAt: again } });

        expect(await covers()).toBe(false);
    });
});

describe("a group with no words in a view with a protected drive", () => {
    const HEADER = "raw/a.csv";
    const WITH_HEADER: FactsSearchRows = {
        columns: [],
        groups: [{ key: "group/new", name: "new", pattern: "raw/{}.csv", files: 2, header: { path: HEADER, columns: ["patient_dose"] } }],
        members: [HEADER, "raw/b.csv"].map((path) => ({ path, key: "group/new" })),
        versions: new Map([[HEADER, "v1"]]),
    };
    const RESULT_WITH_HEADER = profileResult([
        groupItem("new", "raw/{}.csv", null, { header: { path: `/project/d1/${HEADER}`, fields: { patient_dose: 1 } } }),
    ]);

    /** `a` has a copy of its key in `d2`. */
    beforeEach(async () => {
        (await ensureIndexRootRow(pool, "d2"))._unsafeUnwrap();
        await list([HEADER, "raw/b.csv"]);
        await list(["copy.csv"], "d2", () => keyIn("d1", HEADER));
    });

    const view = (isProtected: boolean): FileSearchReach => ({
        ...OPEN,
        indexRootIds: ["d1", "d2"],
        namesOnly: { analysisIds: [], indexRootIds: isProtected ? ["d2"] : [] },
    });

    async function storedItems(isProtected: boolean): Promise<unknown> {
        (await setIndexRootProtected(pool, "d2", isProtected))._unsafeUnwrap();
        const viewRoots = [
            { indexRootId: "d1", protected: false },
            { indexRootId: "d2", protected: isProtected },
        ];
        return (await readBoundedIndexRootProfiles(pool, ["d1"], 1, viewRoots))._unsafeUnwrap()[0]?.result?.items;
    }

    describe("of a header file that is in the group", () => {
        beforeEach(async () => {
            await refresh(WITH_HEADER, RESULT_WITH_HEADER);
        });

        it("gives no column of the header of a protected file to a search, and gives it again when the drive is open", async () => {
            expect(await entries("patient_dose", view(true))).toEqual([]);
            expect(await entries("patient_dose", view(false))).toEqual(["group/new"]);
        });

        it("gives no header of a protected file in a stored result, and gives it again when the drive is open", async () => {
            expect(JSON.stringify(await storedItems(true))).not.toContain("patient_dose");
            expect(await storedItems(false)).toEqual(RESULT_WITH_HEADER.items);
        });

        it("shuts a group whose header file is not listed", async () => {
            (await deleteListedFiles(pool, "d1", [HEADER], []))._unsafeUnwrap();
            (await deleteListedFiles(pool, "d2", ["copy.csv"], []))._unsafeUnwrap();

            expect(await entries("patient_dose", view(true))).toEqual([]);
        });
    });

    describe("of a header file that keeps the group of its old words", () => {
        /** `a` is in a described group that is lost. */
        beforeEach(async () => {
            await replace([profileGroup("group/old", "the old words")], [[HEADER, "group/old"]]);
        });

        it("keeps the rights of that file on its columns, in a search and in a stored result", async () => {
            await refresh(WITH_HEADER, RESULT_WITH_HEADER);
            await list([HEADER], "d1", () => "d1:another");

            expect(await entries("patient_dose", view(true))).toEqual([]);
            expect(JSON.stringify(await storedItems(true))).not.toContain("patient_dose");
        });

        it.each(["refresh", "attempt"])("keeps no header of that file in the group note or in the result of a save of the %s", async (holder) => {
            if (holder === "attempt") {
                await claim("wf-1");
                await save({ workflowId: "wf-1" }, WITH_HEADER, RESULT_WITH_HEADER);
            } else await refresh(WITH_HEADER, RESULT_WITH_HEADER);

            const notes = await pool.query("SELECT header_path, header_columns FROM cortex_group_notes WHERE owner_id = 'd1' AND key = 'group/new'");
            expect(notes.rows).toEqual([{ header_path: null, header_columns: null }]);
            expect(JSON.stringify((await read())?.result)).not.toContain("patient_dose");
        });

        it("keeps no header of that file in a result whose group note has none", async () => {
            await refresh({ ...WITH_HEADER, groups: WITH_HEADER.groups.map((group) => ({ ...group, header: null })) }, RESULT_WITH_HEADER);

            expect(JSON.stringify((await read())?.result)).not.toContain("patient_dose");
        });
    });

    describe("of a header file whose version the save does not have", () => {
        it("keeps no header in the group note or in the result", async () => {
            await refresh({ ...WITH_HEADER, versions: new Map() }, RESULT_WITH_HEADER);

            const notes = await pool.query("SELECT header_path, header_columns FROM cortex_group_notes WHERE owner_id = 'd1' AND key = 'group/new'");
            expect(notes.rows).toEqual([{ header_path: null, header_columns: null }]);
            expect(JSON.stringify((await read())?.result)).not.toContain("patient_dose");
        });
    });

    describe("of a header file that another file replaces before its group is written", () => {
        it.each(["refresh", "attempt"])("gives no column of the old file after a save of the %s", async (holder) => {
            if (holder === "attempt") await claim("wf-1");
            const replacing = actingBefore("WITH wanted", () => list([HEADER], "d1", () => "d1:another", "v2"));

            await save(holder === "attempt" ? { workflowId: "wf-1" } : await seenNow(), WITH_HEADER, RESULT_WITH_HEADER, replacing);

            expect(await groupsOfFiles()).toEqual({ [HEADER]: "group/new", "raw/b.csv": "group/new" });
            expect(await entries("patient_dose", view(true))).toEqual([]);
            expect(JSON.stringify(await storedItems(true))).not.toContain("patient_dose");
        });
    });

    describe("of a header file that leaves before the first result", () => {
        it.each(["refresh", "attempt"])("gives no group for its column after a save of the %s", async (holder) => {
            if (holder === "attempt") await claim("wf-1");
            // The delete of the old groups comes after the files and the group notes, and before the result.
            const leaving = actingBefore("DELETE FROM cortex_group_notes", async () => {
                expect((await read())?.result).toBeNull();
                await list([HEADER], "d1", () => "d1:another");
            });

            await save(holder === "attempt" ? { workflowId: "wf-1" } : await seenNow(), WITH_HEADER, RESULT_WITH_HEADER, leaving);

            const notes = await pool.query("SELECT header_path FROM cortex_group_notes WHERE owner_id = 'd1' AND key = 'group/new'");
            expect(notes.rows).toEqual([{ header_path: HEADER }]);
            expect(await entries("patient_dose", view(true))).toEqual([]);
            expect(await entries("patient_dose", view(false))).toEqual(["group/new"]);
        });
    });
});

describe("the revision of a row", () => {
    const completedAt = (time: string): Promise<unknown> =>
        pool.query("UPDATE cortex_index_root_profiles SET completed_at = $1::timestamptz WHERE index_root_id = 'd1'", [time]);

    beforeEach(async () => {
        await claim("wf-1");
        await complete("wf-1");
    });

    it("of an older write in the same millisecond changes nothing, for the empty completion and for the save", async () => {
        await completedAt("2026-12-01 10:00:00.123100+00");
        const seen = await read();
        if (seen === undefined) throw new Error("no row to see");
        await completedAt("2026-12-01 10:00:00.123900+00");
        const before = await stored();

        const saved = await save({ seen, completeListing: true, describesAll: false }, NO_ROWS);
        const completion = await withTransaction(pool, "test.completeEmpty", (client) =>
            completeEmptyIndexRootProfile(client, "d1", { seen, keepsNotes: true, outputFolders: [] }),
        );

        expect({ saved, completion: completion._unsafeUnwrap() }).toEqual({ saved: false, completion: { kind: "held" } });
        expect(await stored()).toMatchObject({ completed_at: before?.completed_at, result: before?.result, status: "completed" });
    });

    it("has the same meaning for a session with another time zone", async () => {
        await completedAt("2026-12-01 10:00:00.123456+00");
        const client = await pool.connect();
        await client.query("SET TIME ZONE 'Asia/Kolkata'");
        const seen = (await readIndexRootProfiles(client, ["d1"]))._unsafeUnwrap()[0];
        await client.query("RESET TIME ZONE");
        client.release();
        if (seen === undefined) throw new Error("no row to see");

        expect(seen.revision).toBe("2026-12-01 15:30:00.123456+05:30");
        expect(await save({ seen, completeListing: true, describesAll: false }, NO_ROWS)).toBe(true);
    });
});

describe("two refreshes that save at the same time", () => {
    const rows = (name: string): FactsSearchRows =>
        rowsOf([
            ["a.csv", `group/${name}`],
            ["b.csv", `group/${name}`],
        ]);

    it("leaves the rows and the result of the save that began last", async () => {
        await list(["a.csv", "b.csv"]);
        const holder = await seenNow();
        const later = profileResult([fileItem("later.csv", null)]);
        const reached = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        // The second save waits before the transaction of its result until the first one ended.
        const second = Object.assign(new Pool(), {
            query: (...args: Parameters<Pool["query"]>) => pool.query(...args),
            connect: async () => {
                reached.resolve(undefined);
                await release.promise;
                return pool.connect();
            },
        });
        let other: Promise<boolean> | undefined;
        // The first save wrote its group notes, and not yet the group of its files.
        const first = actingBefore("WITH wanted", async () => {
            other = save(holder, rows("second"), later, second);
            await Promise.race([reached.promise, other]);
        });

        const firstSaved = await save(holder, rows("first"), RESULT, first);
        release.resolve(undefined);

        expect({
            saved: [firstSaved, await other],
            groups: await groupKeys(),
            files: await groupsOfFiles(),
            result: (await read())?.result,
        }).toEqual({ saved: [false, true], groups: ["group/second"], files: { "a.csv": "group/second", "b.csv": "group/second" }, result: later });
    });
});

describe("an empty completion with an old view of the row", () => {
    it("changes nothing when a profile ended after the refresh read the row", async () => {
        const seen = await read();
        if (seen === undefined) throw new Error("no row to see");
        await claim("wf-1");
        await replace([profileGroup("group/kept", "the words of the profile")]);
        await complete("wf-1");
        const before = await stored();

        const completion = await withTransaction(pool, "test.completeEmpty", (client) =>
            completeEmptyIndexRootProfile(client, "d1", { seen, keepsNotes: false, outputFolders: [] }),
        );

        expect(completion._unsafeUnwrap()).toEqual({ kind: "held" });
        expect(await stored()).toEqual(before);
        expect(await groupKeys()).toEqual(["group/kept"]);
    });
});

describe("the claims of an attempt that runs its step again", () => {
    it("counts the words that the workflow claimed, and not those of another one", async () => {
        await pool.query("INSERT INTO cortex_left_files (index_root_id, file_key, group_key, any_group, rewrite_id) VALUES ('d1', 'k', NULL, false, 'wf-1')");
        await claim("wf-0");
        await end("wf-0", { status: "failed", reason: "boom", failedListing: { digest: DIGEST, listedAt: "2026-12-01 10:00:00+00" } });

        const waits = async (workflowId: string): Promise<boolean | undefined> =>
            (await readAttemptState(pool, "d1", { digest: DIGEST, outputFolders: [], workflowId }))._unsafeUnwrap().last?.wordsWait;

        expect([await waits("wf-1"), await waits("wf-2")]).toEqual([true, false]);
        expect((await claimWaitingWords(pool, "d1", "wf-1"))._unsafeUnwrap()).not.toBeNull();
    });
});

describe("a save that has nothing left to describe", () => {
    /** A drive whose attempt covers `a.csv`, which then went and came back. */
    beforeEach(async () => {
        await list(["a.csv"]);
        await claim("wf-1");
        const listedAt = (await pool.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0]?.now ?? "";
        await save({ workflowId: "wf-1" }, NO_ROWS);
        await end("wf-1", { status: "completed", result: RESULT, attempt: { digest: DIGEST, listedAt, succeeded: true }, rewritten: false });
        (await deleteListedFiles(pool, "d1", ["a.csv"], []))._unsafeUnwrap();
        await list(["a.csv"]);
    });

    it.each([
        [true, true, false],
        [false, false, true],
    ])("with describesAll %p covers the files that came back: %p, and leaves them newer than the attempt: %p", async (describesAll, covered, newer) => {
        const seen = await read();
        if (seen === undefined) throw new Error("no row to see");

        expect(await save({ seen, completeListing: true, describesAll }, NO_ROWS)).toBe(true);

        const listing = { digest: DIGEST, outputFolders: [] };
        expect((await readFactsCover(pool, "d1", listing))._unsafeUnwrap()).toBe(covered);
        expect((await readAttemptState(pool, "d1", { ...listing, workflowId: "wf-2" }))._unsafeUnwrap().last?.hasNewerItem).toBe(newer);
    });
});
