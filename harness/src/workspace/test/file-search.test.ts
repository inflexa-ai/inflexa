/** `searchReadableFiles` over the database, with the scope of an analysis and of a project, for a host that calls no model. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { errAsync } from "neverthrow";
import type { Pool } from "pg";

import { searchReadableFiles, type ReadableFileHit, type ReadableFilePage, type ReadableFileQuery } from "@inflexa-ai/harness";

import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import type { ReadScope } from "../../auth/types.js";
import type { Logger } from "../../lib/logger.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import type { Querier } from "../../state/db.js";
import { upsertNotes } from "../../state/file-notes.js";
import { upsertListedItems } from "../../state/listed-files.js";
import { copyOutputColumns, recordStoredFiles, upsertStepOutputs } from "../../state/outputs.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { createWorkspaceSearchTool } from "../../tools/workspace/workspace-search.js";
import { diskReads } from "../__fixtures__/read-access.js";
import { EMPTY_PROJECT_VIEW, type ProjectSibling, type ReaderSession, type ResolveProjectView } from "../project-view.js";
import { createReadAccess, type ReadAccess } from "../read-access.js";

const DE = "runs/r1/de/output/de.csv";
const IN_PROJECT: ReadScope = { kind: "project", projectId: "P" };
const IN_DRIVE: ReadScope = { kind: "index_root", indexRootId: "d1" };
const IN_ANALYSIS: ReadScope = { kind: "analysis", analysisId: "A", projectId: "P" };

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    const rig = await setupDbosForTests("readable-files");
    pool = rig.pool;
    drop = () => rig.drop();
    await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('d1', 'pending')");
});

afterEach(async () => {
    await drop();
});

/**
 * The analyses that the host lets the person read, and whether it lets them read the drive `d1`, open or protected. The view lists each of
 * `analyses`, and names one of `unlisted` only when an ask names it.
 */
type Rights = { readonly analyses: readonly string[]; readonly unlisted?: readonly string[]; readonly drive?: boolean | "protected" };

const siblingOf = (analysisId: string): ProjectSibling => ({
    analysisId,
    name: `Analysis ${analysisId}`,
    output: { indexRootId: "d1", folder: `out/${analysisId}` },
    outputsProtected: false,
});

function portOf({ analyses, unlisted = [], drive = false }: Rights): ResolveProjectView {
    return ({ scope }, ask) => {
        const ownId = scope.kind === "analysis" ? scope.analysisId : undefined;
        const named = [...analyses, ...(ask?.analysisIds ?? []).filter((id) => unlisted.includes(id))].filter((id) => id !== ownId);
        const placeOf = (id: string) => (drive === false ? null : siblingOf(id).output);
        return Promise.resolve({
            project: {
                indexRoots:
                    drive === false ? [] : [{ indexRootId: "d1", name: "Drive", root: { hostPath: "/index-roots/d1" }, protected: drive === "protected" }],
            },
            output: ownId === undefined ? null : placeOf(ownId),
            outputsProtected: false,
            siblings: [...new Set(named)].map((id) => ({ ...siblingOf(id), output: placeOf(id) })),
        });
    };
}

function accessOver(resolveProjectView: ResolveProjectView): ReadAccess {
    return createReadAccess(diskReads({ resolveWorkspaceRoot: (id) => Promise.resolve(`/roots/${id}`), resolveProjectView, logger: silentLogger }));
}

/** The session of a person: it names no agent. */
function sessionOf(scope: ReadScope): ReaderSession {
    const { identity, auth } = makeSession();
    return { identity, auth, scope };
}

const accessOf = (rights: Rights): ReadAccess => accessOver(portOf(rights));

async function read(rights: Rights, query: ReadableFileQuery, scope = IN_PROJECT): Promise<ReadableFilePage> {
    return (await searchReadableFiles({ pool, readAccess: accessOf(rights) }, sessionOf(scope), query))._unsafeUnwrap();
}

/** Each page to the last one. `maxPages` ends a read whose cursor does not advance. */
async function pagesOf(rights: Rights, query: { text: string; limit: number }, maxPages = 20, scope = IN_PROJECT): Promise<ReadableFilePage[]> {
    const pages: ReadableFilePage[] = [];
    let cursor: string | undefined;
    do {
        const page = await read(rights, { ...query, cursor }, scope);
        pages.push(page);
        cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined && pages.length < maxPages);
    return pages;
}

const pathsOf = (hits: readonly ReadableFileHit[]): string[] => hits.map(({ target }) => target.canonical);

async function output(analysisId: string, path = DE, columns: readonly string[] | null = ["gene", "padj"], embedding = [1, 0, 0]): Promise<void> {
    const owner = { kind: "analysis", analysisId, projectId: "P" } as const;
    const origin = {
        by: "step",
        runId: "r1",
        stepId: "de",
        stepTitle: "DE",
        role: "output",
        hash: "sha256:h",
        artifactType: "output",
        template: null,
        linkTarget: null,
    } as const;
    (await upsertStepOutputs(pool, owner, [{ path, sizeBytes: 10, format: "csv", columns, kind: "file", origin }]))._unsafeUnwrap();
    const note = { target: "item", path, note: { description: "Treated against control", kind: "result-table" } } as const;
    (await upsertNotes(pool, owner, [{ note, embedding, textDigest: null }]))._unsafeUnwrap();
}

async function driveFile(path: string): Promise<void> {
    const file = {
        kind: "file",
        path,
        sizeBytes: 10,
        format: "csv",
        columns: null,
        version: "v1",
        modifiedAt: "2026-12-01T00:00:00.000Z",
        fileKey: null,
    } as const;
    (await upsertListedItems(pool, { kind: "index_root", indexRootId: "d1" }, [file]))._unsafeUnwrap();
}

/** An output, and its stored copy in the drive with the columns that a sync gives it. */
async function storedOutput(analysisId: string): Promise<void> {
    const place = { analysisId, indexRootId: "d1", folder: `out/${analysisId}` };
    await output(analysisId);
    (await recordStoredFiles(pool, place, [{ path: DE, sizeBytes: 10, version: "v1", fileKey: null }]))._unsafeUnwrap();
    await driveFile(`${place.folder}/${DE}`);
    (await copyOutputColumns(pool, "d1", [place]))._unsafeUnwrap();
}

describe("an agent and a person search through one function", () => {
    it("The tool and a host get the same hits", async () => {
        await storedOutput("A");
        await output("B");
        await driveFile("meta/padj.csv");
        const readAccess = accessOf({ analyses: ["A", "B"], drive: true });
        const down: EmbeddingProvider = { dimensions: 3, embed: () => errAsync({ type: "provider", retryable: true, message: "down" }) };
        const context = { ...makeToolContext().ctx, session: makeSession({ scope: { kind: "analysis", analysisId: "A", projectId: "P" } }) };

        const ofTool = (await createWorkspaceSearchTool(pool, down, readAccess).execute({ query: "padj", limit: 8 }, context))._unsafeUnwrap().results;
        const ofHost = await read({ analyses: ["A", "B"], drive: true }, { text: "padj", limit: 8 }, IN_ANALYSIS);

        expect(pathsOf(ofHost.hits)).toEqual(["/project/d1/meta/padj.csv", `/A/${DE}`, `/B/${DE}`]);
        expect(ofTool.map((hit) => hit.path)).toEqual(pathsOf(ofHost.hits));
    });

    it("A person searches a project with no analysis open", async () => {
        await output("A");
        await output("B");

        const { hits } = await read({ analyses: ["A", "B"] }, { text: "padj", limit: 8 });

        expect(hits.map(({ hit, target }) => [hit.owner, hit.entry, target.fromAnalysis])).toEqual([
            [{ kind: "analysis", analysisId: "A" }, DE, { analysisId: "A", name: "Analysis A" }],
            [{ kind: "analysis", analysisId: "B" }, DE, { analysisId: "B", name: "Analysis B" }],
        ]);
    });

    it("The view fails", async () => {
        await output("A");
        const readAccess = accessOver(() => Promise.reject(new Error("down")));

        const failed = await searchReadableFiles({ pool, readAccess }, sessionOf(IN_PROJECT), { text: "padj", limit: 8 });

        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "fileSearch.view" });
    });

    it("The decision of the hits fails", async () => {
        await output("A");
        const access = accessOf({ analyses: ["A"] });
        const decide = () => errAsync({ type: "read_failed", op: "test.decide", cause: new Error("down") } as const);
        const readAccess: Pick<ReadAccess, "reader"> = { reader: (session, ids) => access.reader(session, ids).map(({ view }) => ({ view, decide })) };

        const failed = await searchReadableFiles({ pool, readAccess }, sessionOf(IN_PROJECT), { text: "padj", limit: 8 });

        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "test.decide" });
    });

    it("A session of an index root finds only the files of its index root", async () => {
        await output("A");
        await driveFile("meta/padj_1.csv");
        await driveFile("meta/padj_2.csv");

        const page = await read({ analyses: ["A"], drive: true }, { text: "padj", limit: 1 }, IN_DRIVE);

        expect(pathsOf(page.hits)).toEqual(["/project/d1/meta/padj_1.csv"]);
        expect(page.nextCursor).not.toBeNull();
    });

    it("A session of an index root that its view does not hold gets no hit and no cursor", async () => {
        await driveFile("meta/padj_1.csv");
        await driveFile("meta/padj_2.csv");

        const page = await read({ analyses: [] }, { text: "padj", limit: 1 }, IN_DRIVE);

        expect(page).toEqual({ hits: [], unread: [], namesOnly: [], nextCursor: null });
    });

    describe("a project with many analyses", () => {
        async function analyses(count: number): Promise<string[]> {
            const ids = Array.from({ length: count }, (_, index) => `U${String(index).padStart(4, "0")}`);
            await pool.query("INSERT INTO cortex_analysis_projects (analysis_id, project_id) SELECT unnest($1::text[]), 'P'", [ids]);
            return ids;
        }

        /** The sizes of the asks of a search, in order. 0 is the view with no ask. Each ask after `failAfter` calls fails. */
        async function asksOf(unlisted: readonly string[], failAfter = Number.POSITIVE_INFINITY) {
            const port = portOf({ analyses: [], unlisted });
            const asks: number[] = [];
            const readAccess = accessOver((session, ask) => {
                asks.push(ask?.analysisIds.length ?? 0);
                return asks.length > failAfter ? Promise.reject(new Error("down")) : port(session, ask);
            });
            const page = await searchReadableFiles({ pool, readAccess }, sessionOf(IN_PROJECT), { text: "padj", limit: 1 });
            return { asks, page };
        }

        it("asks one time for each analysis, at most 50 in one ask, and finds the file of the last one", async () => {
            const ids = await analyses(2_000);
            await output("U1999");

            const { asks, page } = await asksOf(ids);

            expect(asks).toEqual([0, ...Array.from({ length: 40 }, () => 50)]);
            expect(pathsOf(page._unsafeUnwrap().hits)).toEqual([`/U1999/${DE}`]);
        });

        it("refuses a project past the limit, with no call of the port", async () => {
            const { asks, page } = await asksOf(await analyses(2_001));

            expect(asks).toEqual([]);
            expect(page._unsafeUnwrapErr()).toEqual({
                type: "too_many_analyses",
                limit: 2_000,
                message: "the project has more than 2000 analyses, the limit of a search",
            });
        });

        it("starts no more ask after one fails", async () => {
            const { asks, page } = await asksOf(await analyses(2_000), 1);

            expect(asks.length).toBeLessThanOrEqual(5);
            expect(page._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "fileSearch.view" });
        });
    });

    it("decides the hits from the answer that gave the reach, thus a right that ends during a search moves no cursor", async () => {
        for (const name of ["padj_1", "padj_2"]) await output("B", `runs/r1/de/output/${name}.csv`, null);
        let asks = 0;
        // The first ask names B, and each later one does not.
        const readAccess = accessOver((_session, ask) => {
            const siblings = ask !== undefined && asks++ === 0 ? [siblingOf("B")] : [];
            return Promise.resolve({ project: { indexRoots: [] }, output: null, outputsProtected: false, siblings });
        });

        const page = (await searchReadableFiles({ pool, readAccess }, sessionOf(IN_PROJECT), { text: "padj", limit: 1 }))._unsafeUnwrap();

        expect(pathsOf(page.hits)).toEqual(["/B/runs/r1/de/output/padj_1.csv"]);
        expect(page.nextCursor).toBe(Buffer.from("0:analysis:item:B:runs/r1/de/output/padj_1.csv").toString("base64url"));
        expect(asks).toBe(1);
    });

    it("warns when a search reads more files than the bound", async () => {
        await output("A");
        await output("A", "runs/r1/de/output/other.csv", null);
        const warnings: unknown[] = [];
        const logger: Logger = { ...silentLogger, warn: (msg, fields) => void warnings.push([msg, fields]) };

        const deps = { pool, readAccess: accessOf({ analyses: ["A"] }), logger, itemBound: 1 };

        const { hits } = (await searchReadableFiles(deps, sessionOf(IN_PROJECT), { text: "padj", limit: 8 }))._unsafeUnwrap();

        expect(hits).toHaveLength(1);
        expect(warnings).toEqual([["a search reads more files than the bound of 1", { items: 2, projectId: "P", analysisId: undefined }]]);
    });

    it.each([
        [IN_PROJECT, "fileSearch.queryProjectAnalysisIds"],
        [IN_DRIVE, "indexRootProfiles.queryUnread"],
    ])("gives a failure of the database as a DbError: %j", async (scope, op) => {
        const down: Querier = { query: () => Promise.reject(new Error("down")) };
        const readAccess = accessOf({ analyses: [], drive: true });

        const failed = await searchReadableFiles({ pool: down, readAccess }, sessionOf(scope), { text: "padj", limit: 8 });

        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "query_failed", op });
    });
});

describe("a search gives no hit that the session cannot read", () => {
    it.each([IN_PROJECT, IN_ANALYSIS])("An analysis that the view does not name: %j", async (scope) => {
        // The path of E sorts first, thus it would take the one place.
        await output("E", "runs/r1/de/output/a.csv");
        await output("B", "runs/r1/de/output/b.csv");

        const { hits } = await read({ analyses: ["B"] }, { text: "padj", limit: 1 }, scope);

        expect(pathsOf(hits)).toEqual(["/B/runs/r1/de/output/b.csv"]);
    });

    it.each(["padj", "de.csv", "out/E"])("The copy of an unreadable output in a drive that the view does not hold: %s", async (text) => {
        await storedOutput("E");

        expect(await read({ analyses: [] }, { text, limit: 8 })).toEqual({ hits: [], unread: [], namesOnly: [], nextCursor: null });
    });

    it.each(["padj", "de.csv"])("The copy of an unreadable output in a drive that the view holds: %s", async (text) => {
        await storedOutput("E");

        const { hits } = await read({ analyses: [], drive: true }, { text, limit: 8 });

        expect(pathsOf(hits)).toEqual([`/project/d1/out/E/${DE}`]);
        expect(hits[0]?.hit).toMatchObject({
            owner: { kind: "index_root", indexRootId: "d1" },
            type: "project-file",
            words: "",
            origin: { runId: null, stepId: null, stepTitle: null, threadId: null },
        });
        expect(hits[0]?.target.fromAnalysis).toBeUndefined();
    });

    it("gives a readable output and its copy in a drive as one hit, with no analysis open", async () => {
        await storedOutput("A");

        const { hits } = await read({ analyses: ["A"], drive: true }, { text: "padj", limit: 8 });

        expect(pathsOf(hits)).toEqual([`/A/${DE}`]);
    });

    it("gives no file below the hidden directory", async () => {
        await output("A", ".sandbox/padj.json");

        expect((await read({ analyses: ["A"] }, { text: "padj", limit: 8 })).hits).toEqual([]);
    });
});

describe("a search by name has pages", () => {
    it("The pages hold each match one time", async () => {
        await output("A");
        await output("B");
        for (const name of ["padj_1", "padj_2", "padj:3", "padj_4", "padj_5"]) await output("A", `runs/r1/de/figures/${name}.png`, null);
        const rights = { analyses: ["A", "B"] };

        const pages = await pagesOf(rights, { text: "padj", limit: 3 });

        const all = pathsOf((await read(rights, { text: "padj", limit: 100 })).hits);
        expect(all).toHaveLength(7);
        expect(pages.map((page) => page.hits.length)).toEqual([3, 3, 1]);
        expect(pages.flatMap((page) => pathsOf(page.hits))).toEqual(all);
    });

    it("A page after an unreadable match", async () => {
        await output("A", "runs/r1/de/output/padj_1.csv", null);
        for (const name of ["padj_2", "padj_3", "padj_4"]) await output("E", `runs/r1/de/output/${name}.csv`, null);
        await output("A", "runs/r1/de/output/padj_5.csv", null);

        const pages = await pagesOf({ analyses: ["A"] }, { text: "padj", limit: 2 });

        expect(pages.flatMap((page) => pathsOf(page.hits))).toEqual(["/A/runs/r1/de/output/padj_1.csv", "/A/runs/r1/de/output/padj_5.csv"]);
    });

    it("a full last page has no cursor", async () => {
        for (const name of ["padj_1", "padj_2", "padj_3", "padj_4"]) await output("A", `runs/r1/de/output/${name}.csv`, null);

        const pages = await pagesOf({ analyses: ["A"] }, { text: "padj", limit: 2 });

        expect(pages.map((page) => page.hits.length)).toEqual([2, 2]);
    });

    it("no cursor names a file that the person cannot read", async () => {
        for (const [index, analysisId] of ["E1", "E2", "E3", "A", "E4", "E5", "B", "E6"].entries())
            await output(analysisId, `runs/r1/de/output/padj_${index}.csv`, null);

        const pages = await pagesOf({ analyses: ["A"], unlisted: ["B"] }, { text: "padj", limit: 1 });

        expect(pages.map((page) => pathsOf(page.hits))).toEqual([["/A/runs/r1/de/output/padj_3.csv"], ["/B/runs/r1/de/output/padj_6.csv"]]);
        const cursors = pages.flatMap(({ nextCursor }) => (nextCursor === null ? [] : [Buffer.from(nextCursor, "base64url").toString()]));
        expect(cursors).toEqual(["0:analysis:item:A:runs/r1/de/output/padj_3.csv"]);
    });

    it("no cursor names a file below the hidden directory", async () => {
        await output("A", ".sandbox/padj_1.json", null);
        for (const name of ["padj_2", "padj_3"]) await output("A", `runs/r1/de/output/${name}.csv`, null);

        const pages = await pagesOf({ analyses: ["A"] }, { text: "padj", limit: 1 });

        expect(pages.map((page) => pathsOf(page.hits))).toEqual([["/A/runs/r1/de/output/padj_2.csv"], ["/A/runs/r1/de/output/padj_3.csv"]]);
    });

    // The path of the copy sorts before the path of the output, thus a limit of 1 puts them on two pages.
    it.each([1, 2])("gives an output of an analysis that only an ask names, and no copy of it in the drive, with a limit of %d", async (limit) => {
        await storedOutput("B");
        await driveFile("zz/de.csv");

        const pages = await pagesOf({ analyses: [], unlisted: ["B"], drive: true }, { text: "de.csv", limit });

        expect(pages.flatMap((page) => pathsOf(page.hits))).toEqual([`/B/${DE}`, "/project/d1/zz/de.csv"]);
    });

    it("gives no copy of an output of an analysis that only an ask names, for only the files of a drive", async () => {
        await storedOutput("B");
        await driveFile("zz/de.csv");

        const { hits } = await read({ analyses: [], unlisted: ["B"], drive: true }, { text: "de.csv", types: ["project-file"], limit: 8 });

        expect(pathsOf(hits)).toEqual(["/project/d1/zz/de.csv"]);
    });

    it("The pages go through each place of the words", async () => {
        for (const path of ["raw_counts.csv", "counts_raw.csv", "raw/counts.csv", "noted.csv"]) await output("A", path, null);
        await output("A", "table.csv", ["raw_counts"]);
        const note = { target: "item", path: "noted.csv", note: { description: "raw counts", kind: "count-matrix" } } as const;
        (await upsertNotes(pool, { kind: "analysis", analysisId: "A", projectId: "P" }, [{ note, embedding: null, textDigest: null }]))._unsafeUnwrap();

        const pages = await pagesOf({ analyses: ["A"] }, { text: "raw_counts", limit: 1 });

        expect(pages.flatMap((page) => pathsOf(page.hits))).toEqual([
            "/A/raw_counts.csv",
            "/A/counts_raw.csv",
            "/A/raw/counts.csv",
            "/A/table.csv",
            "/A/noted.csv",
        ]);
    });

    it("sends no statement for only separators, and none for 17 words", async () => {
        const none: Querier = { query: () => Promise.reject(new Error("the search reached the database")) };
        const deps = { pool: none, readAccess: accessOf({ analyses: [], drive: true }) };
        const seventeen = Array.from({ length: 17 }, (_, index) => `w${index}`).join(" ");

        const separators = await searchReadableFiles(deps, sessionOf(IN_PROJECT), { text: "---", limit: 8 });
        const refused = await searchReadableFiles(deps, sessionOf(IN_PROJECT), { text: seventeen, limit: 8 });

        expect(separators._unsafeUnwrap()).toEqual({ hits: [], unread: [], namesOnly: [], nextCursor: null });
        expect(refused._unsafeUnwrapErr()).toEqual({ type: "too_many_words", limit: 16 });
    });

    it("An empty text gives no hit, and still refuses a bad cursor", async () => {
        const deps = { pool, readAccess: accessOf({ analyses: ["A"] }) };
        await output("A");

        const empty = await searchReadableFiles(deps, sessionOf(IN_PROJECT), { text: "", limit: 1 });
        const bad = await searchReadableFiles(deps, sessionOf(IN_PROJECT), { text: "", limit: 1, cursor: "!!" });

        expect(empty._unsafeUnwrap()).toEqual({ hits: [], unread: [], namesOnly: [], nextCursor: null });
        expect(bad._unsafeUnwrapErr()).toEqual({ type: "invalid_cursor" });
    });

    it("Only some types", async () => {
        await output("A");
        await driveFile("meta/padj.csv");

        const { hits } = await read({ analyses: ["A"], drive: true }, { text: "padj", types: ["output", "output-group"], limit: 8 });

        expect(hits.map(({ hit }) => hit.type)).toEqual(["output"]);
    });

    const position = (text: string): string => Buffer.from(text).toString("base64url");
    it.each([
        ["not base64url", "!!"],
        ["an unknown rank", position("5:analysis:item:A:x")],
        ["an empty rank", position(":analysis:item:A:x")],
        ["a rank in another form", position("0x1:analysis:item:A:x")],
        ["an unknown owner", position("0:person:item:A:x")],
        ["no key", position("0:analysis:item:A:")],
        ["an empty text", ""],
    ])("A bad cursor: %s", async (_name, cursor) => {
        const none: Querier = { query: () => Promise.reject(new Error("the search reached the database")) };

        const failed = await searchReadableFiles({ pool: none, readAccess: accessOf({ analyses: [] }) }, sessionOf(IN_PROJECT), {
            text: "padj",
            limit: 8,
            cursor,
        });

        expect(failed._unsafeUnwrapErr()).toEqual({ type: "invalid_cursor" });
    });

    it.each([
        [-1, 1],
        [0, 1],
        [2.5, 2],
        [Number.NaN, 1],
        [101, 100],
    ])("takes a limit of %d as %d", async (limit, count) => {
        const owner = { kind: "index_root", indexRootId: "d1" } as const;
        const files = Array.from(
            { length: 101 },
            (_, index) =>
                ({
                    kind: "file",
                    path: `padj/${index}.csv`,
                    sizeBytes: 1,
                    format: null,
                    columns: null,
                    version: "v1",
                    modifiedAt: "2026-12-01T00:00:00.000Z",
                    fileKey: null,
                }) as const,
        );
        (await upsertListedItems(pool, owner, files))._unsafeUnwrap();

        const page = await read({ analyses: [], drive: true }, { text: "padj", limit });

        expect(page.hits).toHaveLength(count);
        expect(page.nextCursor).not.toBeNull();
    });
});

describe("a hit by words of another analysis comes after an equal one of this analysis", () => {
    const rights: Rights = { analyses: ["A", "B"], drive: true };
    const ORDER = ["/project/d1/m_padj.csv", "/A/z_padj.csv", "/B/a_padj.csv"];

    beforeEach(async () => {
        await output("B", "a_padj.csv", null);
        await output("A", "z_padj.csv", null);
        await driveFile("m_padj.csv");
    });

    it("An old approach has the first path", async () => {
        expect(pathsOf((await read(rights, { text: "padj", limit: 10 }, IN_ANALYSIS)).hits)).toEqual(ORDER);
    });

    it("A better place in another analysis", async () => {
        await output("B", "padj.csv", null);
        await output("A", "table.csv", ["padj"]);

        const { hits } = await read(rights, { text: "padj", limit: 10 }, IN_ANALYSIS);

        expect(pathsOf(hits)).toEqual([...ORDER, "/B/padj.csv", "/A/table.csv"]);
    });

    it("A person searches the project", async () => {
        expect(pathsOf((await read(rights, { text: "padj", limit: 10 })).hits)).toEqual(["/B/a_padj.csv", "/project/d1/m_padj.csv", "/A/z_padj.csv"]);
    });

    it("Pages of one file", async () => {
        const pages = await pagesOf(rights, { text: "padj", limit: 1 }, 20, IN_ANALYSIS);

        expect(pages.map(({ hits }) => pathsOf(hits))).toEqual(ORDER.map((path) => [path]));
    });

    it("A small limit and an embedding", async () => {
        await output("A", "z_padj.csv", null, [0.8, 0.6, 0]);
        await output("B", "near.csv", null, [1, 0, 0]);
        await output("A", "less.csv", null, [0.8, 0.6, 0]);
        const query = { text: "padj", limit: 4, vector: [1, 0, 0], minSimilarity: 0.5 };

        expect(pathsOf((await read(rights, query, IN_ANALYSIS)).hits)).toEqual(["/A/z_padj.csv", "/project/d1/m_padj.csv", "/B/near.csv", "/A/less.csv"]);
    });
});

describe("a search by meaning is the choice of the caller", () => {
    it("takes an empty vector as no vector", async () => {
        for (const name of ["padj_1", "padj_2"]) await output("A", `runs/r1/de/output/${name}.csv`, null);
        const rights = { analyses: ["A"], drive: true };

        const empty = await read(rights, { text: "padj", vector: [], minSimilarity: 0.6, limit: 1 });

        expect(empty).toEqual(await read(rights, { text: "padj", limit: 1 }));
        expect(empty.nextCursor).not.toBeNull();
        expect(await read(rights, { text: "---", vector: [], minSimilarity: 0.6, limit: 1 })).toEqual({
            hits: [],
            unread: [],
            namesOnly: [],
            nextCursor: null,
        });
    });

    it("A search with an embedding", async () => {
        await output("A", "runs/r1/de/output/a.csv", null);
        await output("A");
        const rights = { analyses: ["A"] };

        const byMeaning = await read(rights, { text: "padj", vector: [1, 0, 0], minSimilarity: null, limit: 2 });
        const byName = await read(rights, { text: "padj", limit: 2 });

        expect(byMeaning.hits.map(({ hit }) => [hit.entry, hit.why.map(({ place }) => place)])).toEqual([
            [DE, ["column"]],
            ["runs/r1/de/output/a.csv", []],
        ]);
        expect(byMeaning.nextCursor).toBeNull();
        expect(byName.hits.map(({ hit }) => hit.why.map(({ place }) => place))).toEqual([["column"]]);
    });
});

describe("a weak note is no hit by meaning", () => {
    const entriesOf = ({ hits }: ReadableFilePage): string[] => hits.map(({ hit }) => hit.entry);

    it("A person searches a project for a text that fits nothing", async () => {
        await output("A", DE, null, [0.5, 0.8, 0]);
        const query = { text: "lunch menu", vector: [1, 0, 0], limit: 50 };

        expect(entriesOf(await read({ analyses: ["A"] }, { ...query, minSimilarity: 0.6 }))).toEqual([]);
        expect(entriesOf(await read({ analyses: ["A"] }, { ...query, minSimilarity: 0.5 }))).toEqual([DE]);
    });

    it("A model with no value gives the 5 nearest notes", async () => {
        for (let index = 0; index < 7; index++) await output("A", `runs/r1/de/output/${index}.csv`, null, [1, index / 10, 0]);

        const page = await read({ analyses: ["A"] }, { text: "lunch menu", vector: [1, 0, 0], minSimilarity: null, limit: 50 });

        expect(entriesOf(page)).toEqual([0, 1, 2, 3, 4].map((index) => `runs/r1/de/output/${index}.csv`));
    });
});

describe("each hit names its owner", () => {
    const ownersOf = ({ hits }: ReadableFilePage): unknown[] => hits.map(({ hit, ownerName }) => [hit.owner, ownerName]);
    const drive = { kind: "index_root", indexRootId: "d1" };

    beforeEach(async () => {
        await output("A");
        await output("B");
        await driveFile("meta/padj.csv");
    });

    it("A search of a project", async () => {
        const page = await read({ analyses: ["A"], unlisted: ["B"], drive: true }, { text: "padj", limit: 8 });

        expect(ownersOf(page)).toEqual([
            [drive, "Drive"],
            [{ kind: "analysis", analysisId: "A" }, "Analysis A"],
            [{ kind: "analysis", analysisId: "B" }, "Analysis B"],
        ]);
    });

    it("A file of the own analysis", async () => {
        const page = await read({ analyses: ["A", "B"] }, { text: "padj", limit: 8 }, IN_ANALYSIS);

        expect(ownersOf(page)).toEqual([
            [{ kind: "analysis", analysisId: "A" }, null],
            [{ kind: "analysis", analysisId: "B" }, "Analysis B"],
        ]);
    });

    it("A session of an index root", async () => {
        expect(ownersOf(await read({ analyses: ["A"], drive: true }, { text: "padj", limit: 8 }, IN_DRIVE))).toEqual([[drive, "Drive"]]);
    });
});

describe("a page names the index roots that the search did not read", () => {
    /** The view of a person that holds the given index roots, each with its name. */
    const accessTo = (names: Readonly<Record<string, string>>): ReadAccess =>
        accessOver(() =>
            Promise.resolve({
                project: {
                    indexRoots: Object.entries(names).map(([indexRootId, name]) => ({
                        indexRootId,
                        name,
                        root: { hostPath: `/index-roots/${indexRootId}` },
                        protected: false,
                    })),
                },
                output: null,
                outputsProtected: false,
                siblings: [],
            }),
        );

    /** The row of an index root whose last index failed with an error before its listing. */
    async function failedIndex(indexRootId: string): Promise<void> {
        await pool.query(
            "INSERT INTO cortex_index_root_profiles (index_root_id, status, started_at, completed_at, error) VALUES ($1, 'failed', now(), now(), 'secret cause')",
            [indexRootId],
        );
    }

    it("A failed index root with files of an earlier index", async () => {
        await failedIndex("d2");
        const file = {
            kind: "file",
            path: "padj.csv",
            sizeBytes: 1,
            format: null,
            columns: null,
            version: "v1",
            modifiedAt: "2026-12-01T00:00:00.000Z",
            fileKey: null,
        } as const;
        (await upsertListedItems(pool, { kind: "index_root", indexRootId: "d2" }, [file]))._unsafeUnwrap();
        const deps = { pool, readAccess: accessTo({ d2: "Coh\u202eort\n" }) };

        const page = (await searchReadableFiles(deps, sessionOf(IN_PROJECT), { text: "padj", limit: 8 }))._unsafeUnwrap();

        expect(pathsOf(page.hits)).toEqual(["/project/d2/padj.csv"]);
        expect(page.unread).toEqual([{ indexRootId: "d2", name: "Cohort", reason: "failed" }]);
    });

    it("An index root that the person cannot read", async () => {
        await failedIndex("d2");
        const deps = { pool, readAccess: accessTo({ d1: "Drive", d3: "New" }) };

        const page = (await searchReadableFiles(deps, sessionOf(IN_PROJECT), { text: "padj", limit: 8 }))._unsafeUnwrap();

        expect(page).toEqual({
            hits: [],
            unread: [
                { indexRootId: "d1", name: "Drive", reason: "not_indexed" },
                { indexRootId: "d3", name: "New", reason: "not_indexed" },
            ],
            namesOnly: [],
            nextCursor: null,
        });
    });

    it("gives the list on each page", async () => {
        await driveFile("padj_1.csv");
        await driveFile("padj_2.csv");
        const deps = { pool, readAccess: accessTo({ d1: "Drive", d3: "New" }) };
        const pageAfter = async (cursor?: string) =>
            (await searchReadableFiles(deps, sessionOf(IN_PROJECT), { text: "padj", limit: 1, cursor }))._unsafeUnwrap();

        const first = await pageAfter();
        const second = await pageAfter(first.nextCursor ?? undefined);

        expect([first, second].map((page) => [pathsOf(page.hits), page.unread.map(({ indexRootId }) => indexRootId)])).toEqual([
            [["/project/d1/padj_1.csv"], ["d3"]],
            [["/project/d1/padj_2.csv"], ["d3"]],
        ]);
    });
});

describe("a search leaves out the notes of a protected index root", () => {
    const RAW = "raw/a.csv";

    /** A file of the drive with a column, and a note with a title and an embedding. */
    async function notedDriveFile(path: string, embedding = [1, 0, 0]): Promise<void> {
        const owner = { kind: "index_root", indexRootId: "d1" } as const;
        const file = {
            kind: "file",
            path,
            sizeBytes: 10,
            format: "csv",
            columns: ["gene", "padj"],
            version: "v1",
            modifiedAt: "2026-12-01T00:00:00.000Z",
            fileKey: null,
        } as const;
        (await upsertListedItems(pool, owner, [file]))._unsafeUnwrap();
        const note = { target: "item", path, note: { title: "Dose table", description: "Treated against control", kind: "result-table" } } as const;
        (await upsertNotes(pool, owner, [{ note, embedding, textDigest: null }]))._unsafeUnwrap();
    }

    const entriesFor = async (rights: Rights, text: string): Promise<string[]> => (await read(rights, { text, limit: 8 })).hits.map(({ hit }) => hit.entry);

    /** The words of the note, of its title, of the column, and of the path, in this order. */
    const foundBy = async (rights: Rights, ofPath: string): Promise<string[][]> =>
        Promise.all(["treated", "dose", "padj", ofPath].map((text) => entriesFor(rights, text)));

    it("A word is only in the note or in a column", async () => {
        await notedDriveFile(RAW);

        expect(await foundBy({ analyses: [], drive: true }, "raw")).toEqual([[RAW], [], [RAW], [RAW]]);
        expect(await foundBy({ analyses: [], drive: "protected" }, "raw")).toEqual([[], [], [], [RAW]]);
    });

    it("A word is in the path", async () => {
        await notedDriveFile(RAW);

        const { hits } = await read({ analyses: [], drive: "protected" }, { text: "raw", limit: 8 });

        expect(hits.map(({ hit }) => hit)).toMatchObject([
            { entry: RAW, title: null, words: "", descriptionOf: "none", kind: null, score: null, why: [{ word: "raw", place: "path" }] },
        ]);
    });

    it("The meaning is near", async () => {
        await notedDriveFile(RAW, [1, 0, 0]);
        await output("A", DE, null, [0.9, 0.1, 0]);
        const query = { text: "nothing", limit: 1, vector: [1, 0, 0], minSimilarity: null };

        const open = await read({ analyses: ["A"], drive: true }, query);
        const closed = await searchReadableFiles({ pool, readAccess: accessOver(openPlace("protected")) }, sessionOf(IN_PROJECT), query);

        expect(pathsOf(open.hits)).toEqual([`/project/d1/${RAW}`]);
        expect(pathsOf(closed._unsafeUnwrap().hits)).toEqual([`/A/${DE}`]);
    });

    /** The view of a project with the analysis `A`, the drive `d1`, and the open drive `d2`. The outputs of `A` have a place only in `placeIn`. */
    function openPlace(drive: "protected" | "gone" | "open", outputsProtected = false, placeIn?: string): ResolveProjectView {
        const root = { indexRootId: "d1", name: "Clinic", root: { hostPath: "/index-roots/d1" }, protected: drive === "protected" };
        return () =>
            Promise.resolve({
                project: { indexRoots: [...(drive === "gone" ? [] : [root]), { ...root, indexRootId: "d2", name: "Shared", protected: false }] },
                output: null,
                outputsProtected: false,
                siblings: [
                    { analysisId: "A", name: "Analysis A", output: placeIn === undefined ? null : { indexRootId: placeIn, folder: "out/A" }, outputsProtected },
                ],
            });
    }

    const entriesOver = async (view: ResolveProjectView, text: string): Promise<string[]> =>
        (await searchReadableFiles({ pool, readAccess: accessOver(view) }, sessionOf(IN_PROJECT), { text, limit: 8 }))
            ._unsafeUnwrap()
            .hits.map(({ hit }) => hit.entry);

    const store = async (path: string, indexRootId: string): Promise<void> => {
        const place = { analysisId: "A", indexRootId, folder: "out/A" };
        expect((await recordStoredFiles(pool, place, [{ path, sizeBytes: 10, version: "v1", fileKey: null }]))._unsafeUnwrap()).toBe(1);
    };

    it("The outputs of an analysis are on a protected drive", async () => {
        await output("A");

        expect(await foundBy({ analyses: ["A"], drive: true }, "de")).toEqual([[DE], [], [DE], [DE]]);
        expect(await foundBy({ analyses: ["A"], drive: "protected" }, "de")).toEqual([[], [], [], [DE]]);
        const { hits } = await read({ analyses: ["A"], drive: "protected" }, { text: "de", limit: 8 });
        expect(hits.map(({ hit }) => hit)).toMatchObject([{ entry: DE, title: null, words: "", descriptionOf: "none", kind: null }]);
    });

    it("The view does not list the index root of an output place", async () => {
        await output("A");

        expect(await entriesOver(openPlace("gone", false, "d1"), "treated")).toEqual([]);
        expect(await entriesOver(openPlace("gone", false, "d1"), "de")).toEqual([DE]);
    });

    it("The mount of the protected drive is gone", async () => {
        await output("A");
        await store(DE, "d1");

        expect(await entriesOver(openPlace("open"), "treated")).toEqual([DE]);
        expect(await entriesOver(openPlace("protected"), "treated")).toEqual([]);
        expect(await entriesOver(openPlace("gone"), "treated")).toEqual([]);
        expect(await entriesOver(openPlace("gone"), "de")).toEqual([DE]);
    });

    it("The mount is gone, and no copy was recorded", async () => {
        await output("A");

        expect(await entriesOver(openPlace("gone", true), "treated")).toEqual([]);
        expect(await entriesOver(openPlace("gone", true), "padj")).toEqual([]);
        expect(await entriesOver(openPlace("gone", true), "de")).toEqual([DE]);
    });

    it("The outputs of the own analysis are protected, with no place", async () => {
        await output("A");
        const own: ResolveProjectView = () => Promise.resolve({ ...EMPTY_PROJECT_VIEW, outputsProtected: true });
        const entries = async (text: string) =>
            (await searchReadableFiles({ pool, readAccess: accessOver(own) }, sessionOf(IN_ANALYSIS), { text, limit: 8 }))
                ._unsafeUnwrap()
                .hits.map(({ hit }) => hit.entry);

        expect([await entries("treated"), await entries("de")]).toEqual([[], [DE]]);
    });

    it("The output place moved to an open drive", async () => {
        const later = "runs/r2/de/output/later.csv";
        await output("A");
        await output("A", later);
        await store(DE, "d1");
        await store(later, "d2");

        expect(await entriesOver(openPlace("protected", false, "d2"), "treated")).toEqual([later]);
    });

    describe("a drive that got a new index root id", () => {
        const now = { kind: "index_root", indexRootId: "d2" } as const;
        const listed = (path: string, version = "v1", sizeBytes = 10) =>
            ({ kind: "file", path, sizeBytes, format: "csv", columns: null, version, modifiedAt: "2026-12-01T00:00:00.000Z", fileKey: null }) as const;
        const list = async (owner: { kind: "index_root"; indexRootId: string }, file: ReturnType<typeof listed>): Promise<void> => {
            await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ($1, 'pending') ON CONFLICT DO NOTHING", [
                owner.indexRootId,
            ]);
            (await upsertListedItems(pool, owner, [file]))._unsafeUnwrap();
        };
        const inNewPlace = (text: string) => entriesOver(openPlace("gone", false, "d2"), text);

        beforeEach(async () => {
            await output("A");
            await store(DE, "d1");
        });

        it("A new mount of an open drive", async () => {
            expect(await inNewPlace("treated")).toEqual([]);

            await list(now, listed(`out/A/${DE}`));

            expect(await inNewPlace("treated")).toEqual([DE]);
        });

        it.each([
            ["version", "v2", 10],
            ["size", "v1", 11],
        ])("Another %s of the file", async (_part, version, sizeBytes) => {
            await list(now, listed(`out/A/${DE}`, version, sizeBytes));

            expect(await inNewPlace("treated")).toEqual([]);
        });

        it("A drive that the view still names as protected: an equal file on the open drive opens nothing", async () => {
            await list(now, listed(`out/A/${DE}`));

            expect(await entriesOver(openPlace("protected", false, "d2"), "treated")).toEqual([]);
        });

        it("A file in another index root: a folder with the id of the analysis on an open drive", async () => {
            await list(now, listed(`A/${DE}`));

            (await copyOutputColumns(pool, now.indexRootId, [{ analysisId: "A", folder: "A" }]))._unsafeUnwrap();

            expect(await entriesOver(openPlace("gone"), "treated")).toEqual([]);
            expect(await entriesOver(openPlace("protected", false, "d1"), "treated")).toEqual([]);
        });

        it("Two projects mount one drive under two ids: the listing of the other one changes nothing", async () => {
            const ofOther = { kind: "index_root", indexRootId: "q1" } as const;
            await list(ofOther, listed(`out/A/${DE}`));

            (await copyOutputColumns(pool, ofOther.indexRootId, [{ analysisId: "A", folder: "out/A" }]))._unsafeUnwrap();

            expect(await entriesOver(openPlace("open", false, "d1"), "treated")).toEqual([DE]);
        });
    });

    it("An output with no stored copy", async () => {
        await output("A");
        const deps = { pool, readAccess: accessOver(openPlace("protected")) };

        const { hits } = (await searchReadableFiles(deps, sessionOf(IN_PROJECT), { text: "treated", limit: 8 }))._unsafeUnwrap();

        expect(hits.map(({ hit }) => hit)).toMatchObject([{ entry: DE, words: "Treated against control", descriptionOf: "item", kind: "result-table" }]);
    });

    it("A project with one protected drive", async () => {
        const deps = { pool, readAccess: accessOver(openPlace("protected")) };
        const session = sessionOf(IN_PROJECT);

        const byWords = (await searchReadableFiles(deps, session, { text: "treated", limit: 8 }))._unsafeUnwrap();
        const byMeaning = (await searchReadableFiles(deps, session, { text: "treated", limit: 8, vector: [1, 0, 0], minSimilarity: null }))._unsafeUnwrap();

        for (const page of [byWords, byMeaning]) expect(page.namesOnly).toEqual([{ indexRootId: "d1", name: "Clinic" }]);
    });

    it("A project with no protected drive", async () => {
        expect((await read({ analyses: [], drive: true }, { text: "treated", limit: 8 })).namesOnly).toEqual([]);
    });
});
