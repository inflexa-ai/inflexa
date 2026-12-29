/**
 * The rule of a protected drive over each reader of words (project-file-index spec): a file that a protected drive of the
 * view lists shows its name only. The read decides, thus the stored words show again when the drive is open again.
 *
 * `READERS` names each reader. A new read of the words, or a new caller of a read with no rule, fails the last tests until
 * it is there.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { okAsync } from "neverthrow";
import type { Pool } from "pg";

import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { fileItem, groupItem, overview, profileResult } from "../../contracts/__fixtures__/data-profile.js";
import { WITHHELD_SUMMARY, type DataProfileItem } from "../../contracts/data-profile.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { queryFileNotes, replaceProfileNotes, setListedGroups, upsertStepNotes } from "../../state/file-notes.js";
import { deleteListedFiles, upsertListedFiles, writeListedColumns } from "../../state/listed-files.js";
import { recordStoredFiles, upsertStepOutputs } from "../../state/outputs.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { createInspectDataProfileTool } from "../../tools/research/inspect-data-profile.js";
import { diskReads } from "../../workspace/__fixtures__/read-access.js";
import { searchReadableFiles } from "../../workspace/file-search.js";
import type { ProjectView } from "../../workspace/project-view.js";
import { createReadAccess } from "../../workspace/read-access.js";
import { completeProfileOfSource, endSourceProfile, startSourceProfile } from "../__fixtures__/session-profiles.js";
import { buildIndexRootProfilesOrientation } from "../data-profile-orientation.js";
import { readSessionProfiles } from "../session-profiles.js";

let pool: Pool;
let drop: () => Promise<void>;

const DE = "runs/r1/de/output/de.csv";
const SESSION = makeSession({ scope: { kind: "analysis", analysisId: "A", projectId: "P" } });

/** The drive `both` lists the file `raw/one.csv` of `d1` too, for example under another mount. */
function viewWith(protectedRoots: readonly string[]): ProjectView {
    const root = (indexRootId: string) => ({
        indexRootId,
        name: indexRootId,
        root: { hostPath: `/unused/${indexRootId}` },
        protected: protectedRoots.includes(indexRootId),
    });
    return {
        project: { indexRoots: [root("d1"), root("both")] },
        output: { indexRootId: "d1", folder: "out/A" },
        outputsProtected: protectedRoots.includes("d1"),
        siblings: [],
    };
}

const accessOf = (view: ProjectView) =>
    createReadAccess(
        diskReads({ resolveWorkspaceRoot: (id) => Promise.resolve(`/unused/${id}`), resolveProjectView: () => Promise.resolve(view), logger: silentLogger }),
    );

async function search(view: ProjectView, query: { readonly text: string; readonly vector?: readonly number[] }): Promise<string> {
    const { text, vector } = query;
    const deps = { pool, readAccess: accessOf(view) };
    const page = await searchReadableFiles(deps, SESSION, vector === undefined ? { text, limit: 50 } : { text, vector, minSimilarity: null, limit: 50 });
    return JSON.stringify(page._unsafeUnwrap().hits);
}

async function inspect(view: ProjectView, scope: "overview" | "items"): Promise<string> {
    const { ctx } = makeToolContext();
    const tool = createInspectDataProfileTool(pool, { view: () => okAsync(view) });
    return JSON.stringify((await tool.execute({ scope, indexRootId: "d1" }, { ...ctx, session: SESSION }))._unsafeUnwrap());
}

async function orientation(view: ProjectView): Promise<string> {
    const profiles = (await readSessionProfiles({ pool, viewOf: () => okAsync(view) }, SESSION, { fullResults: 4 }))._unsafeUnwrap();
    return buildIndexRootProfilesOrientation(profiles) ?? "";
}

/** What each reader gives of the drive `d1` and of the outputs of `A`. */
const READERS: Readonly<Record<string, (view: ProjectView) => Promise<string>>> = {
    "a search by words": (view) => search(view, { text: "csv" }),
    "a search by a word of a note": (view) => search(view, { text: "secret" }),
    "a search by meaning": (view) => search(view, { text: "zebra", vector: [1, 0, 0] }),
    "the notes of the outputs": async (view) => {
        const access = { indexRoots: view.project.indexRoots, output: view.output, outputsProtected: view.outputsProtected };
        return JSON.stringify([...(await queryFileNotes(pool, "A", [DE], access))._unsafeUnwrap()]);
    },
    "inspect_data_profile, the overview": (view) => inspect(view, "overview"),
    "inspect_data_profile, the items": (view) => inspect(view, "items"),
    "the orientation of the planner, of a step, and of the run agent": orientation,
};

beforeAll(async () => {
    const rig = await setupDbosForTests("word_readers");
    pool = rig.pool;
    drop = () => rig.drop();

    const root = "/project/d1";
    const note = (description: string) => ({
        title: `secret title of ${description}`,
        description: `secret words of ${description}`,
        kind: "result-table" as const,
    });
    const one: DataProfileItem = {
        ...fileItem(`${root}/raw/one.csv`, note("one"), { header: { path: `${root}/raw/one.csv`, fields: { columns: "secretcolumn" } } }),
        target: { kind: "file", path: `${root}/raw/one.csv`, fileKey: "k-one" },
    };
    const group = groupItem("secret-tables", `${root}/t/{}.csv`, { description: "secret words of a group", kind: "result-table" });
    const summary = overview({
        summary: "secret summary",
        varies: [{ name: "secret-arm", seenIn: [{ kind: "column", path: `${root}/raw/one.csv`, column: "secretcolumn", values: null }] }],
    });
    await completeProfileOfSource(pool, "d1", profileResult([group, one], { overview: summary }));
    await completeProfileOfSource(pool, "both", null);

    const listed = (path: string, fileKey: string) => ({
        kind: "file" as const,
        path,
        fileKey,
        sizeBytes: 1,
        version: "1",
        format: "csv",
        columns: null,
        modifiedAt: "2026-12-01T00:00:00.000Z",
    });
    (await upsertListedFiles(pool, "d1", [listed("raw/one.csv", "k-one"), listed("t/a.csv", "k-a"), listed("t/b.csv", "k-b")]))._unsafeUnwrap();
    (await writeListedColumns(pool, "d1", [{ path: "raw/one.csv", version: "1", columns: ["secretcolumn"] }]))._unsafeUnwrap();
    const write = <N>(written: N) => ({ note: written, embedding: [1, 0, 0], textDigest: null });
    const { generation } = (
        await replaceProfileNotes(pool, "d1", [
            [
                write({ target: "item", fileKey: "k-one", note: note("one") } as const),
                write({
                    target: "group",
                    key: "group/secret-tables",
                    name: "secret tables",
                    pattern: "t/{}.csv",
                    files: 2,
                    note: { description: "secret words of a group", kind: "result-table" },
                    header: { path: "t/a.csv", columns: ["secretcolumn"] },
                } as const),
                write({ target: "dimension", key: "dimension/secret-arm", name: "secret arm csv", seenIn: [] } as const),
            ],
        ])
    )._unsafeUnwrap();
    const inGroup = ["t/a.csv", "t/b.csv"].map((path) => ({ path, key: "group/secret-tables" }));
    (await setListedGroups(pool, "d1", inGroup, generation))._unsafeUnwrap();

    const origin = {
        by: "step",
        runId: "r1",
        stepId: "de",
        stepTitle: "secret step",
        role: "output",
        hash: "h",
        artifactType: "output",
        template: null,
        linkTarget: null,
    } as const;
    const output = { kind: "file" as const, path: DE, sizeBytes: 5, format: "csv", columns: ["secretcolumn"], origin };
    (await upsertStepOutputs(pool, { kind: "analysis", analysisId: "A", projectId: "P" }, [output]))._unsafeUnwrap();
    (await upsertStepNotes(pool, { analysisId: "A", projectId: "P" }, [write({ target: "item", path: DE, note: note("an output") } as const)]))._unsafeUnwrap();
    const place = { analysisId: "A", indexRootId: "d1", folder: "out/A" };
    (await recordStoredFiles(pool, place, [{ path: DE, version: "1", sizeBytes: 5, fileKey: "k-de" }]))._unsafeUnwrap();
});

afterAll(async () => {
    await drop();
});

describe("each reader of words asks the one rule", () => {
    it.each(Object.entries(READERS))("%s: words with an open drive, none with a protected one, and words again after it is open", async (_name, read) => {
        const open = await read(viewWith([]));
        expect(open).toContain("secret");

        expect(await read(viewWith(["d1"]))).not.toContain("secret");

        expect(await read(viewWith([]))).toBe(open);
    });

    it("the names of the files stay", async () => {
        const view = viewWith(["d1"]);

        expect(await search(view, { text: "csv" })).toContain("raw/one.csv");
        const items = await inspect(view, "items");
        for (const name of ["raw/one.csv", "t/{}.csv"]) expect(items).toContain(name);
        expect(items).toContain('"withheld":"protected_files"');
    });

    it("a file that a protected drive lists too: its own words and the overview are shut, and the words of the other files stay", async () => {
        (
            await upsertListedFiles(pool, "both", [
                {
                    kind: "file",
                    path: "mount/one.csv",
                    fileKey: "k-one",
                    sizeBytes: 1,
                    version: "1",
                    format: "csv",
                    columns: null,
                    modifiedAt: "2026-12-01T00:00:00.000Z",
                },
            ])
        )._unsafeUnwrap();
        const view = viewWith(["both"]);

        for (const [name, read] of Object.entries(READERS)) {
            const text = await read(view);
            for (const words of ["words of one", "title of one", "secret summary", "secret-arm"])
                expect({ name, words, isThere: text.includes(words) }).toEqual({ name, words, isThere: false });
        }
        expect(await inspect(view, "items")).toContain("secret words of a group");
        expect(await search(view, { text: "csv" })).toContain("secret words of a group");
    });

    it("the answer says why the summary is not there, and only then", async () => {
        const sentence = WITHHELD_SUMMARY;
        for (const protectedRoots of [["d1"], ["both"]]) {
            const view = viewWith(protectedRoots);
            expect(await inspect(view, "overview")).toContain('"withheld":"protected_files"');
            expect(await orientation(view)).toContain(sentence);
        }
        expect(await inspect(viewWith([]), "overview")).not.toContain("withheld");
        expect(await orientation(viewWith([]))).not.toContain(sentence);
    });

    it("the reason of a failed profile obeys the rule, with and without a stored result", async () => {
        const rowOf = async (view: ProjectView, fullResults: number) => {
            const rows = (await readSessionProfiles({ pool, viewOf: () => okAsync(view) }, SESSION, { fullResults, indexRootId: "d1" }))._unsafeUnwrap();
            return rows.map(({ status, error, withheld }) => ({ status, error, withheld }));
        };
        await startSourceProfile(pool, "d1", "wf-failed");
        await endSourceProfile(pool, "d1", "wf-failed", { status: "failed", reason: "secret reason", failedListing: null });

        for (const fullResults of [0, 1]) {
            for (const protectedRoots of [["d1"], ["both"]]) {
                const rows = await rowOf(viewWith(protectedRoots), fullResults);
                expect(rows.map(({ status, withheld }) => ({ status, withheld }))).toEqual([{ status: "failed", withheld: "protected_files" }]);
                expect(JSON.stringify(rows)).not.toContain("secret");
            }
            expect(await rowOf(viewWith([]), fullResults)).toEqual([{ status: "failed", error: "secret reason", withheld: null }]);
        }
    });
});

describe("a described file that no drive of the view lists any more", () => {
    it("shows its name only, with its own reason, and no drive is called protected", async () => {
        const view = viewWith([]);
        for (const [indexRootId, path] of [
            ["d1", "raw/one.csv"],
            ["both", "mount/one.csv"],
        ] as const)
            (await deleteListedFiles(pool, indexRootId, [path], []))._unsafeUnwrap();

        const items = await inspect(view, "items");
        expect(items).toContain("raw/one.csv");
        expect(items).not.toContain("secret words of one");
        expect(items).toContain('"withheld":"not_listed"');
        expect(items).not.toContain("protected_files");
        expect(await inspect(view, "overview")).not.toContain("withheld");
        expect(await orientation(view)).toContain("not in the drive any more");
    });
});

describe("no reader of words is outside the list", () => {
    const SRC = join(import.meta.dir, "..", "..");
    const NO_SOURCE = new Set(["test", "__fixtures__", "__tests__", "migrations"]);
    const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
        .filter((path) => path.endsWith(".ts") && !path.split("/").some((folder) => NO_SOURCE.has(folder)))
        .map((path) => ({ path, text: readFileSync(join(SRC, path), "utf8") }));
    const filesWith = (...parts: readonly string[]): string[] =>
        sources
            .filter(({ text }) => parts.some((part) => text.includes(part)))
            .map(({ path }) => path)
            .sort();
    const EXPORT = "export function ";
    const READ_VERBS = ["read", "query", "search", "find", "list", "load", "has", "get"];
    const readsOf = (path: string): string[] =>
        (sources.find((source) => source.path === path)?.text ?? "")
            .split("\n")
            .flatMap((line) => (line.startsWith(EXPORT) ? [line.slice(EXPORT.length, line.indexOf("("))] : []))
            .filter((name) => READ_VERBS.some((verb) => name.startsWith(verb)))
            .sort();
    const WORDS_TABLES = ["cortex_file_notes", "cortex_group_notes"].flatMap((table) => [`FROM ${table}`, `JOIN ${table}`]);

    it("only these modules name a table of words, and the ones that give words to a reader hold the rule", () => {
        expect(filesWith(...WORDS_TABLES)).toEqual([
            "state/file-notes.ts",
            "state/file-search.ts",
            "state/index-root-profiles.ts",
            "state/outputs.ts",
            "state/purge-analysis.ts",
            "state/unlisted-keys.ts",
            "state/word-rights.ts",
        ]);
        expect(filesWith("rightsSql(", "queryShutParts(")).toEqual([
            "state/file-notes.ts",
            "state/file-search.ts",
            "state/index-root-profiles.ts",
            "state/word-rights.ts",
        ]);
    });

    it("each read of these modules is known", () => {
        expect(readsOf("state/file-search.ts")).toEqual(["queryProjectAnalysisIds", "searchFiles"]);
        // Only a profile of the drive itself reads with the others: `readProfileWords` and `readDescribedGroups` for its replay, and
        // the digests with no text.
        expect(readsOf("state/file-notes.ts")).toEqual([
            "hasUnembeddedNote",
            "queryEmbeddedDigests",
            "queryFileNotes",
            "readDescribedGroups",
            "readProfileWords",
        ]);
        expect(readsOf("state/index-root-profiles.ts")).toEqual([
            "listIndexRootProfileIds",
            "queryUnreadIndexRoots",
            "readAttemptState",
            "readBoundedIndexRootProfiles",
            "readFactsCover",
            "readIndexRootProfiles",
            "readWaitingIndexRoots",
        ]);
    });

    it("only a writer of a profile calls a read with no rule", () => {
        expect(filesWith("readDescribedGroups(")).toEqual(["state/file-notes.ts", "tasks/profile-notes.ts"]);
        expect(filesWith("readWordsOnLostGroups(")).toEqual(["tasks/data-profile.ts", "tasks/profile-notes.ts"]);
        expect(filesWith("readProfileWords(", "readWordsOnFiles(")).toEqual([
            "state/file-notes.ts",
            "tasks/data-profile.ts",
            "tasks/index-root-facts.ts",
            "tasks/profile-notes.ts",
        ]);
        expect(filesWith("readIndexRootProfiles(")).toEqual(["state/index-root-profiles.ts", "tasks/data-profile.ts", "tasks/index-root-facts.ts"]);
    });
});
