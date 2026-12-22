/**
 * The free facts of an index root: over an authored scan, which groups keep their description and which wait for one,
 * and over a staged folder and the database, the row that a refresh writes and that `inspect_data_profile` reads.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { DataProfileGroup, DataProfileResult } from "../../contracts/data-profile.js";
import { detectSets } from "../../input-scan/detect-sets.js";
import { buildSetMenu } from "../../input-scan/menu.js";
import type { HeaderReadout, ScannedFile } from "../../input-scan/types.js";
import { presentFind } from "../../lib/present.js";
import type { GroupAnnotationInput } from "../../schemas/data-profile-schemas.js";
import { writeIndexRootFiles } from "../../state/index-root-files.js";
import { claimIndexRootProfile, completeIndexRootProfile, readIndexRootProfiles, type IndexRootProfile } from "../../state/index-root-profiles.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { createInspectDataProfileTool } from "../../tools/research/inspect-data-profile.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { ResolveProjectView } from "../../workspace/project-view.js";
import { createReadAccess } from "../../workspace/read-access.js";
import { absorbRecipe } from "../data-profile-absorb.js";
import { resolveProfileSubmission } from "../data-profile-resolve.js";
import { factsProfile, indexRootNeedsProfile, refreshIndexRootFacts, type IndexRootFacts } from "../index-root-facts.js";

const ROOT = "/project/src1";

const file = (path: string, format: string): ScannedFile => ({ path: `${ROOT}/${path}`, size: 100, extensions: [format], format });
const reads = (count: number): ScannedFile[] => Array.from({ length: count }, (_, i) => file(`raw/S00${i + 1}.fastq`, "fastq"));
const NOTES = file("notes.md", "markdown");
const META = file("meta.csv", "csv");

function scanOf(files: readonly ScannedFile[]) {
    const detected = detectSets(files);
    return { detected, menu: buildSetMenu(detected) };
}

function facts(files: readonly ScannedFile[], prior: DataProfileResult | null, headers: readonly HeaderReadout[] = []): DataProfileResult {
    return factsProfile({
        prior,
        scanned: scanOf(files),
        root: ROOT,
        headers: new Map(headers.map((header) => [header.path, header])),
        inputSignature: { count: files.length, digest: "d" },
        profiledAt: "2026-01-01T00:00:00.000Z",
    });
}

/** The profile that a model gave: it described the reads and the notes. */
function describedProfile(files: readonly ScannedFile[]): DataProfileResult {
    const { detected, menu } = scanOf(files);
    const about = (name: string): GroupAnnotationInput => ({
        name,
        memberRepresents: `one of ${name}`,
        description: `What ${name} holds.`,
        role: "data",
        category: "sequencing-reads",
    });
    const resolution = resolveProfileSubmission(
        {
            operations: [
                { op: "use", setId: presentFind(menu.sets, (set) => set.pathTemplate.includes("raw")).id, group: about("reads") },
                { op: "group", paths: [NOTES.path], group: about("notes") },
            ],
            analysisSummary: "Reads of a study.",
            domain: "genomics",
            organism: null,
        },
        detected,
        menu,
    );
    expect(resolution.errors).toEqual([]);
    return {
        summary: "Reads of a study.",
        groups: resolution.groups.map(({ memberPaths, ...group }) => {
            void memberPaths;
            return group;
        }),
        partition: resolution.partition,
        recipe: [...resolution.recipe],
        profiledAt: "2025-01-01T00:00:00.000Z",
    };
}

const shape = (result: DataProfileResult) =>
    (result.groups ?? []).map((group: DataProfileGroup) => ({ name: group.name, files: group.fileCount, described: group.described !== false }));

describe("the facts of a folder with no profile", () => {
    const result = facts([...reads(4), META], null, [{ path: META.path, fields: { columns: "sample, dose" } }]);

    it("gives each group with its path below the folder, its count, and its bytes, and says that it has no description", () => {
        expect(shape(result)).toEqual([
            { name: "raw/S<digits:3>.fastq", files: 4, described: false },
            { name: "meta.csv", files: 1, described: false },
        ]);
        expect(result.groups?.every((group) => group.memberRepresents === "a file with no description yet")).toBe(true);
        expect(result.partition?.keptFiles).toBe(5);
    });

    it("gives the header that the host read", () => {
        expect(result.groups?.find((group) => group.name === "meta.csv")?.header).toEqual({ path: META.path, fields: { columns: "sample, dose" } });
    });

    it("needs a profile, and its absorb gives every file to the model", () => {
        expect(indexRootNeedsProfile({ status: "completed", result })).toBe(true);
        const { detected, menu } = scanOf([...reads(4), META]);
        expect(absorbRecipe(result, detected, menu).kind).toBe("none");
    });
});

describe("the facts of a folder that a model described", () => {
    const prior = describedProfile([...reads(4), NOTES]);

    it("keeps each description over a new sample of a known set, and needs no profile", () => {
        const result = facts([...reads(6), NOTES], prior);

        expect(shape(result)).toEqual([
            { name: "reads", files: 6, described: true },
            { name: "notes", files: 1, described: true },
        ]);
        expect(result.summary).toBe("Reads of a study.");
        expect(indexRootNeedsProfile({ status: "completed", result })).toBe(false);
    });

    it("gives a new file as not described, and only that file is new to the next profile", () => {
        const files = [...reads(4), NOTES, META];
        const result = facts(files, prior);

        expect(shape(result).filter((group) => !group.described)).toEqual([{ name: "meta.csv", files: 1, described: false }]);
        expect(indexRootNeedsProfile({ status: "completed", result })).toBe(true);
        const { detected, menu } = scanOf(files);
        const absorb = absorbRecipe(result, detected, menu);
        expect(absorb.kind === "partial" ? absorb.delta : absorb.kind).toEqual([META.path]);
    });

    it("keeps the description of each other group when a file of one group goes", () => {
        expect(shape(facts(reads(4), prior))).toEqual([{ name: "reads", files: 4, described: true }]);
    });

    it("keeps a file that the model left unclassified out of the files that need a description", () => {
        const { detected, menu } = scanOf([...reads(4), NOTES, META]);
        const absorbed = absorbRecipe(prior, detected, menu);
        if (absorbed.kind !== "partial") throw new Error(absorbed.kind);
        const judged: DataProfileResult = { ...prior, recipe: [...absorbed.resolution.recipe] };

        const result = facts([...reads(4), NOTES, META], judged);

        expect(indexRootNeedsProfile({ status: "completed", result })).toBe(false);
        expect(result.partition?.unclassifiedFiles).toBe(1);
    });
});

describe("indexRootNeedsProfile", () => {
    it("asks for a profile of a failed row and of no row, and not of a row that runs or that holds no file", () => {
        expect(indexRootNeedsProfile(undefined)).toBe(true);
        expect(indexRootNeedsProfile({ status: "failed", result: null })).toBe(true);
        expect(indexRootNeedsProfile({ status: "running", result: null })).toBe(false);
        expect(indexRootNeedsProfile({ status: "completed", result: null })).toBe(false);
    });
});

describe("refreshIndexRootFacts over a staged folder", () => {
    let pool: Pool;
    let drop: () => Promise<void>;
    let root: string;

    const resolveProjectView: ResolveProjectView = () =>
        Promise.resolve({
            project: { indexRoots: ["src1", "src2", "src3"].map((id) => ({ indexRootId: id, name: id, root: { hostPath: join(root, id) } })) },
            siblings: [],
        });
    const noAnalysis = (): Promise<string> => Promise.reject(new Error("no analysis is read"));

    async function stage(indexRootId: string, files: Record<string, string>): Promise<void> {
        for (const [path, content] of Object.entries(files)) {
            const target = join(root, indexRootId, "files", path);
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, content);
        }
        const records = Object.entries(files).map(([path, content]) => ({
            path,
            versionTag: "v1",
            sizeBytes: Buffer.byteLength(content),
            sha256: "0".repeat(64),
        }));
        (await writeIndexRootFiles(pool, indexRootId, records))._unsafeUnwrap();
    }

    async function refresh(indexRootId: string): Promise<IndexRootFacts> {
        const deps = { pool, workspaceFs: createWorkspaceFilesystem({ resolveProjectView, resolveWorkspaceRoot: noAnalysis }), resolveProjectView };
        return (await refreshIndexRootFacts(deps, { identity: { user: "embedder", org: "org-1" }, auth: makeLocalAuth(), indexRootId }))._unsafeUnwrap();
    }

    async function rowOf(indexRootId: string): Promise<IndexRootProfile> {
        return presentFind((await readIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap(), (row) => row.indexRootId === indexRootId);
    }

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("index-root-facts"));
        root = await mkdtemp(join(tmpdir(), "harness-index-root-facts-"));
    });

    afterAll(async () => {
        await drop();
        await rm(root, { recursive: true, force: true });
    });

    it("gives the first facts of a folder to inspect_data_profile, with the columns of a table", async () => {
        await stage("src2", { "counts.csv": "gene,s1,s2\nTP53,1,2\n" });

        expect(await refresh("src2")).toEqual({ kind: "updated", undescribed: 1 });

        const tool = createInspectDataProfileTool(pool, createReadAccess({ resolveWorkspaceRoot: noAnalysis, resolveProjectView }));
        const output = (await tool.execute({ scope: "groups" }, makeToolContext().ctx))._unsafeUnwrap();
        const wire = JSON.stringify(output);
        expect(wire).toContain("/project/src2/counts.csv");
        expect(wire).toContain("gene");
        expect(wire).toContain('"described":false');
    });

    it("keeps the description of a group and adds a new file as not described", async () => {
        const fastq = (n: number) => `@r${n}\nACGT\n+\nIIII\n`;
        await stage("src1", { ...Object.fromEntries([1, 2, 3, 4].map((n) => [`raw/S00${n}.fastq`, fastq(n)])), "notes.md": "# Notes\n" });
        (await claimIndexRootProfile(pool, "src1", "wf-1"))._unsafeUnwrap();
        (await completeIndexRootProfile(pool, "src1", "wf-1", describedProfile([...reads(4), NOTES])))._unsafeUnwrap();
        await stage("src1", { "meta.csv": "sample,dose\n1,2\n" });

        expect(await refresh("src1")).toEqual({ kind: "updated", undescribed: 1 });

        const row = await rowOf("src1");
        expect(shape(presentResult(row))).toEqual([
            { name: "reads", files: 4, described: true },
            { name: "notes", files: 1, described: true },
            { name: "meta.csv", files: 1, described: false },
        ]);
        expect(Object.keys(presentResult(row).groups?.at(-1)?.header?.fields ?? {})).toContain("columns");
        expect(indexRootNeedsProfile(row)).toBe(true);
    });

    it("changes nothing of a profile that runs", async () => {
        await stage("src3", { "counts.csv": "gene,s1\nTP53,1\n" });
        (await claimIndexRootProfile(pool, "src3", "wf-1"))._unsafeUnwrap();
        const before = await rowOf("src3");

        expect(await refresh("src3")).toEqual({ kind: "running" });
        expect(await rowOf("src3")).toEqual(before);
    });
});

function presentResult(row: IndexRootProfile): DataProfileResult {
    if (row.result === null) throw new Error("the row holds no result");
    return row.result;
}
