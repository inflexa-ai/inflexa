/** The notes of a completed profile (project-file-index spec, "A note hangs on what it is about" and the embedded text). */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { silentLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import { fileItem, groupItem, overview, profileResult } from "../../contracts/__fixtures__/data-profile.js";
import type { DataProfileItem, DataProfileVariationPlace } from "../../contracts/data-profile.js";
import type { FileNote } from "../../contracts/file-notes.js";
import { parquetWithColumns } from "../../input-scan/__fixtures__/parquet.js";
import { presentAt } from "../../lib/present.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import type { Querier } from "../../state/db.js";
import { ensureIndexRootRow } from "../../state/index-root-profiles.js";
import { createWorkspaceFilesystem, type WorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { ResolveProjectView } from "../../workspace/project-view.js";
import type { FileKeyOutcome } from "../../workspace/read-access.js";
import { memoryHost, refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { syncIndexRootItems } from "../index-root-items.js";
import { profileWordsOf } from "../__fixtures__/profile-words.js";
import type { KeyedFile } from "../index-root-items.js";
import { prepareProfileNotes, profileNotes, withKeysOfNotedFiles, type NotedProfile } from "../profile-notes.js";
import { QUIET_LOOK } from "../__fixtures__/look-ports.js";

const ROOT = "/project/src1";
const GROUP_NOTE = { description: "The glucose readings of one subject at one visit.", kind: "measurements" } as const;
const SHEET_NOTE = {
    title: "Arms of the subjects",
    description: "The arm of each subject.",
    kind: "sample-sheet",
    watchOut: "Subject 7 has two arms.",
} as const;
const ARM: DataProfileVariationPlace = {
    kind: "column",
    path: `${ROOT}/meta/sheet.csv`,
    column: "arm",
    values: { distinct: 2, sample: ["metformin", "placebo"], wholeFile: true },
};

const below = (path: string): string | undefined => (path.startsWith(`${ROOT}/`) ? path.slice(ROOT.length + 1) : undefined);

/** A described file with the key of its path. */
const keyedItem = (path: string, note: FileNote) => {
    const item = fileItem(path, note);
    return { ...item, target: { kind: "file" as const, path, fileKey: `key of ${path}` } };
};

function profileOf(result: Exclude<NotedProfile, "empty">["result"], members: Readonly<Record<string, readonly string[]>> = {}): NotedProfile {
    return { result, memberPaths: new Map(Object.entries(members)), madeKeys: [] };
}

function dimensionsOf(...varies: { name: string; seenIn: DataProfileVariationPlace[] }[]) {
    return profileNotes(profileOf(profileResult([], { overview: overview({ varies }) })), below, new Map()).notes;
}

describe("the notes of a profile", () => {
    it("hold one note for a group, one for each described file, and none for the rest", () => {
        const unclassified = {
            ...fileItem(`${ROOT}/lost.txt`, null),
            id: "unclassified",
            target: { kind: "unclassified" as const, paths: [`${ROOT}/lost.txt`] },
        };
        const group = groupItem("readings", `${ROOT}/cgm/subject_{}.csv`, GROUP_NOTE, { members: 3000, files: 3000 });
        const items = [group, keyedItem(`${ROOT}/meta/sheet.csv`, SHEET_NOTE), fileItem(`${ROOT}/meta/undescribed.csv`, null), unclassified];
        const { notes, groups } = profileNotes(profileOf(profileResult(items), { [group.id]: [`${ROOT}/cgm/subject_1.csv`] }), below, new Map());

        expect(notes.map(({ note }) => note)).toEqual([
            { target: "group", key: group.id, name: "readings", pattern: `${ROOT}/cgm/subject_{}.csv`, files: 3000, note: GROUP_NOTE, header: null },
            { target: "item", fileKey: `key of ${ROOT}/meta/sheet.csv`, note: SHEET_NOTE },
        ]);
        expect(groups).toEqual([{ path: "cgm/subject_1.csv", key: group.id }]);
    });

    it("hold one group note for a folder that no metadata proves as a dataset, and one note on the item of a proven one", () => {
        const folder = `${ROOT}/slides`;
        const item = { ...fileItem(folder, SHEET_NOTE), id: `dataset/${folder}`, target: { kind: "dataset" as const, path: folder, fileKey: "k-slides" } };
        const members = [`${folder}/a.tif`, `${folder}/b.tif`];
        const unproven = profileNotes(profileOf(profileResult([item]), { [item.id]: members }), below, new Map());
        const proven = profileNotes(profileOf(profileResult([item]), { [item.id]: [folder] }), below, new Map());

        expect(unproven.notes.map(({ note }) => note)).toMatchObject([{ target: "group", key: "dataset/slides", name: SHEET_NOTE.title, note: SHEET_NOTE }]);
        expect(unproven.groups).toEqual(["slides/a.tif", "slides/b.tif"].map((path) => ({ path, key: "dataset/slides" })));
        expect(proven.notes.map(({ note }) => note)).toEqual([{ target: "item", fileKey: "k-slides", note: SHEET_NOTE }]);
        expect(proven.groups).toEqual([]);

        const long = `${ROOT}/${"d".repeat(250)}/`.concat(`${"e".repeat(250)}/`.repeat(3), "f".repeat(15));
        const longItem = { ...item, id: `dataset/${long}`, target: { kind: "dataset" as const, path: long, fileKey: null } };
        const tooLong = profileNotes(profileOf(profileResult([longItem]), { [longItem.id]: [`${long}/a`] }), below, new Map());
        expect(tooLong.groups).toEqual([]);
        expect(tooLong.notes.filter(({ note }) => note.target === "group")).toEqual([]);
    });

    it("embed the path, the kind, the format, the title, the words with the warning, and the columns of a table", () => {
        const path = `${ROOT}/meta/sheet.csv`;
        const columns = new Map([[path, { path: "meta/sheet.csv", version: "1", columns: ["subject", "arm"] }]]);
        const { notes } = profileNotes(profileOf(profileResult([keyedItem(path, SHEET_NOTE)])), below, columns);
        expect(notes[0]?.text).toBe(
            "meta/sheet.csv | sample-sheet | csv | Arms of the subjects | The arm of each subject. Watch out: Subject 7 has two arms. | subject, arm",
        );
    });

    it("leave out a described file with no key", () => {
        expect(profileNotes(profileOf(profileResult([fileItem(`${ROOT}/meta/sheet.csv`, SHEET_NOTE)])), below, new Map()).notes).toEqual([]);
    });

    it("hold no cell of a column that varies", () => {
        const [note] = dimensionsOf({ name: "arm", seenIn: [ARM] });
        expect(note?.text).toContain("2 values");
        expect(JSON.stringify(note)).not.toContain("metformin");
    });

    it("say that a count covers only the first rows", () => {
        const [note] = dimensionsOf({ name: "day", seenIn: [{ ...ARM, column: "day", values: { distinct: 7, sample: [], wholeFile: false } }] });
        expect(note?.text).toContain("7 values in the first rows");
    });

    it("give two variations whose names have one slug a key each", () => {
        const notes = dimensionsOf(...["Dose (mg)", "dose/mg"].map((name) => ({ name, seenIn: [ARM] })));
        expect(notes.map(({ note }) => (note.target === "dimension" ? note.key : null))).toEqual(["dimension/dose-mg", "dimension/dose-mg-2"]);
    });

    it("leave out a path outside the index root", () => {
        expect(profileNotes(profileOf(profileResult([keyedItem("/project/other/x.csv", SHEET_NOTE)])), below, new Map()).notes).toEqual([]);
    });
});

describe("the keys of the described files", () => {
    const SHEET = `${ROOT}/meta/sheet.csv`;
    const file = (path: string, fileKey: string | null = null): [string, KeyedFile] => [path, { fileKey, entryPath: path, version: `version of ${path}` }];
    /** The keys that a profile has after the host answered each question with `answerOf`. */
    async function keysAfter(answerOf: (path: string) => FileKeyOutcome, items: DataProfileItem[], files: ReadonlyMap<string, KeyedFile>) {
        const asked: string[] = [];
        const { result, madeKeys, isWhole } = await withKeysOfNotedFiles({
            readAccess: {
                ...refusingReadAccess,
                fileKeysOf: (_session, paths) => {
                    asked.push(...paths);
                    return okAsync(paths.map(answerOf));
                },
            },
            session: makeSession(),
            result: profileResult(items),
            files,
            logger: silentLogger,
        });
        const keys = result.items.map(({ target }) => (target.kind === "file" || target.kind === "dataset" ? target.fileKey : undefined));
        return { keys, madeKeys, isWhole, asked };
    }
    const made = (path: string): FileKeyOutcome => ({ status: "key", fileKey: `made for ${path}` });

    it("are made only for a described file with no key, and a dataset asks with the file that stands for it", async () => {
        const store = { ...fileItem(`${ROOT}/cells.zarr`, SHEET_NOTE), target: { kind: "dataset" as const, path: `${ROOT}/cells.zarr`, fileKey: null } };
        const items = [fileItem(SHEET, SHEET_NOTE), keyedItem(`${ROOT}/known.csv`, SHEET_NOTE), fileItem(`${ROOT}/undescribed.csv`, null), store];
        const files = new Map([
            ...[SHEET, `${ROOT}/known.csv`, `${ROOT}/undescribed.csv`].map((path) => file(path)),
            [`${ROOT}/cells.zarr`, { fileKey: null, entryPath: `${ROOT}/cells.zarr/zarr.json`, version: "version of the store" }] as const,
        ]);

        const { keys, madeKeys, isWhole, asked } = await keysAfter(made, items, files);

        expect(asked).toEqual([SHEET, `${ROOT}/cells.zarr/zarr.json`]);
        expect(keys).toEqual([`made for ${SHEET}`, `key of ${ROOT}/known.csv`, null, `made for ${ROOT}/cells.zarr/zarr.json`]);
        expect(madeKeys).toEqual([
            { path: SHEET, version: `version of ${SHEET}`, fileKey: `made for ${SHEET}` },
            { path: `${ROOT}/cells.zarr`, version: "version of the store", fileKey: `made for ${ROOT}/cells.zarr/zarr.json` },
        ]);
        expect(isWhole).toBe(true);
    });

    it.each<[FileKeyOutcome["status"], boolean]>([
        ["none", true],
        ["busy", false],
        ["out_of_scope", false],
    ])("an answer %s keeps the file with no key, and says whether a later attempt can help", async (status, isWhole) => {
        const answer: FileKeyOutcome = status === "key" ? { status, fileKey: "k" } : { status };
        expect(await keysAfter(() => answer, [fileItem(SHEET, SHEET_NOTE)], new Map([file(SHEET)]))).toMatchObject({ keys: [null], isWhole });
    });

    it("ask nothing for a folder that no metadata proves", async () => {
        const folder = { ...fileItem(`${ROOT}/slides`, SHEET_NOTE), target: { kind: "dataset" as const, path: `${ROOT}/slides`, fileKey: null } };
        expect(await keysAfter(made, [folder], new Map())).toEqual({ keys: [null], madeKeys: [], isWhole: true, asked: [] });
    });
});

describe("the write of the notes of a profile", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("profile-notes"));
    });
    afterAll(async () => {
        await drop();
    });

    const FILES = {
        ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`t/t${i}.csv`, "gene,count\nTP53,1\n"])),
        "meta/sheet.csv": "subject,arm\n1,a\n",
        "meta/other.csv": "a,b\n",
    };
    const session = (indexRootId: string): AgentSession => ({
        identity: { user: "u", org: "o" },
        scope: { kind: "index_root", indexRootId },
        provenance: { agentId: "t", callPath: ["t"] },
        auth: makeLocalAuth(),
    });

    const membersOf = (root: string): string[] => Array.from({ length: 40 }, (_, i) => `${root}/t/t${i}.csv`);

    function tablesAndSheet(root: string): NotedProfile {
        const group = groupItem("tables", `${root}/t/t{}.csv`, GROUP_NOTE, { members: 40, files: 40 });
        return profileOf(profileResult([group, keyedItem(`${root}/meta/sheet.csv`, SHEET_NOTE)]), { [group.id]: membersOf(root) });
    }

    /** Write the items of the files, and give the workspace that holds them. */
    async function syncItems(indexRootId: string, files: Readonly<Record<string, string | Uint8Array>> = FILES): Promise<WorkspaceFilesystem> {
        const resolveProjectView: ResolveProjectView = () =>
            Promise.resolve({
                project: { indexRoots: [{ indexRootId, name: "d", root: { hostPath: "/unused" }, protected: false }] },
                output: null,
                outputsProtected: false,
                siblings: [],
            });
        const workspaceFs = createWorkspaceFilesystem({
            files: memoryHost(files, {}, Object.fromEntries(Object.keys(files).map((path) => [path, `key of /project/${indexRootId}/${path}`]))).host,
            resolveProjectView,
        });
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        (await syncIndexRootItems({ ...QUIET_LOOK, pool, workspaceFs, logger: silentLogger }, session(indexRootId), indexRootId))._unsafeUnwrap();
        return workspaceFs;
    }

    async function write(
        indexRootId: string,
        embedding: EmbeddingProvider,
        querier: Querier = pool,
        profileUnder: (root: string) => NotedProfile = tablesAndSheet,
        keepsOlder = false,
    ): Promise<boolean> {
        const workspaceFs = await syncItems(indexRootId);
        const root = `/project/${indexRootId}`;
        const land = await prepareProfileNotes({
            keepsOlder,
            outputFolders: [],
            pool: querier,
            embedding,
            readAccess: workspaceFs.readAccess,
            indexRootId,
            session: session(indexRootId),
            profile: profileUnder(root),
            logger: silentLogger,
        });
        return (await land(querier)).unwrapOr(false);
    }

    /** The read of the digests of the words on the listed files, the last read before a replace. */
    const readsDigests = (text: string): boolean => text.startsWith("SELECT l.path, l.file_key, n.text_digest");

    async function itemsOf(indexRootId: string): Promise<{ path: string; columns: string[] | null; group_key: string | null }[]> {
        const { rows } = await pool.query<{ path: string; columns: string[] | null; group_key: string | null }>(
            "SELECT path, columns, group_key FROM cortex_listed_files WHERE index_root_id = $1 ORDER BY path",
            [indexRootId],
        );
        return rows;
    }

    it("reads the header of one file of a group and of each described table, and names the group of each member", async () => {
        await write("d-columns", { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [1, 0, 0])) });

        const items = await itemsOf("d-columns");
        expect(items.filter((item) => item.group_key === "group/tables")).toHaveLength(40);
        expect(items.filter((item) => item.columns !== null).map((item) => [item.path, item.columns])).toEqual([
            ["meta/sheet.csv", ["subject", "arm"]],
            ["t/t0.csv", ["gene", "count"]],
        ]);
        const { rows } = await pool.query("SELECT header_path, header_columns FROM cortex_group_notes WHERE index_root_id = 'd-columns'");
        expect(rows).toEqual([{ header_path: "t/t0.csv", header_columns: ["gene", "count"] }]);
    });

    it("keeps the note of a folder that no metadata proves, and a described file with no key is no failure", async () => {
        const embedding: EmbeddingProvider = { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [1, 0, 0])) };
        const profileUnder = (root: string): NotedProfile => {
            const folder = {
                ...fileItem(`${root}/t`, SHEET_NOTE),
                id: `dataset/${root}/t`,
                target: { kind: "dataset" as const, path: `${root}/t`, fileKey: null },
            };
            return profileOf(profileResult([folder, fileItem(`${root}/no-key.csv`, SHEET_NOTE)]), { [folder.id]: membersOf(root) });
        };

        expect(await write("d-folder", embedding, pool, profileUnder)).toBe(true);

        expect(await profileWordsOf(pool, "d-folder")).toMatchObject([{ target: "group", key: "dataset/t", name: SHEET_NOTE.title, embedded: true }]);
        expect((await itemsOf("d-folder")).filter((item) => item.group_key === "dataset/t")).toHaveLength(40);
    });

    it("counts no failed embedding of a described file with no key", async () => {
        const lost = { ...SHEET_NOTE, description: "A file with no key." };
        const embedding: EmbeddingProvider = {
            dimensions: 3,
            embed: (texts) =>
                texts.some((text) => text.includes(lost.description))
                    ? errAsync({ type: "provider", retryable: false, message: "refused" })
                    : okAsync(texts.map(() => [1, 0, 0])),
        };
        const profileUnder = (root: string): NotedProfile =>
            profileOf(profileResult([keyedItem(`${root}/meta/sheet.csv`, SHEET_NOTE), fileItem(`${root}/no-key.csv`, lost)]), {});

        expect(await write("d-refused", embedding, pool, profileUnder)).toBe(true);
        expect(await profileWordsOf(pool, "d-refused")).toMatchObject([{ key: "meta/sheet.csv", embedded: true }]);
    });

    it("reports a failure when the words of a file go after the read of their digest, and the next write embeds its note", async () => {
        const embedding: EmbeddingProvider = { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [1, 0, 0])) };
        const sheetOnly = (root: string): NotedProfile => profileOf(profileResult([keyedItem(`${root}/meta/sheet.csv`, SHEET_NOTE)]), {});
        const embedded = async (): Promise<unknown> =>
            (await profileWordsOf(pool, "d-stale")).map(({ key, embedded: isEmbedded }) => ({ key, embedded: isEmbedded }));
        expect(await write("d-stale", embedding, pool, sheetOnly)).toBe(true);
        const replacing: Querier = {
            query: async (...args) => {
                const result = await pool.query(...args);
                const text = typeof args[0] === "string" ? args[0] : args[0].text;
                if (readsDigests(text)) await pool.query("DELETE FROM cortex_file_notes WHERE index_root_id = 'd-stale'");
                return result;
            },
        };

        expect(await write("d-stale", embedding, replacing, sheetOnly)).toBe(false);
        expect(await embedded()).toEqual([{ key: "meta/sheet.csv", embedded: false }]);

        expect(await write("d-stale", embedding, pool, sheetOnly)).toBe(true);
        expect(await embedded()).toEqual([{ key: "meta/sheet.csv", embedded: true }]);
    });

    it("counts no failed embedding of an older note that the write keeps and does not hold", async () => {
        const refusing: EmbeddingProvider = { dimensions: 3, embed: () => errAsync({ type: "provider", retryable: false, message: "refused" }) };
        const embedding: EmbeddingProvider = { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [1, 0, 0])) };
        const only =
            (path: string) =>
            (root: string): NotedProfile =>
                profileOf(profileResult([keyedItem(`${root}/${path}`, SHEET_NOTE)]), {});
        expect(await write("d-older", refusing, pool, only("meta/sheet.csv"), true)).toBe(false);

        expect(await write("d-older", embedding, pool, only("meta/other.csv"), true)).toBe(true);

        expect(await profileWordsOf(pool, "d-older")).toMatchObject([
            { key: "meta/other.csv", embedded: true },
            { key: "meta/sheet.csv", embedded: false },
        ]);
    });

    it("embeds each text again when the stored digests do not read", async () => {
        let requests = 0;
        const embedding: EmbeddingProvider = {
            dimensions: 3,
            embed: (texts) => {
                requests += 1;
                return okAsync(texts.map(() => [1, 0, 0]));
            },
        };
        const failing: Querier = {
            query: (...args) => {
                const text = typeof args[0] === "string" ? args[0] : args[0].text;
                return readsDigests(text) ? Promise.reject(new Error("the database is down")) : pool.query(...args);
            },
        };

        await write("d-digests", embedding);
        const { length: stored } = await profileWordsOf(pool, "d-digests");
        requests = 0;

        expect(await write("d-digests", embedding, failing)).toBe(true);
        expect(requests).toBe(1);
        expect(await profileWordsOf(pool, "d-digests")).toHaveLength(stored);

        // An index root with no file has no text, thus its old notes go also now.
        await write("d-digests", embedding);
        expect(await write("d-digests", embedding, failing, () => "empty")).toBe(true);
        expect(await profileWordsOf(pool, "d-digests")).toEqual([]);
    });

    it("names no group when the replace of the notes fails", async () => {
        // The start of a replace is the one statement that takes a generation.
        const failing: Querier = {
            query: (...args) => {
                const text = typeof args[0] === "string" ? args[0] : args[0].text;
                return text.includes("nextval('cortex_notes_generation')") ? Promise.reject(new Error("the database is down")) : pool.query(...args);
            },
        };

        await write("d-failed", { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [1, 0, 0])) }, failing);

        expect((await itemsOf("d-failed")).filter((item) => item.group_key !== null)).toEqual([]);
    });

    it("names the columns of a described Parquet table and of a group of them, and a broken one beside them has none", async () => {
        const table = parquetWithColumns(["gene", "count"]);
        const files = { "sheet.parquet": table, "broken.parquet": "gene,count\n", "t/t1.parquet": table, "t/t2.parquet": table };
        const root = "/project/d-parquet";
        const workspaceFs = await syncItems("d-parquet", files);
        const group = groupItem("tables", `${root}/t/t{}.parquet`, GROUP_NOTE, { members: 2, files: 2 });
        const embedded: string[] = [];

        const land = await prepareProfileNotes({
            keepsOlder: false,
            outputFolders: [],
            pool,
            embedding: {
                dimensions: 3,
                embed: (texts) => {
                    embedded.push(...texts);
                    return okAsync(texts.map(() => [1, 0, 0]));
                },
            },
            readAccess: workspaceFs.readAccess,
            indexRootId: "d-parquet",
            session: session("d-parquet"),
            profile: profileOf(profileResult([group, keyedItem(`${root}/sheet.parquet`, SHEET_NOTE), keyedItem(`${root}/broken.parquet`, SHEET_NOTE)]), {
                [group.id]: [`${root}/t/t1.parquet`, `${root}/t/t2.parquet`],
            }),
            logger: silentLogger,
        });
        (await land(pool))._unsafeUnwrap();

        expect((await itemsOf("d-parquet")).map(({ path, columns }) => [path, columns])).toEqual([
            ["broken.parquet", null],
            ["sheet.parquet", ["gene", "count"]],
            ["t/t1.parquet", ["gene", "count"]],
            ["t/t2.parquet", null],
        ]);
        expect(embedded.filter((text) => text.endsWith(" | gene, count"))).toHaveLength(2);
        const { rows } = await pool.query("SELECT header_path, header_columns FROM cortex_group_notes WHERE index_root_id = 'd-parquet'");
        expect(rows).toEqual([{ header_path: "t/t1.parquet", header_columns: ["gene", "count"] }]);
    });

    it("lands with its words when the embedding fails", async () => {
        await write("d-down", { dimensions: 3, embed: () => errAsync({ type: "provider", message: "down", retryable: true }) });

        const { rows } = await pool.query<{ words: string; embedding: string | null }>(
            "SELECT words, embedding::text FROM cortex_file_notes WHERE index_root_id = 'd-down'",
        );
        expect(presentAt(rows, 0, "the note")).toEqual({ words: SHEET_NOTE.description, embedding: null });
    });
});
