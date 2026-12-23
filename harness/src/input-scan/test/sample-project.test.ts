/** The sample-project spec: the files, the datasets, and the groups by name of `sample-project/` are those of its manifest. */

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "bun:test";
import { z } from "zod";

import type { AgentSession } from "../../auth/types.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { presentGet } from "../../lib/present.js";
import { diskReads } from "../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { detectSets } from "../detect-sets.js";
import { listTree, scanListing } from "../scan.js";
import type { DetectedSets } from "../set-types.js";

const PROJECT = fileURLToPath(new URL("../../../sample-project/", import.meta.url));

const manifestSchema = z.object({
    entries: z.array(
        z.object({
            path: z.string(),
            dataset: z.enum(["zarr", "10x", "dicom"]).optional(),
            group: z.string().optional(),
            misfit: z.string().optional(),
            missing: z.array(z.string()).optional(),
            members: z.array(z.object({ path: z.string(), role: z.string(), size: z.number(), sha256: z.string() })),
        }),
    ),
});
const { entries } = parseJsonAs(await readFile(join(PROJECT, "manifest.json"), "utf8"), manifestSchema);

const byText = (a: string, b: string): number => (a < b ? -1 : 1);

describe("the files", () => {
    it("are each a member of one entry, with the size and the hash of the manifest", async () => {
        const found = await readdir(join(PROJECT, "files"), { recursive: true, withFileTypes: true });
        const held = await Promise.all(
            found
                .filter((item) => item.isFile())
                .map(async (item) => {
                    const path = join(item.parentPath, item.name);
                    const bytes = await readFile(path);
                    const sha256 = createHash("sha256").update(bytes).digest("hex");
                    return { path: path.slice(join(PROJECT, "files/").length).replaceAll("\\", "/"), size: bytes.length, sha256 };
                }),
        );
        const named = entries.flatMap(({ members }) => members.map(({ path, size, sha256 }) => ({ path, size, sha256 })));
        expect(held.sort((a, b) => byText(a.path, b.path))).toEqual(named.sort((a, b) => byText(a.path, b.path)));
    });
});

describe("the scan of the harness over the disk, with no model", () => {
    const session: AgentSession = {
        identity: { user: "sample-project", org: "org-1" },
        scope: { kind: "analysis", analysisId: "a1", projectId: "p1" },
        provenance: { agentId: "sample-project", callPath: [] },
        auth: {},
    };
    const below = (path: string): string => path.slice("files/".length);
    let listed: string[];
    let datasets: { path: string; dataset: string; members: string[] }[];
    let detected: DetectedSets;

    beforeAll(async () => {
        const reads = diskReads({ resolveWorkspaceRoot: () => Promise.resolve(PROJECT), resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) });
        const args = { session, fs: createWorkspaceFilesystem(reads), root: "files" };
        const listing = await listTree(args);
        datasets = listing.datasets.map(({ kind, path, members }) => ({
            path: below(path),
            dataset: kind,
            members: members.map((member) => below(member.path)).sort(byText),
        }));
        listed = [...listing.files, ...listing.datasets.flatMap(({ members }) => members)].map(({ path }) => below(path));
        detected = detectSets((await scanListing(args, listing)).files);
    });

    it("lists each file one time", () => {
        expect(listed.sort(byText)).toEqual(entries.flatMap(({ members }) => members.map(({ path }) => path)).sort(byText));
    });

    it("finds each dataset, with its kind and its members", () => {
        const expected = entries.flatMap(({ path, dataset, members }) =>
            dataset === undefined ? [] : [{ path, dataset, members: members.map((member) => member.path).sort(byText) }],
        );
        expect(datasets.sort((a, b) => byText(a.path, b.path))).toEqual(expected.sort((a, b) => byText(a.path, b.path)));
    });

    it("gives the groups of the names, also with an output that fits by accident", () => {
        const entryOf = new Map(entries.flatMap(({ path, members }) => [[path, path] as const, ...members.map((member) => [member.path, path] as const)]));
        const found = detected.sets
            .map(({ members }) => [...new Set(members.map((member) => presentGet(entryOf, below(member.path), "the entry of a member")))].sort(byText))
            // The two files of one imzML picture share a name, and they are one entry.
            .filter((paths) => paths.length > 1);
        const groups = new Map<string, string[]>();
        for (const { path, group } of entries) if (group !== undefined) groups.set(group, [...(groups.get(group) ?? []), path]);
        const expected = [...groups.values()].map((paths) => paths.sort(byText));
        const byFirst = (a: string[], b: string[]): number => byText(a[0] ?? "", b[0] ?? "");
        expect(found.sort(byFirst)).toEqual(expected.sort(byFirst));

        const misfits = entries.filter(({ misfit }) => misfit !== undefined).map(({ path }) => path);
        expect(misfits).toEqual(["plates/plate_025.csv"]);
        expect(groups.get("plates")).toContain("plates/plate_025.csv");
    });

    it("names each member of a group with no index file", () => {
        const found = detected.sets.flatMap(({ completeness }) =>
            completeness.incompleteSample.map(({ path, missingCompanions }) => ({ path: below(path), missing: missingCompanions })),
        );
        expect(found).toEqual(entries.flatMap(({ path, missing }) => (missing === undefined ? [] : [{ path, missing }])));
    });
});
