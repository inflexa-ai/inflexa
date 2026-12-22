/**
 * The reconcile of the reads of a step beyond its own tree: the files of the project and of other analyses. The
 * comment on `fillInputHashesFromDisk` gives the outcome of each read.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errAsync } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import { computeSha256File, fileSystemNowMs } from "../../lib/fs-helpers.js";
import { textOf } from "../../lib/unknown-text.js";
import { ProvenanceCollector } from "../../provenance/collector.js";
import { feedExecFrame } from "../../provenance/exec-frame.js";
import { writeDownloads, type DownloadRow } from "../../state/downloads.js";
import { ensureIndexRootRow } from "../../state/index-root-profiles.js";
import { upsertListedItems, type ListedItem } from "../../state/items.js";
import { insertStepExecution } from "../../state/step-executions.js";
import type { ProjectView } from "../../workspace/project-view.js";
import type { HostFiles } from "../../workspace/host-files.js";
import { createReadAccess, type ReadAccess } from "../../workspace/read-access.js";
import { reconcileManifestWithDisk } from "../reconcile-manifest.js";
import { memoryHost, type HostCalls } from "../../workspace/__fixtures__/read-access.js";

const RUN = "run-001";
const STEP = "de";

let base: string;
let pool: Pool;
let drop: () => Promise<void>;

const session: AgentSession = {
    identity: { user: "u-1", org: "org-1" },
    scope: { kind: "analysis", analysisId: "A", projectId: "P" },
    provenance: { agentId: "step-agent", callPath: ["step-agent"] },
    auth: makeLocalAuth(),
};

const rootOf = (id: string): string => join(base, "analyses", id);

const view: ProjectView = {
    project: { indexRoots: [{ indexRootId: "s1", name: "Raw", root: { hostPath: "/unused" } }] },
    output: null,
    siblings: [{ analysisId: "B", name: "Cohort B", output: null }],
};

/** The calls of the view port since the last reconcile started. */
let portCalls = 0;

/** The project files that the host holds, by path, each with its version. No byte of them is read. */
type Held = Readonly<Record<string, string>>;

function accessOver(held: Held, portView: ProjectView, host: Partial<HostFiles> = {}): { readonly access: ReadAccess; readonly calls: HostCalls } {
    const memory = memoryHost(Object.fromEntries(Object.keys(held).map((path) => [path, ""])), held);
    const resolveProjectView = (): Promise<ProjectView> => {
        portCalls++;
        return Promise.resolve(portView);
    };
    return { access: createReadAccess({ files: { ...memory.host, ...host }, resolveProjectView }), calls: memory.calls };
}

const file = (path: string, version: string, sizeBytes: number): ListedItem => ({
    kind: "file",
    path,
    version,
    sizeBytes,
    format: null,
    columns: null,
    modifiedAt: "2026-01-01T00:00:00.000Z",
});

const dataset = (kind: "zarr" | "10x" | "indexed" | "dicom", path: string, version: string, sizeBytes: number, members: number): ListedItem => ({
    ...file(path, version, sizeBytes),
    kind: "dataset",
    dataset: kind,
    members,
});

async function listed(indexRootId: string, items: readonly ListedItem[]): Promise<void> {
    (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
    (await upsertListedItems(pool, { kind: "index_root", indexRootId }, items))._unsafeUnwrap();
}

/** Start a step. Its start has the resolution of a millisecond, thus the writes around it wait for the next one. */
async function startStep(stepId: string): Promise<void> {
    await Bun.sleep(5);
    (await insertStepExecution(pool, { runId: RUN, stepId, analysisId: "A", wave: 0, agentId: "step-agent" }))._unsafeUnwrap();
    await Bun.sleep(5);
}

beforeAll(async () => {
    ({ pool, drop } = await withSchema("reconcile_beyond"));
    base = await mkdtemp(join(tmpdir(), "reconcile-beyond-"));
    await mkdir(join(rootOf("A"), "runs", RUN, STEP, "work"), { recursive: true });
});

afterAll(async () => {
    await drop();
    await rm(base, { recursive: true, force: true });
});

type Reads = {
    readonly startedAtFsMs?: number;
    readonly stepId?: string;
    readonly portView?: ProjectView;
    readonly held?: Held;
    readonly host?: Partial<HostFiles>;
    /** The project files that a read tool read whole, with the hash of their bytes. */
    readonly toolReads?: readonly string[];
};

/** Feed one exec that read `reads`, and reconcile the step. */
async function reconcileReads(
    reads: readonly string[],
    { startedAtFsMs = Date.now(), stepId = STEP, portView = view, held = {}, host, toolReads = [] }: Reads = {},
) {
    const logger = createCapturingLogger();
    const collector = new ProvenanceCollector({ stepId, runId: RUN });
    for (const path of toolReads) collector.trackInputAccess("/A", path, { hash: `sha256:${"a".repeat(64)}`, size: 1 });
    feedExecFrame({
        collector,
        mountRoot: "/A",
        command: ["python3", "de.py"],
        exitCode: 0,
        durationMs: 1,
        provenance: { disabled: false, reads: reads.map((path) => ({ path, layers: ["python"] })), writes: [], deletes: [] },
    });
    const { access, calls } = accessOver(held, portView, host);
    const resolved = (await access.view(session))._unsafeUnwrap();
    portCalls = 0;
    await reconcileManifestWithDisk({
        workspaceRoot: rootOf("A"),
        resourceId: "A",
        runId: RUN,
        stepId,
        agentId: "step-agent",
        manifest: [],
        collector,
        beyond: { pool, view: resolved, readAccess: access, session, resolveWorkspaceRoot: (id) => Promise.resolve(rootOf(id)), startedAtFsMs },
        logger,
    });
    const dropped = logger.records
        .filter((record) => record.fields.dropSite !== undefined)
        .map((record) => `${textOf(record.fields.dropSite)} ${textOf(record.fields.path)}`);
    return { inputs: collector.getTrackedInputs(), dropped, calls };
}

describe("the reconcile of a project read", () => {
    it("names the version and the size of the item, and reads no byte of the file", async () => {
        await listed("s1", [file("raw/a.fastq", "v7", 10_000_000_000)]);
        await startStep(STEP);

        const { inputs, calls } = await reconcileReads(["/project/s1/raw/a.fastq"], { held: { "raw/a.fastq": "v7" } });

        expect(inputs).toEqual([
            {
                path: "/project/s1/raw/a.fastq",
                hash: "version:v7",
                size: 10_000_000_000,
                source: "project",
                stepId: undefined,
                runId: undefined,
                fileId: undefined,
            },
        ]);
        expect(calls).toEqual({ lists: ["raw"], ranges: [] });
    });

    it("names the same version for a file that a read tool read whole", async () => {
        await listed("s1", [file("raw/tool.csv", "v1", 4)]);
        await startStep("tool");

        const { inputs } = await reconcileReads([], { stepId: "tool", held: { "raw/tool.csv": "v1" }, toolReads: ["/project/s1/raw/tool.csv"] });

        expect(inputs.map(({ hash, size }) => ({ hash, size }))).toEqual([{ hash: "version:v1", size: 4 }]);
    });

    it("drops a file that changed during the step, a file that changed with no trigger, a file that is gone, and a file with no item", async () => {
        await listed("s1", [file("raw/during.csv", "v1", 5), file("raw/quiet.csv", "v1", 5), file("raw/gone.csv", "v1", 5)]);
        await startStep("changes");
        await listed("s1", [file("raw/during.csv", "v2", 6)]);
        const names = ["during", "quiet", "gone", "none"].map((name) => `/project/s1/raw/${name}.csv`);

        const { inputs, dropped } = await reconcileReads(names, {
            stepId: "changes",
            held: { "raw/during.csv": "v2", "raw/quiet.csv": "v2", "raw/none.csv": "v1" },
        });

        expect(inputs).toEqual([]);
        expect(dropped).toEqual(names.map((path) => `project-version ${path}`));
    });

    it("names the version of the dataset for each of its members, and lists no folder", async () => {
        await listed("s1", [dataset("zarr", "cells", "digest-cells", 900, 4), dataset("indexed", "bam/s.bam", "digest-bam", 70, 2)]);
        await startStep("datasets");
        const reads = ["cells/c/0/0", "cells/zarr.json", "bam/s.bam", "bam/s.bam.bai", "bam/s.bai"].map((path) => `/project/s1/${path}`);

        const { inputs, calls } = await reconcileReads(reads, { stepId: "datasets" });

        expect(inputs.map(({ path, hash, size }) => [path, hash, size])).toEqual([
            [reads[0], "version:digest-cells", 900],
            [reads[1], "version:digest-cells", 900],
            [reads[2], "version:digest-bam", 70],
            [reads[3], "version:digest-bam", 70],
            [reads[4], "version:digest-bam", 70],
        ]);
        expect(calls.lists).toEqual([]);
    });

    it("gives the version of a 10x folder and of a DICOM folder only to their members", async () => {
        await listed("s1", [dataset("10x", "tenx", "digest-10x", 90, 3), dataset("dicom", "ct", "digest-ct", 80, 2)]);
        await startStep("members");
        const members = ["tenx/matrix.mtx.gz", "tenx/genes.tsv", "ct/1.dcm", "ct/2.DCM"].map((path) => `/project/s1/${path}`);
        const others = ["tenx/late.csv", "tenx/old/matrix.mtx.gz", "ct/readme.txt", "ct/other/1.dcm"].map((path) => `/project/s1/${path}`);

        const { inputs, dropped } = await reconcileReads([...members, ...others], { stepId: "members" });

        expect(inputs.map(({ path, hash }) => `${path} ${hash}`)).toEqual([
            "/project/s1/tenx/matrix.mtx.gz version:digest-10x",
            "/project/s1/tenx/genes.tsv version:digest-10x",
            "/project/s1/ct/1.dcm version:digest-ct",
            "/project/s1/ct/2.DCM version:digest-ct",
        ]);
        expect(dropped).toEqual(others.map((path) => `project-version ${path}`));
    });

    it("gives no version of a data file to an index with no item", async () => {
        await listed("s1", [file("lone/s.bam", "v1", 60)]);
        await startStep("lone");

        const { dropped } = await reconcileReads(["/project/s1/lone/s.bam.bai"], { stepId: "lone", held: { "lone/s.bam": "v1", "lone/s.bam.bai": "v1" } });

        expect(dropped).toEqual(["project-version /project/s1/lone/s.bam.bai"]);
    });

    it("gives no edge for a read of a source that the view does not hold, also when the source has an item", async () => {
        await listed("s2", [file("raw/b.fastq", "v1", 7)]);
        await startStep("qc");

        const { inputs, dropped } = await reconcileReads(["/project/s2/raw/b.fastq"], { stepId: "qc", held: { "raw/b.fastq": "v1" } });

        expect(inputs).toEqual([]);
        expect(dropped).toEqual(["project-out-of-view /project/s2/raw/b.fastq"]);
    });

    it("drops the edges and ends the step when the host gives no listing", async () => {
        await listed("s1", [file("raw/down.csv", "v1", 5)]);
        await startStep("down");
        const list: HostFiles["list"] = () => errAsync({ type: "read_failed", op: "hostFiles.list", cause: new Error("the host is down") });

        const { inputs, dropped } = await reconcileReads(["/project/s1/raw/down.csv"], { stepId: "down", host: { list } });

        expect(inputs).toEqual([]);
        expect(dropped).toEqual(["project-version /project/s1/raw/down.csv"]);
    });
});

describe("the reconcile of a read of a downloaded file", () => {
    const row = (path: string, version: string, sizeBytes: number): DownloadRow => ({
        indexRootId: "s1",
        path,
        version,
        sizeBytes,
        requestKey: path,
        requestPath: path,
        requestFiles: 1,
        source: { kind: "url", url: `https://example.org/${path}` },
        analysisId: "B",
    });

    it("names the source, also for a file that the step downloaded, and no source for a file that changed after its download", async () => {
        await listed("s1", [file("web/before.fa", "v1", 11), file("web/edited.fa", "v2", 13), dataset("10x", "web/tenx", "digest-tenx", 90, 3)]);
        await startStep("fetch");
        (
            await writeDownloads(pool, [
                row("web/before.fa", "v1", 11),
                row("web/during.fa", "v1", 12),
                row("web/edited.fa", "v1", 9),
                row("web/tenx/matrix.mtx", "v1", 80),
            ])
        )._unsafeUnwrap();
        const held = { "web/before.fa": "v1", "web/during.fa": "v1", "web/edited.fa": "v2", "web/tenx/matrix.mtx": "v1" };

        const { inputs } = await reconcileReads(
            Object.keys(held).map((path) => `/project/s1/${path}`),
            { stepId: "fetch", held },
        );

        expect(inputs.map(({ path, hash, size, download }) => ({ path, hash, size, download }))).toEqual([
            { path: "/project/s1/web/before.fa", hash: "version:v1", size: 11, download: { kind: "url", url: "https://example.org/web/before.fa" } },
            { path: "/project/s1/web/during.fa", hash: "version:v1", size: 12, download: { kind: "url", url: "https://example.org/web/during.fa" } },
            { path: "/project/s1/web/edited.fa", hash: "version:v2", size: 13, download: undefined },
            {
                path: "/project/s1/web/tenx/matrix.mtx",
                hash: "version:v1",
                size: 80,
                download: { kind: "url", url: "https://example.org/web/tenx/matrix.mtx" },
            },
        ]);
    });
});

describe("the reconcile of a read of another analysis", () => {
    it("hashes an unchanged file of another analysis from its bytes, and marks its analysis, its run, and its step", async () => {
        const file = join(rootOf("B"), "runs", "r1", "qc", "work", "output", "qc.csv");
        await mkdir(join(file, ".."), { recursive: true });
        await writeFile(file, "gene,count\nTP53,42\n");
        await Bun.sleep(20);
        const start = await fileSystemNowMs(join(rootOf("A"), ".sandbox"));

        const { inputs } = await reconcileReads(["/B/runs/r1/qc/work/output/qc.csv"], { startedAtFsMs: start });

        expect(inputs).toEqual([
            {
                path: "/B/runs/r1/qc/work/output/qc.csv",
                hash: await computeSha256File(file),
                size: 19,
                source: "artifact",
                analysisId: "B",
                runId: "r1",
                stepId: "qc",
                fileId: undefined,
            },
        ]);
    });

    it("drops a file that is gone, a file that changed after the start, a modification time that was set back, and a named pipe, and does not wait", async () => {
        const dir = join(rootOf("B"), "conversation-sessions", "t1");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "changed.csv"), "old\n");
        await writeFile(join(dir, "set-back.csv"), "old\n");
        execFileSync("mkfifo", [join(dir, "pipe")]);
        await Bun.sleep(20);
        const start = await fileSystemNowMs(join(rootOf("A"), ".sandbox"));
        await Bun.sleep(20);
        await writeFile(join(dir, "changed.csv"), "new\n");
        await writeFile(join(dir, "set-back.csv"), "new\n");
        await utimes(join(dir, "set-back.csv"), new Date(start - 60_000), new Date(start - 60_000));

        const reads = ["gone.csv", "changed.csv", "set-back.csv", "pipe"].map((name) => `/B/conversation-sessions/t1/${name}`);
        const { inputs, dropped } = await reconcileReads(reads, { startedAtFsMs: start });

        expect(inputs).toEqual([]);
        const sites = ["other-analysis-unread", "other-analysis-changed", "other-analysis-changed", "other-analysis-unread"];
        expect(dropped).toEqual(reads.map((path, index) => `${sites[index] ?? ""} ${path}`));
    });

    it("attests the reads of other analyses and of the project with one call of the view port", async () => {
        const dir = join(rootOf("B"), "runs", "r2", "qc", "work", "output");
        await mkdir(dir, { recursive: true });
        const names = ["a.csv", "b.csv", "c.csv"];
        for (const name of names) await writeFile(join(dir, name), `${name}\n`);
        await Bun.sleep(20);
        await listed("s1", [file("raw/view.fastq", "v1", 3)]);
        await startStep("view");
        const start = await fileSystemNowMs(join(rootOf("A"), ".sandbox"));
        const reads = [...names.map((name) => `/B/runs/r2/qc/work/output/${name}`), "/project/s1/raw/view.fastq"];

        const { inputs } = await reconcileReads(reads, { startedAtFsMs: start, stepId: "view", held: { "raw/view.fastq": "v1" } });

        expect(inputs.map((input) => input.path).sort()).toEqual([...reads].sort());
        expect(portCalls).toBe(1);
    });

    it("gives no edge for a read of an analysis that the start view does not list", async () => {
        const file = join(rootOf("D"), "runs", "r1", "qc", "work", "output", "qc.csv");
        await mkdir(join(file, ".."), { recursive: true });
        await writeFile(file, "gene,count\nTP53,1\n");
        await Bun.sleep(20);
        const start = await fileSystemNowMs(join(rootOf("A"), ".sandbox"));

        const { inputs, dropped } = await reconcileReads(["/D/runs/r1/qc/work/output/qc.csv"], { startedAtFsMs: start });

        expect(inputs).toEqual([]);
        expect(dropped).toEqual(["other-analysis-unread /D/runs/r1/qc/work/output/qc.csv"]);
    });

    it("gives no edge for a read under a root that the view does not hold", async () => {
        const { inputs, dropped } = await reconcileReads(["/tmp/scratch.csv", "/C/runs/r1/qc/work/output/qc.csv"]);

        expect(inputs).toEqual([]);
        expect(dropped).toEqual(["other-analysis-unread /tmp/scratch.csv", "other-analysis-unread /C/runs/r1/qc/work/output/qc.csv"]);
    });
});
