/**
 * The free facts of an index root: over an authored scan, which groups keep their description and which wait for one,
 * and over a staged folder and the database, the row that a refresh writes and that `inspect_data_profile` reads.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { errAsync, fromSafePromise } from "neverthrow";
import type { Pool } from "pg";

import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createLocalRunAuthorizer } from "../../auth/local-run-authorizer.js";
import type { DataProfileItem, DataProfileResult } from "../../contracts/data-profile.js";
import { detectSets } from "../../input-scan/detect-sets.js";
import { buildSetMenu } from "../../input-scan/menu.js";
import type { HeaderReadout, ScannedFile } from "../../input-scan/types.js";
import { presentAt, presentFind } from "../../lib/present.js";
import type { NotedTarget } from "../../notes/note-targets.js";
import {
    deleteIndexRootProfiles,
    ensureIndexRootRow,
    queryUnreadIndexRoots,
    readIndexRootProfiles,
    recordIndexRootListing,
    type IndexRootProfile,
    type UnreadIndexRootReason,
} from "../../state/index-root-profiles.js";
import { completeProfileOfSource, startSourceProfile } from "../../app/__fixtures__/session-profiles.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { createInspectDataProfileTool } from "../../tools/research/inspect-data-profile.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { ResolveProjectView } from "../../workspace/project-view.js";
import { createReadAccess } from "../../workspace/read-access.js";
import { absorb, replayProfile } from "../data-profile-absorb.js";
import { resolveProfile } from "../data-profile-resolve.js";
import { buildDataProfileResult } from "../data-profile.js";
import { indexRootNeedsProfile, refreshIndexRootFacts, type IndexRootFacts } from "../index-root-facts.js";
import { factsProfile } from "../profile-facts.js";
import type { HostFiles } from "../../workspace/host-files.js";
import { diskReads, endlessHost, memoryHost } from "../../workspace/__fixtures__/read-access.js";
import { QUIET_LOOK } from "../__fixtures__/look-ports.js";

const ROOT = "/project/src1";

const file = (path: string, format: string): ScannedFile => ({ path: `${ROOT}/${path}`, size: 100, extensions: [format], format });
const reads = (count: number): ScannedFile[] => Array.from({ length: count }, (_, i) => file(`raw/S00${i + 1}.fastq`, "fastq"));
const NOTES = file("notes.md", "markdown");
const META = file("meta.csv", "csv");

function scanOf(files: readonly ScannedFile[], headers: readonly HeaderReadout[] = []) {
    const detected = detectSets(files);
    return {
        detected,
        menu: buildSetMenu(detected, { headers: new Map(headers.map((header) => [header.path, header])) }),
        columns: new Map(),
        fileKeys: new Map(),
    };
}

function facts(files: readonly ScannedFile[], prior: DataProfileResult | null, headers: readonly HeaderReadout[] = []): DataProfileResult {
    return factsProfile({
        prior: { result: prior, words: [], groups: [], waiting: null },
        scanned: scanOf(files, headers),
        root: ROOT,
        inputSignature: { count: files.length, digest: "d" },
        profiledAt: "2026-01-01T00:00:00.000Z",
    }).result;
}

/** The profile that a model gave: it described the reads and the notes, and it left out `rest`. */
function describedProfile(files: readonly ScannedFile[]): DataProfileResult {
    const scan = scanOf(files);
    const readsSet = presentFind(scan.menu.sets, (set) => set.pathTemplate.includes("raw"));
    const entries: NotedTarget[] = [
        { target: { kind: "group", name: "reads", members: [{ kind: "set", setId: readsSet.id }] }, note: { description: "The reads.", kind: "reads" } },
        { target: { kind: "file", path: NOTES.path }, note: { description: "The notes.", kind: "document" } },
    ];
    const overview = { summary: "Reads of a study.", organism: null, varies: [] };
    const resolution = resolveProfile({ entries, overview }, { ...scan, final: true, leftOut: new Set() });
    expect(resolution.errors).toEqual([]);
    return buildDataProfileResult(resolution, { count: files.length, digest: "d0" }, "2025-01-01T00:00:00.000Z");
}

const nameOf = (item: DataProfileItem): string => (item.target.kind === "group" ? item.target.name : item.id.replace(`${ROOT}/`, ""));
const shape = (result: DataProfileResult) => result.items.map((item) => ({ name: nameOf(item), files: item.facts.files, described: item.note !== null }));

describe("The facts of an index root need no model and no sandbox", () => {
    const result = facts([...reads(4), META], null, [{ path: META.path, fields: { columns: "sample, dose" } }]);

    it("gives each item with its path, its count, and its header, and no note and no overview", () => {
        expect(shape(result)).toEqual([
            { name: "raw/S<digits:3>.fastq", files: 4, described: false },
            { name: "meta.csv", files: 1, described: false },
        ]);
        expect(result.overview).toBeNull();
        expect(result.partition.keptFiles).toBe(5);
        expect(result.items.at(-1)?.facts.header).toEqual({ path: META.path, fields: { columns: "sample, dose" } });
    });

    it("needs a profile, and its replay gives every file to the model", () => {
        expect(indexRootNeedsProfile({ status: "completed", result, wordsWait: false })).toBe(true);
        expect(absorb(replayProfile({ result, words: [], groups: [], waiting: null }, scanOf([...reads(4), META]))).kind).toBe("none");
    });

    it("bounds the paths of an item with no note, and counts each file", () => {
        const prior = describedProfile([...reads(4), NOTES]);
        const many = Array.from({ length: 1200 }, (_, i) => file(`late/L${String(i).padStart(4, "0")}.csv`, "csv"));
        const late = facts([...reads(4), NOTES, ...many], prior).items.find((item) => item.note === null);

        expect(late?.facts.files).toBe(1200);
        expect(JSON.stringify(late).length).toBeLessThan(5_000);
    });
});

describe("the facts of a folder that a model described", () => {
    const prior = describedProfile([...reads(4), NOTES]);

    it("keeps each note over a new sample of a known set, and needs no profile", () => {
        const result = facts([...reads(6), NOTES], prior);

        expect(shape(result)).toEqual([
            { name: "reads", files: 6, described: true },
            { name: "notes.md", files: 1, described: true },
        ]);
        expect(result.overview?.summary).toBe("Reads of a study.");
        expect(indexRootNeedsProfile({ status: "completed", result, wordsWait: false })).toBe(false);
    });

    it("keeps what varies while its file is away, with no cell of the file", () => {
        const seenIn = [{ kind: "column" as const, path: META.path, column: "dose", values: { distinct: 3, sample: ["1", "2", "3"], wholeFile: true } }];
        const overview = { summary: "Reads of a study.", organism: null, varies: [{ name: "dose", seenIn }] };

        const away = facts([...reads(4), NOTES], { ...prior, overview });

        expect(away.overview).toEqual({ ...overview, varies: [{ name: "dose", seenIn: [{ ...presentAt(seenIn, 0), values: null }] }] });
    });

    it("keeps the values of the names of files that are away, because a path shows them", () => {
        const values = { distinct: 2, sample: ["S001", "S002"] };
        const seenIn = [{ kind: "name" as const, template: `${ROOT}/old/{}.bam`, slotIndex: 0, items: [], values }];
        const overview = { summary: "Reads of a study.", organism: null, varies: [{ name: "sample", seenIn }] };

        expect(facts([...reads(4), NOTES], { ...prior, overview }).overview).toEqual(overview);
    });

    it("gives no model a drive whose agent left out each file, thus a later attempt can embed what varies", () => {
        const files = [...reads(4), NOTES];
        const overview = { summary: "Files that no agent can describe.", organism: null, varies: [] };
        const scan = scanOf(files);
        const result = buildDataProfileResult(
            resolveProfile({ entries: [], overview }, { ...scan, final: true, leftOut: new Set() }),
            { count: files.length, digest: "d0" },
            "2025-01-01T00:00:00.000Z",
        );

        expect(absorb(replayProfile({ result, words: [], groups: [], waiting: null }, scan)).kind).toBe("full");
    });

    it("gives a new file with no note, and only that file is new to the next profile", () => {
        const files = [...reads(4), NOTES, META];
        const result = facts(files, prior);

        expect(shape(result).filter((item) => !item.described)).toEqual([{ name: "meta.csv", files: 1, described: false }]);
        expect(indexRootNeedsProfile({ status: "completed", result, wordsWait: false })).toBe(true);
        const absorbed = absorb(replayProfile({ result, words: [], groups: [], waiting: null }, scanOf(files)));
        expect(absorbed.kind === "partial" ? absorbed.delta : absorbed.kind).toEqual([META.path]);
    });

    it("keeps the note of each other item when a file goes", () => {
        expect(shape(facts(reads(4), prior))).toEqual([{ name: "reads", files: 4, described: true }]);
    });

    it("keeps a file that the model left out from the files that need a note", () => {
        const files = [...reads(4), NOTES, META];
        const result = facts(files, describedProfile(files));

        expect(indexRootNeedsProfile({ status: "completed", result, wordsWait: false })).toBe(false);
        expect(result.partition.unclassifiedFiles).toBe(1);
        expect(absorb(replayProfile({ result, words: [], groups: [], waiting: null }, scanOf(files))).kind).toBe("full");
    });

    it("gives a leftover past the bound of the facts to the next profile as new", () => {
        const odd = Array.from({ length: 70 }, (_, i) =>
            file(`${"abcdefghij".charAt(i % 10)}${i}/${"zyxwvut".charAt(i % 7)}${"q".repeat(i % 9)}-${i * 7}.${"abc".charAt(i % 3)}`, "text"),
        );
        const files = [...reads(4), NOTES, ...odd];
        const result = facts(files, prior);
        const absorbed = absorb(replayProfile({ result, words: [], groups: [], waiting: null }, scanOf(files)));

        expect(absorbed.kind === "partial" ? absorbed.delta : absorbed.kind).toHaveLength(odd.length);
    });
});

describe("indexRootNeedsProfile", () => {
    it("asks for a profile of a failed row and of no row, and not of a row that runs or that holds no file", () => {
        expect(indexRootNeedsProfile(undefined)).toBe(true);
        expect(indexRootNeedsProfile({ status: "failed", result: null, wordsWait: false })).toBe(true);
        expect(indexRootNeedsProfile({ status: "running", result: null, wordsWait: false })).toBe(false);
        expect(indexRootNeedsProfile({ status: "completed", result: null, wordsWait: false })).toBe(false);
        expect(indexRootNeedsProfile({ status: "completed", result: null, wordsWait: true })).toBe(true);
    });
});

describe("refreshIndexRootFacts over a staged folder", () => {
    let pool: Pool;
    let drop: () => Promise<void>;
    let root: string;

    const resolveProjectView: ResolveProjectView = () =>
        Promise.resolve({
            project: {
                indexRoots: ["src1", "src2", "src3"].map((id) => ({ indexRootId: id, name: id, root: { hostPath: join(root, id) }, protected: false })),
            },
            output: null,
            outputsProtected: false,
            siblings: [],
        });
    const noAnalysis = (): Promise<string> => Promise.reject(new Error("no analysis is read"));

    async function stage(indexRootId: string, files: Record<string, string>): Promise<void> {
        for (const [path, content] of Object.entries(files)) {
            const target = join(root, indexRootId, "files", path);
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, content);
        }
    }

    async function refresh(indexRootId: string): Promise<IndexRootFacts> {
        const deps = {
            ...QUIET_LOOK,
            pool,
            workspaceFs: createWorkspaceFilesystem(diskReads({ resolveProjectView, resolveWorkspaceRoot: noAnalysis })),
            resolveProjectView,
            runAuthorizer: createLocalRunAuthorizer(),
        };
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        return (await refreshIndexRootFacts(deps, { identity: { user: "embedder", org: "org-1" }, auth: makeLocalAuth(), indexRootId }))._unsafeUnwrap();
    }

    async function rowOf(indexRootId: string): Promise<IndexRootProfile> {
        return presentFind((await readIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap(), (row) => row.indexRootId === indexRootId);
    }

    beforeAll(async () => {
        const rig = await setupDbosForTests("index-root-facts");
        pool = rig.pool;
        drop = () => rig.drop();
        root = await mkdtemp(join(tmpdir(), "harness-index-root-facts-"));
    });

    afterAll(async () => {
        await drop();
        await rm(root, { recursive: true, force: true });
    });

    it("gives the first facts of a folder to inspect_data_profile, with the columns of a table", async () => {
        await stage("src2", { "counts.csv": "gene,s1,s2\nTP53,1,2\n" });

        expect(await refresh("src2")).toEqual({ kind: "updated", undescribed: 1 });

        const tool = createInspectDataProfileTool(pool, createReadAccess(diskReads({ resolveWorkspaceRoot: noAnalysis, resolveProjectView })));
        const output = (await tool.execute({ scope: "items" }, makeToolContext().ctx))._unsafeUnwrap();
        const wire = JSON.stringify(output);
        expect(wire).toContain("/project/src2/counts.csv");
        expect(wire).toContain("gene");
        expect(wire).toContain('"note":null');
    });

    it("gives the facts of a drive that only the host files give, with no record that an embedder staged", async () => {
        const { host } = memoryHost({ "counts.csv": "gene,s1,s2\nTP53,1,2\n" });
        const managed: ResolveProjectView = () =>
            Promise.resolve({
                project: { indexRoots: [{ indexRootId: "managed", name: "managed", root: { hostPath: "/unused" }, protected: false }] },
                output: null,
                outputsProtected: false,
                siblings: [],
            });
        const deps = {
            ...QUIET_LOOK,
            pool,
            workspaceFs: createWorkspaceFilesystem({ files: host, resolveProjectView: managed }),
            resolveProjectView: managed,
            runAuthorizer: createLocalRunAuthorizer(),
        };
        const params = { identity: { user: "embedder", org: "org-1" }, auth: makeLocalAuth(), indexRootId: "managed" };

        expect((await refreshIndexRootFacts(deps, params))._unsafeUnwrap()).toEqual({ kind: "absent" });
        expect((await readIndexRootProfiles(pool, ["managed"]))._unsafeUnwrap()).toEqual([]);
        (await ensureIndexRootRow(pool, "managed"))._unsafeUnwrap();

        expect((await refreshIndexRootFacts(deps, params))._unsafeUnwrap()).toEqual({ kind: "updated", undescribed: 1 });
        expect(presentResult(await rowOf("managed")).items.map((item) => item.id)).toEqual(["/project/managed/counts.csv"]);
    });

    it("keeps the note of an item and adds a new file with no note", async () => {
        const fastq = (n: number) => `@r${n}\nACGT\n+\nIIII\n`;
        await stage("src1", { ...Object.fromEntries([1, 2, 3, 4].map((n) => [`raw/S00${n}.fastq`, fastq(n)])), "notes.md": "# Notes\n" });
        await completeProfileOfSource(pool, "src1", describedProfile([...reads(4), NOTES]), "wf-1");
        await stage("src1", { "meta.csv": "sample,dose\n1,2\n" });

        expect(await refresh("src1")).toEqual({ kind: "updated", undescribed: 1 });

        const row = await rowOf("src1");
        expect(shape(presentResult(row))).toEqual([
            { name: "reads", files: 4, described: true },
            { name: "notes.md", files: 1, described: true },
            { name: "meta.csv", files: 1, described: false },
        ]);
        expect(Object.keys(presentResult(row).items.at(-1)?.facts.header?.fields ?? {})).toContain("columns");
        expect(indexRootNeedsProfile(row)).toBe(true);
    });

    it("reads the header of a described file again after the file changed", async () => {
        await stage("src2", { "counts.csv": "gene,s1,s2\nTP53,1,2\n" });
        await refresh("src2");
        const stored = presentResult(await rowOf("src2"));
        const described = { ...stored, overview: { summary: "Counts.", organism: null, varies: [] } };
        const items = stored.items.map((item) => ({ ...item, note: { description: "The counts.", kind: "count-matrix" as const } }));
        await completeProfileOfSource(pool, "src2", { ...described, items }, "wf-2");
        await stage("src2", { "counts.csv": "gene,s1,s2,s3\nTP53,1,2,3\n" });

        expect(await refresh("src2")).toEqual({ kind: "updated", undescribed: 0 });

        const [item] = presentResult(await rowOf("src2")).items;
        expect(item?.note?.description).toBe("The counts.");
        expect(item?.facts.header?.fields["columns"]).toBe("gene, s1, s2, s3");
    });

    it("keeps the profile that ended while the refresh read the files", async () => {
        await stage("src2", { "counts.csv": "gene,s1\nTP53,1\n" });
        await refresh("src2");
        const before = presentResult(await rowOf("src2"));
        await stage("src2", { "counts.csv": "gene,s1,s2\nTP53,1,2\n" });
        const newer = { ...before, overview: { summary: "The newer profile.", organism: null, varies: [] }, profiledAt: "2099-01-01T00:00:00.000Z" };
        const deps = diskReads({ resolveProjectView, resolveWorkspaceRoot: noAnalysis });
        const files: HostFiles = {
            ...deps.files,
            read: (...args) =>
                fromSafePromise(
                    (async () => {
                        await completeProfileOfSource(pool, "src2", newer, "wf-3");
                    })(),
                ).andThen(() => deps.files.read(...args)),
        };
        const workspaceFs = createWorkspaceFilesystem({ ...deps, files });

        const params = { identity: { user: "embedder", org: "org-1" }, auth: makeLocalAuth(), indexRootId: "src2" };
        const outcome = (
            await refreshIndexRootFacts({ ...QUIET_LOOK, pool, workspaceFs, resolveProjectView, runAuthorizer: createLocalRunAuthorizer() }, params)
        )._unsafeUnwrap();

        expect(outcome).toEqual({ kind: "running" });
        expect(presentResult(await rowOf("src2"))).toEqual(newer);
    });

    it("gives no header and no value of a file that another one replaced after the listing", async () => {
        const indexRootId = "replaced";
        const seenIn = [{ kind: "column" as const, path: `/project/${indexRootId}/notes.csv`, column: "dose", values: null }];
        const view: ResolveProjectView = () =>
            Promise.resolve({
                project: { indexRoots: [{ indexRootId, name: indexRootId, root: { hostPath: "/unused" }, protected: false }] },
                output: null,
                outputsProtected: false,
                siblings: [],
            });
        const refreshOver = async (files: HostFiles): Promise<string> => {
            const deps = {
                ...QUIET_LOOK,
                pool,
                workspaceFs: createWorkspaceFilesystem({ files, resolveProjectView: view }),
                resolveProjectView: view,
                runAuthorizer: createLocalRunAuthorizer(),
            };
            const params = { identity: { user: "embedder", org: "org-1" }, auth: makeLocalAuth(), indexRootId };
            expect((await refreshIndexRootFacts(deps, params))._unsafeUnwrap().kind).toBe("updated");
            const { rows } = await pool.query(
                `SELECT header_columns AS columns FROM cortex_group_notes WHERE owner_id = $1
                 UNION ALL SELECT columns FROM cortex_listed_files WHERE index_root_id = $1`,
                [indexRootId],
            );
            return JSON.stringify([rows, presentResult(await rowOf(indexRootId))]);
        };
        const tables = (column: string, version: string): HostFiles => {
            const files = { "t/a1.csv": `gene,${column}\nTP53,1\n`, "t/a2.csv": `gene,${column}\nTP53,1\n`, "notes.csv": `dose\n${column}\n` };
            return memoryHost(files, Object.fromEntries(Object.keys(files).map((path) => [path, version]))).host;
        };
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        const first = await refreshOver(tables("open_1", "1"));
        expect(first.split("open_1").length).toBeGreaterThan(2);
        const overview = { summary: "Tables.", organism: null, varies: [{ name: "dose", seenIn }] };
        await completeProfileOfSource(pool, indexRootId, { ...presentResult(await rowOf(indexRootId)), overview }, "wf-replaced");
        const listed = tables("open_2", "2");

        // The drive is listed as one tree, and a read finds the version of its file in its folder.
        const later = tables("shut_3", "3");
        const replaced = await refreshOver({ ...later, list: (session, query) => (query.recursive ? listed : later).list(session, query) });

        expect(replaced).not.toContain("shut_3");
        expect(replaced).toContain('"name":"dose"');
    });

    it.each(["read", "list", "refused list"] as const)(
        "gives absent, and makes no row, when a removal deletes the row at the %s of the refresh",
        async (moment) => {
            await stage("src2", { "counts.csv": "gene,s9\nTP53,1\n" });
            const deps = diskReads({ resolveProjectView, resolveWorkspaceRoot: noAnalysis });
            const removed = () => fromSafePromise(deleteIndexRootProfiles(pool, ["src2"]).unwrapOr(0));
            const files: HostFiles =
                moment === "read"
                    ? { ...deps.files, read: (...args) => removed().andThen(() => deps.files.read(...args)) }
                    : {
                          ...deps.files,
                          list: (...args) =>
                              removed().andThen(() =>
                                  moment === "list"
                                      ? deps.files.list(...args)
                                      : errAsync({ type: "read_failed" as const, op: "hostFiles.list", cause: new Error("the drive is gone") }),
                              ),
                      };
            const workspaceFs = createWorkspaceFilesystem({ ...deps, files });
            (await ensureIndexRootRow(pool, "src2"))._unsafeUnwrap();
            const params = { identity: { user: "embedder", org: "org-1" }, auth: makeLocalAuth(), indexRootId: "src2" };

            const outcome = await refreshIndexRootFacts(
                { ...QUIET_LOOK, pool, workspaceFs, resolveProjectView, runAuthorizer: createLocalRunAuthorizer() },
                params,
            );

            expect(outcome._unsafeUnwrap()).toEqual({ kind: "absent" });
            expect((await readIndexRootProfiles(pool, ["src2"]))._unsafeUnwrap()).toEqual([]);
        },
    );

    it.each<[string, HostFiles, [string, UnreadIndexRootReason][]]>([
        ["complete", memoryHost({ "f0.csv": "x" }).host, []],
        ["truncated", endlessHost({ "f0.csv": "x" }, "cells"), [["dead-truncated", "failed"]]],
    ])("after a %s listing over a dead attempt that never started, gives the index root to a search as it should", async (kind, files, found) => {
        const indexRootId = `dead-${kind}`;
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        (await recordIndexRootListing(pool, indexRootId, "2026-01-01T00:00:00.000Z"))._unsafeUnwrap();
        await startSourceProfile(pool, indexRootId);
        await pool.query("UPDATE dbos.workflow_status SET status = 'ERROR' WHERE workflow_uuid = $1", [`wf-${indexRootId}`]);
        const view: ResolveProjectView = () =>
            Promise.resolve({
                project: { indexRoots: [{ indexRootId, name: indexRootId, root: { hostPath: "/unused" }, protected: false }] },
                output: null,
                outputsProtected: false,
                siblings: [],
            });
        const deps = {
            ...QUIET_LOOK,
            pool,
            workspaceFs: createWorkspaceFilesystem({ files, resolveProjectView: view }),
            resolveProjectView: view,
            runAuthorizer: createLocalRunAuthorizer(),
        };

        const params = { identity: { user: "embedder", org: "org-1" }, auth: makeLocalAuth(), indexRootId };
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        expect((await refreshIndexRootFacts(deps, params))._unsafeUnwrap().kind).toBe("updated");

        expect([...(await queryUnreadIndexRoots(pool, [indexRootId]))._unsafeUnwrap()]).toEqual(found);
    });

    it("changes nothing of a profile that runs", async () => {
        await stage("src3", { "counts.csv": "gene,s1\nTP53,1\n" });
        await startSourceProfile(pool, "src3");
        const before = await rowOf("src3");

        expect(await refresh("src3")).toEqual({ kind: "running" });
        expect(await rowOf("src3")).toEqual(before);
    });
});

function presentResult(row: IndexRootProfile): DataProfileResult {
    if (row.result === null) throw new Error("the row holds no result");
    return row.result;
}
