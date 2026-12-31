/** The files that a preview, a look, and a record opened, over the production resolver, its cache, and a workspace on disk. */

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Pool } from "pg";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import { computeSha256 } from "../../../lib/fs-helpers.js";
import { createThreadStore } from "../../../memory/thread-store.js";
import type { DraftDocument } from "../../../report-model/draft.js";
import { createArtifactReadStore, createProductionResolver } from "../../../report-model/production-resolver.js";
import type { ReferenceResolver, ReportResolverScope } from "../../../report-model/reference-resolver.js";
import { resolveReportAssetFromInstallation } from "../../../report-render/asset-lookup.js";
import { upsertAnalysis } from "../../../state/analyses.js";
import { createReportVersionStore } from "../../../state/report-versions.js";
import { readAccessOver } from "../../../workspace/__fixtures__/read-access.js";
import { readsOf } from "../../__fixtures__/reads.js";
import type { Tool } from "../../define-tool.js";
import { memorySession, SESSION_ANALYSIS_ID, sessionContext } from "../__fixtures__/session.js";
import { createLookAtBlockTool, createPreviewReportTool, createRecordVersionTool } from "../index.js";

const THREAD = "t1";
const DERIVED = `report-sessions/${THREAD}/derived/by_group.csv`;
const FILES = { "data/de.csv": "gene,padj\nTP53,0.004\n", [DERIVED]: "group,n\na,5\n", "figures/blot.png": "PNG" };
const hashOf = (content: string): string => computeSha256(Buffer.from(content));
const pinOf = (path: string, content: string): { path: string; hash: string } => ({ path, hash: hashOf(content) });
const DE = pinOf("data/de.csv", FILES["data/de.csv"]);
const BY_GROUP = pinOf(DERIVED, "group,n\na,5\n");
const BLOT = pinOf("figures/blot.png", FILES["figures/blot.png"]);

const DRAFT: DraftDocument = {
    title: "Report",
    sections: [
        {
            kind: "section",
            id: "s1",
            title: "Intro",
            blocks: [
                { kind: "table", id: "de", binding: { kind: "artifact-table", ...DE } },
                { kind: "table", id: "groups", binding: { kind: "artifact-table", ...BY_GROUP } },
                { kind: "figure", id: "blot", binding: { kind: "artifact-file", ...BLOT }, caption: "A blot" },
            ],
        },
    ],
};

let root: string;
let pool: Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("pinned_reads"));
    (await upsertAnalysis(pool, SESSION_ANALYSIS_ID))._unsafeUnwrap();
    const threads = createThreadStore(pool);
    (await threads.createThread({ userId: "u-1", threadId: "parent", analysisId: SESSION_ANALYSIS_ID }))._unsafeUnwrap();
    const report = { userId: "u-1", threadId: THREAD, analysisId: SESSION_ANALYSIS_ID, type: "report", parentThreadId: "parent", parentSeq: 1 } as const;
    (await threads.createThread(report))._unsafeUnwrap();
});

afterAll(() => drop());

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pinned-reads-"));
    for (const [path, content] of Object.entries(FILES)) await Bun.write(join(root, path), content);
});

afterEach(() => rm(root, { recursive: true, force: true }));

/** The tools of one session, which share the cache of the reads as the assembly shares it. */
function sessionTools(): Record<"look_at_block" | "preview_report" | "record_report_version", Tool> {
    const artifacts = Object.fromEntries([DE, BY_GROUP, BLOT].map(({ path, hash }) => [path, { hash }]));
    const derivation = { outputPath: DERIVED, outputHash: BY_GROUP.hash, sources: [DE], scriptHash: hashOf("code"), script: "code" };
    const { gateway } = memorySession(THREAD, DRAFT, { artifacts }, [derivation]);
    const readAccess = readAccessOver(root);
    const readCache = createArtifactReadStore().forAnalysis(SESSION_ANALYSIS_ID);
    const makeResolver = ({ session, onRead }: ReportResolverScope): Promise<ReferenceResolver> =>
        Promise.resolve(createProductionResolver({ readAccess, session, readCache, onRead }));
    const deps = { gateway, readAccess, makeResolver };
    return {
        look_at_block: createLookAtBlockTool({ ...deps, resolveAsset: resolveReportAssetFromInstallation }),
        preview_report: createPreviewReportTool(deps),
        record_report_version: createRecordVersionTool({
            ...deps,
            pool,
            store: createReportVersionStore({ pool }),
            threads: createThreadStore(pool),
            resolveWorkspaceRoot: () => Promise.resolve(root),
        }),
    };
}

/** What the log must have of a whole read of each file as it is now, in the order of the paths. */
async function wholeReads(contents: Readonly<Record<string, string>>): Promise<unknown[]> {
    const paths = Object.keys(contents).sort();
    const found = (await readAccessOver(root).findEach(sessionContext(THREAD).ctx.session, paths))._unsafeUnwrap();
    return paths.map((path, index) => {
        const outcome = found[index];
        if (outcome?.kind !== "file") throw new Error(`no file at ${path}`);
        const content = contents[path] ?? "";
        return { path, read: { version: outcome.file.version, size: content.length, part: { digest: hashOf(content) } } };
    });
}

const byPath = <T extends { readonly path: string }>(reads: readonly T[]): T[] => [...reads].sort((a, b) => (a.path < b.path ? -1 : 1));

test.each([
    ["look_at_block", { blockIds: ["blot"] }, "looked"],
    ["preview_report", {}, "rendered"],
    ["record_report_version", {}, "recorded"],
] as const)("%s says each pinned file that it opened, also when the process has the file from an earlier call", async (id, input, outcome) => {
    const tool = sessionTools()[id];
    const expected = await wholeReads(FILES);

    for (const _call of ["from the disk", "from the cache"]) {
        const result = await tool.execute(input, sessionContext(THREAD).ctx);
        expect(result._unsafeUnwrap()).toMatchObject({ outcome });
        expect(byPath(readsOf(result))).toMatchObject(expected);
    }
});

test("a table that changed after the pin is a read of its new content, because the answer says that it changed", async () => {
    const { preview_report } = sessionTools();
    const changed = { ...FILES, "data/de.csv": "gene,padj\nTP53,0.9\n" };
    await Bun.write(join(root, "data/de.csv"), changed["data/de.csv"]);

    const result = await preview_report.execute({}, sessionContext(THREAD).ctx);

    expect(result._unsafeUnwrap()).toMatchObject({ outcome: "unresolved-references", unresolved: [{ blockId: "de", failure: { reason: "hash-mismatch" } }] });
    expect(byPath(readsOf(result))).toMatchObject(await wholeReads(changed));
});
