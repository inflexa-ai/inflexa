/** The notes of a completed profile (project-file-index spec, "A note has one target and one owner" and the embedded text). */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { silentLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import { fileItem, groupItem, overview, profileResult } from "../../contracts/__fixtures__/data-profile.js";
import type { DataProfileVariationPlace } from "../../contracts/data-profile.js";
import { parquetWithColumns } from "../../input-scan/__fixtures__/parquet.js";
import { listTree } from "../../input-scan/scan.js";
import { presentAt } from "../../lib/present.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import type { Querier } from "../../state/db.js";
import { ensureIndexRootRow } from "../../state/index-root-profiles.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { ResolveProjectView } from "../../workspace/project-view.js";
import { memoryHost, memoryWorkspace } from "../../workspace/__fixtures__/read-access.js";
import { syncIndexRootItems } from "../index-root-items.js";
import { writeListedItems } from "../listed-items.js";
import { profileNotes, writeProfileNotes, type NotedProfile } from "../profile-notes.js";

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

function profileOf(result: Exclude<NotedProfile, "empty">["result"], members: Readonly<Record<string, readonly string[]>> = {}): NotedProfile {
    return { result, memberPaths: new Map(Object.entries(members)) };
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
        const items = [group, fileItem(`${ROOT}/meta/sheet.csv`, SHEET_NOTE), fileItem(`${ROOT}/meta/undescribed.csv`, null), unclassified];
        const { notes, groups } = profileNotes(profileOf(profileResult(items), { [group.id]: [`${ROOT}/cgm/subject_1.csv`] }), below, new Map());

        expect(notes.map(({ note }) => note)).toEqual([
            { target: "group", key: group.id, name: "readings", pattern: `${ROOT}/cgm/subject_{}.csv`, files: 3000, note: GROUP_NOTE, header: null },
            { target: "item", path: "meta/sheet.csv", note: SHEET_NOTE },
        ]);
        expect(groups).toEqual([{ path: "cgm/subject_1.csv", key: group.id }]);
    });

    it("embed the path, the kind, the format, the title, the words with the warning, and the columns of a table", () => {
        const path = `${ROOT}/meta/sheet.csv`;
        const columns = new Map([[path, { path: "meta/sheet.csv", version: "1", columns: ["subject", "arm"] }]]);
        const { notes } = profileNotes(profileOf(profileResult([fileItem(path, SHEET_NOTE)])), below, columns);
        expect(notes[0]?.text).toBe(
            "meta/sheet.csv | sample-sheet | csv | Arms of the subjects | The arm of each subject. Watch out: Subject 7 has two arms. | subject, arm",
        );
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

    it("leave out a path outside the root of the owner", () => {
        expect(profileNotes(profileOf(profileResult([fileItem("/project/other/x.csv", SHEET_NOTE)])), below, new Map()).notes).toEqual([]);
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

    async function write(indexRootId: string, embedding: EmbeddingProvider, querier: Querier = pool): Promise<void> {
        const resolveProjectView: ResolveProjectView = () =>
            Promise.resolve({ project: { indexRoots: [{ indexRootId, name: "d", root: { hostPath: "/unused" } }] }, output: null, siblings: [] });
        const workspaceFs = createWorkspaceFilesystem({ files: memoryHost(FILES).host, resolveProjectView });
        const root = `/project/${indexRootId}`;
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        (await syncIndexRootItems({ pool, workspaceFs, logger: silentLogger }, session(indexRootId), indexRootId))._unsafeUnwrap();
        const group = groupItem("tables", `${root}/t/t{}.csv`, GROUP_NOTE, { members: 40, files: 40 });
        const members = Array.from({ length: 40 }, (_, i) => `${root}/t/t${i}.csv`);
        await writeProfileNotes({
            keepsOlder: false,
            pool: querier,
            embedding,
            readAccess: workspaceFs.readAccess,
            owner: { kind: "index_root", indexRootId },
            root,
            session: session(indexRootId),
            profile: profileOf(profileResult([group, fileItem(`${root}/meta/sheet.csv`, SHEET_NOTE)]), { [group.id]: members }),
            logger: silentLogger,
        });
    }

    async function itemsOf(indexRootId: string): Promise<{ path: string; columns: string[] | null; group_key: string | null }[]> {
        const { rows } = await pool.query<{ path: string; columns: string[] | null; group_key: string | null }>(
            "SELECT path, columns, group_key FROM cortex_items WHERE owner_id = $1 ORDER BY path",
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
        const { rows } = await pool.query("SELECT header_path, header_columns FROM cortex_file_notes WHERE owner_id = 'd-columns' AND target = 'group'");
        expect(rows).toEqual([{ header_path: "t/t0.csv", header_columns: ["gene", "count"] }]);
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

    it("belongs to the analysis for the inputs of an analysis", async () => {
        const owner = { kind: "analysis", analysisId: "an-inputs", projectId: "p1" } as const;
        const path = "data/inputs/sheet.csv";
        const { fs } = memoryWorkspace({ [path]: "subject,arm\n1,a\n" });
        const own: AgentSession = { ...session("unused"), scope: owner };
        const listing = await listTree({ session: own, fs, root: "data/inputs" });
        (await writeListedItems({ pool, logger: silentLogger }, owner, "", listing))._unsafeUnwrap();

        await writeProfileNotes({
            keepsOlder: false,
            pool,
            embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [1, 0, 0])) },
            readAccess: fs.readAccess,
            owner,
            root: "",
            session: own,
            profile: profileOf(profileResult([fileItem(path, SHEET_NOTE)])),
            logger: silentLogger,
        });

        const { rows } = await pool.query(
            `SELECT i.path, i.origin, i.columns, n.words FROM cortex_items i JOIN cortex_file_notes n ON n.owner_id = i.owner_id AND n.key = i.path
             WHERE i.owner_id = 'an-inputs'`,
        );
        expect(rows).toEqual([{ path, origin: "listed", columns: ["subject", "arm"], words: SHEET_NOTE.description }]);
    });

    it("names the columns of a described Parquet table and of a group of them, and a broken one beside them has none", async () => {
        const owner = { kind: "analysis", analysisId: "an-parquet", projectId: "p1" } as const;
        const table = parquetWithColumns(["gene", "count"]);
        const { fs } = memoryWorkspace({
            "data/inputs/sheet.parquet": table,
            "data/inputs/broken.parquet": "gene,count\n",
            "data/inputs/t/t1.parquet": table,
            "data/inputs/t/t2.parquet": table,
        });
        const own: AgentSession = { ...session("unused"), scope: owner };
        const listing = await listTree({ session: own, fs, root: "data/inputs" });
        (await writeListedItems({ pool, logger: silentLogger }, owner, "", listing))._unsafeUnwrap();
        const group = groupItem("tables", "data/inputs/t/t{}.parquet", GROUP_NOTE, { members: 2, files: 2 });
        const embedded: string[] = [];

        await writeProfileNotes({
            keepsOlder: false,
            pool,
            embedding: {
                dimensions: 3,
                embed: (texts) => {
                    embedded.push(...texts);
                    return okAsync(texts.map(() => [1, 0, 0]));
                },
            },
            readAccess: fs.readAccess,
            owner,
            root: "",
            session: own,
            profile: profileOf(profileResult([group, fileItem("data/inputs/sheet.parquet", SHEET_NOTE), fileItem("data/inputs/broken.parquet", SHEET_NOTE)]), {
                [group.id]: ["data/inputs/t/t1.parquet", "data/inputs/t/t2.parquet"],
            }),
            logger: silentLogger,
        });

        expect((await itemsOf("an-parquet")).map(({ path, columns }) => [path, columns])).toEqual([
            ["data/inputs/broken.parquet", null],
            ["data/inputs/sheet.parquet", ["gene", "count"]],
            ["data/inputs/t/t1.parquet", ["gene", "count"]],
            ["data/inputs/t/t2.parquet", null],
        ]);
        expect(embedded.filter((text) => text.endsWith(" | gene, count"))).toHaveLength(2);
        const { rows } = await pool.query("SELECT header_path, header_columns FROM cortex_file_notes WHERE owner_id = 'an-parquet' AND target = 'group'");
        expect(rows).toEqual([{ header_path: "data/inputs/t/t1.parquet", header_columns: ["gene", "count"] }]);
    });

    it("lands with its words when the embedding fails", async () => {
        await write("d-down", { dimensions: 3, embed: () => errAsync({ type: "provider", message: "down", retryable: true }) });

        const { rows } = await pool.query<{ words: string; embedding: string | null }>(
            "SELECT words, embedding::text FROM cortex_file_notes WHERE owner_id = 'd-down' AND target = 'item'",
        );
        expect(presentAt(rows, 0, "the note")).toEqual({ words: SHEET_NOTE.description, embedding: null });
    });
});
