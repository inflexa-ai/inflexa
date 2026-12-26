/**
 * The reconcile of the reads of a step beyond its own tree: the files of the project and of other analyses. The
 * comment on `fillInputHashesFromDisk` gives the outcome of each read.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { createCapturingLogger, type CapturingLogger } from "../../__tests__/setup/logger.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import { computeSha256, computeSha256File, fileSystemNowMs } from "../../lib/fs-helpers.js";
import { textOf } from "../../lib/unknown-text.js";
import { ProvenanceCollector } from "../../provenance/collector.js";
import { feedExecFrame } from "../../provenance/exec-frame.js";
import type { InputRef } from "../../provenance/types.js";
import { writeDownloads, type DownloadRow } from "../../state/downloads.js";
import { ensureIndexRootRow } from "../../state/index-root-profiles.js";
import { replaceStepItems, upsertListedItems, upsertSynthesisItem, type ItemOf, type ListedItem, type StepItemShape } from "../../state/items.js";
import type { Querier } from "../../state/db.js";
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
    project: { indexRoots: [{ indexRootId: "s1", name: "Raw", root: { hostPath: "/unused" }, protected: false }] },
    output: null,
    outputsProtected: false,
    siblings: [{ analysisId: "B", name: "Cohort B", output: null, outputsProtected: false }],
};

/** The calls of the view port since the last reconcile started. */
let portCalls = 0;

/** The project files that the host holds, by path, each with its version. No byte of them is read. */
type Held = Readonly<Record<string, string>>;

function accessOver(
    held: Held,
    portView: ProjectView,
    stored: NonNullable<Reads["stored"]>,
    host: Partial<HostFiles> = {},
): { readonly access: ReadAccess; readonly calls: HostCalls } {
    const memory = memoryHost({ ...Object.fromEntries(Object.keys(held).map((path) => [path, ""])), ...stored }, held);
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

function dataset(kind: "zarr" | "10x" | "indexed" | "dicom", path: string, version: string, sizeBytes: number, members: number): ListedItem {
    const shape = kind === "dicom" ? { dataset: kind, anySliceName: false } : { dataset: kind };
    return { ...file(path, version, sizeBytes), ...shape, kind: "dataset", members };
}

async function listed(indexRootId: string, items: readonly ListedItem[]): Promise<void> {
    (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
    (await upsertListedItems(pool, { kind: "index_root", indexRootId }, items))._unsafeUnwrap();
}

const sha = (content: string): string => computeSha256(Buffer.from(content));

/** Register the outputs of a step of an analysis: files with their content, and Zarr stores with their size. */
async function registered(analysisId: string, stepId: string, files: Readonly<Record<string, string>>, stores: Readonly<Record<string, number>> = {}) {
    const itemOf = (path: string, sizeBytes: number, hash: string, shape: StepItemShape): ItemOf<"step"> => ({
        ...shape,
        path,
        sizeBytes,
        format: null,
        columns: null,
        origin: { by: "step", runId: "r1", stepId, stepTitle: stepId, role: "output", hash, artifactType: "output", template: null },
    });
    const items = [
        ...Object.entries(files).map(([path, content]) => itemOf(path, content.length, sha(content), { kind: "file" })),
        ...Object.entries(stores).map(([path, size]) => itemOf(path, size, sha("the digest of the store"), { kind: "dataset", dataset: "zarr", members: 2 })),
    ];
    (await replaceStepItems(pool, { kind: "analysis", analysisId, projectId: "P" }, { runId: "r1", stepId }, items))._unsafeUnwrap();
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
    /** The files of the analyses that only the storage of the host holds, by their path below the analysis. */
    readonly stored?: Readonly<Record<string, string | Uint8Array>>;
    /** The project files that a read tool read whole, with the hash of their bytes. */
    readonly toolReads?: readonly string[];
    readonly toolHash?: string;
    readonly db?: Querier;
    readonly logger?: CapturingLogger;
    readonly findDeadlineMs?: number;
};

/** Feed one exec that read `reads`, and reconcile the step. */
async function reconcileReads(
    reads: readonly string[],
    {
        startedAtFsMs = Date.now(),
        stepId = STEP,
        portView = view,
        held = {},
        stored = {},
        host,
        toolReads = [],
        toolHash = `sha256:${"a".repeat(64)}`,
        db = pool,
        logger = createCapturingLogger(),
        findDeadlineMs,
    }: Reads = {},
) {
    const collector = new ProvenanceCollector({ stepId, runId: RUN });
    for (const path of toolReads) collector.trackInputAccess("/A", path, { hash: toolHash, size: 1 });
    feedExecFrame({
        collector,
        mountRoot: "/A",
        command: ["python3", "de.py"],
        exitCode: 0,
        durationMs: 1,
        provenance: { disabled: false, reads: reads.map((path) => ({ path, layers: ["python"] })), writes: [], deletes: [] },
    });
    const { access, calls } = accessOver(held, portView, stored, host);
    await reconcileCollector(collector, access, { startedAtFsMs, stepId, db, logger, findDeadlineMs });
    const dropped = logger.records
        .filter((record) => record.fields.dropSite !== undefined)
        .map((record) => `${textOf(record.fields.dropSite)} ${textOf(record.fields.path)}`);
    return { inputs: collector.getTrackedInputs(), dropped, calls };
}

/** Reconcile the inputs of a collector, with no output. */
async function reconcileCollector(
    collector: ProvenanceCollector,
    access: ReadAccess,
    {
        startedAtFsMs = Date.now(),
        stepId = STEP,
        db = pool,
        logger,
        findDeadlineMs,
    }: Pick<Reads, "startedAtFsMs" | "stepId" | "db" | "logger" | "findDeadlineMs"> = {},
): Promise<void> {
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
        beyond: {
            pool: db,
            view: resolved,
            readAccess: access,
            session,
            resolveWorkspaceRoot: (id) => Promise.resolve(rootOf(id)),
            startedAtFsMs,
            findDeadlineMs,
        },
        logger,
    });
}

/** A host that gives the time when each file came to its path, by its path below its root, in milliseconds before now. */
function cameBefore(held: Held, msAgo: Readonly<Record<string, number>>, stored: NonNullable<Reads["stored"]> = {}): Partial<HostFiles> {
    const { host } = memoryHost({ ...Object.fromEntries(Object.keys(held).map((path) => [path, ""])), ...stored }, held);
    const now = Date.now();
    return {
        list: (viewSession, query) =>
            host.list(viewSession, query).map((page) => {
                if (page.kind !== "ok") return page;
                return { ...page, files: page.files.map((found) => ({ ...found, changedAt: new Date(now - (msAgo[found.path] ?? 0)).toISOString() })) };
            }),
    };
}

/** A database whose queries fail. */
const brokenDb: Querier = { query: () => Promise.reject(new Error("the database is down")) };

const recorded = (inputs: readonly InputRef[]) => inputs.map(({ path, hash, size }) => ({ path, hash, size }));

describe('a read that no item names (artifact-manifest spec, "Each read of a project file is recorded")', () => {
    const MINUTE = 60_000;

    it("scenario: An upload that a run uses at once", async () => {
        await startStep("upload");
        const held = { "new/counts.csv": "v1" };

        const { inputs, dropped, calls } = await reconcileReads(["/project/s1/new/counts.csv"], {
            stepId: "upload",
            held,
            host: cameBefore(held, { "new/counts.csv": MINUTE }),
        });

        expect(recorded(inputs)).toEqual([{ path: "/project/s1/new/counts.csv", hash: "version:v1", size: 0 }]);
        expect(dropped).toEqual([]);
        expect(calls.ranges).toEqual([]);
    });

    it("scenario: A file that changed after the start of the step", async () => {
        await listed("s1", [file("new/replaced.csv", "v1", 4)]);
        await startStep("late");
        const held = { "new/late.csv": "v2", "new/edge.csv": "v2", "new/replaced.csv": "v2" };
        const names = Object.keys(held).map((path) => `/project/s1/${path}`);

        const { inputs, dropped } = await reconcileReads(names, {
            stepId: "late",
            held,
            host: cameBefore(held, { "new/late.csv": -MINUTE, "new/edge.csv": 1_000, "new/replaced.csv": MINUTE }),
        });

        expect(recorded(inputs)).toEqual(names.map((path) => ({ path, hash: `unknown:${RUN}/late`, size: 0 })));
        expect(dropped).toEqual([]);
    });

    it("scenario: A file that is gone, and a path that was never there", async () => {
        await listed("s1", [file("new/gone.csv", "v1", 4)]);
        await startStep("gone");

        const { inputs, dropped } = await reconcileReads(["/project/s1/new/gone.csv", "/project/s1/new/never.csv", "/project/s1/new"], {
            stepId: "gone",
            held: { "new/other.csv": "v1" },
        });

        expect(recorded(inputs)).toEqual([{ path: "/project/s1/new/gone.csv", hash: `unknown:${RUN}/gone`, size: undefined }]);
        expect(dropped).toEqual(["project-absent /project/s1/new/never.csv", "project-directory /project/s1/new"]);
    });

    it("scenario: A read tool that named the version before the file changed", async () => {
        await startStep("tool-version");
        const held = { "new/tool.csv": "v2-etag" };
        const names = ["/project/s1/new/tool.csv", "/project/s1/new/tool-gone.csv"];

        const { inputs, dropped } = await reconcileReads([], {
            stepId: "tool-version",
            held,
            host: cameBefore(held, { "new/tool.csv": -MINUTE }),
            toolReads: names,
            toolHash: "version:v1-etag",
        });

        expect(recorded(inputs)).toEqual(names.map((path) => ({ path, hash: "version:v1-etag", size: 1 })));
        expect(dropped).toEqual([]);
    });

    it("scenario: A read tool that named the version before a long upload replaced it", async () => {
        await startStep("tool-upload");
        const held = { "new/tool-large.bam": "v2-etag" };

        const { inputs } = await reconcileReads([], {
            stepId: "tool-upload",
            held,
            host: cameBefore(held, { "new/tool-large.bam": MINUTE }),
            toolReads: ["/project/s1/new/tool-large.bam"],
            toolHash: "version:v1-etag",
        });

        expect(recorded(inputs)).toEqual([{ path: "/project/s1/new/tool-large.bam", hash: "version:v1-etag", size: 1 }]);
    });

    it("scenario: A long upload that replaced a file during the step", async () => {
        await listed("s1", [file("new/large.bam", "v1", 4), file("new/listed.bam", "v1", 4)]);
        await startStep("long-upload");
        // The storage gives the start of the upload, and a listing during the step writes the new version over the item.
        await listed("s1", [file("new/listed.bam", "v2", 9)]);
        const held = { "new/large.bam": "v2", "new/listed.bam": "v2" };
        const names = Object.keys(held).map((path) => `/project/s1/${path}`);

        const { inputs } = await reconcileReads(names, {
            stepId: "long-upload",
            held,
            host: cameBefore(held, { "new/large.bam": MINUTE, "new/listed.bam": MINUTE }),
        });

        expect(recorded(inputs)).toEqual(names.map((path) => ({ path, hash: `unknown:${RUN}/long-upload`, size: 0 })));
    });

    it("scenario: An upload that a listing sees during the step", async () => {
        await startStep("listed-late");
        await listed("s1", [file("new/seen.csv", "v1", 0)]);
        const held = { "new/seen.csv": "v1" };

        const { inputs } = await reconcileReads(["/project/s1/new/seen.csv"], {
            stepId: "listed-late",
            held,
            host: cameBefore(held, { "new/seen.csv": MINUTE }),
        });

        expect(recorded(inputs)).toEqual([{ path: "/project/s1/new/seen.csv", hash: "version:v1", size: 0 }]);
    });

    it("scenario: A host that is too slow", async () => {
        await startStep("slow");
        const list: HostFiles["list"] = () => new ResultAsync(new Promise(() => undefined));
        const logger = createCapturingLogger();

        const { inputs } = await reconcileReads(["/project/s1/new/slow.csv"], { stepId: "slow", host: { list }, findDeadlineMs: 20, logger });

        expect(recorded(inputs)).toEqual([{ path: "/project/s1/new/slow.csv", hash: `unknown:${RUN}/slow`, size: undefined }]);
        expect(logger.records.map(({ fields }) => fields.why ?? fields.op)).toEqual(["readAccess.findEach", "unread"]);
    });

    it("scenario: A host that does not answer", async () => {
        await listed("s1", [file("new/down.csv", "v1", 4)]);
        await startStep("host-down");
        const list: HostFiles["list"] = () => errAsync({ type: "read_failed", op: "hostFiles.list", cause: new Error("the storage is down") });
        const names = ["/project/s1/new/down.csv", "/project/s1/new/no-item.csv"];

        const { inputs, dropped } = await reconcileReads(names, { stepId: "host-down", host: { list } });

        expect(recorded(inputs)).toEqual(names.map((path) => ({ path, hash: `unknown:${RUN}/host-down`, size: undefined })));
        expect(dropped).toEqual([]);
    });

    it("scenario: An output of another analysis with no item from before the start", async () => {
        await startStep("sibling-new");
        const dir = "runs/r9/de/work/output";
        const stored = { [`${dir}/before.csv`]: "a\n1\n", [`${dir}/after.csv`]: "a\n2\n" };

        const { inputs, dropped } = await reconcileReads([`/B/${dir}/before.csv`, `/B/${dir}/after.csv`, `/B/${dir}/never.csv`], {
            stepId: "sibling-new",
            stored,
            host: cameBefore({}, { [`${dir}/before.csv`]: MINUTE, [`${dir}/after.csv`]: -MINUTE }, stored),
        });

        expect(recorded(inputs)).toEqual([
            { path: `/B/${dir}/before.csv`, hash: `unknown:${RUN}/sibling-new`, size: 4 },
            { path: `/B/${dir}/after.csv`, hash: `unknown:${RUN}/sibling-new`, size: 4 },
        ]);
        expect(dropped).toEqual([`other-analysis-unread /B/${dir}/never.csv`]);
    });

    it("records a stored file of another analysis, and drops one of the own analysis, when the host does not answer", async () => {
        await startStep("stored-down");
        const list: HostFiles["list"] = () => errAsync({ type: "read_failed", op: "hostFiles.list", cause: new Error("the storage is down") });
        const [ofB, own] = ["/B/runs/r9/de/work/output/down.csv", "/A/runs/r9/de/work/output/down.csv"] as const;

        const { inputs, dropped } = await reconcileReads([ofB, own], { stepId: "stored-down", host: { list } });

        expect(recorded(inputs)).toEqual([{ path: ofB, hash: `unknown:${RUN}/stored-down`, size: undefined }]);
        expect(dropped).toEqual([`input-unread ${own}`]);
    });

    it("says that a file is not dated when its host gives no time", async () => {
        await startStep("undated");
        const { host } = memoryHost({ "new/undated.csv": "" }, { "new/undated.csv": "v1" });
        const list: HostFiles["list"] = (viewSession, query) =>
            host.list(viewSession, query).map((page) => (page.kind === "ok" ? { ...page, files: page.files.map((f) => ({ ...f, changedAt: "" })) } : page));
        const logger = createCapturingLogger();

        const { inputs } = await reconcileReads(["/project/s1/new/undated.csv"], { stepId: "undated", host: { list }, logger });

        expect(recorded(inputs)).toEqual([{ path: "/project/s1/new/undated.csv", hash: `unknown:${RUN}/undated`, size: 0 }]);
        expect(logger.records.map(({ fields }) => fields.why)).toEqual(["undated"]);
    });
});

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

    it("records the path of a file that changed during the step, a file that changed with no trigger, and a file that is gone", async () => {
        await listed("s1", [file("raw/during.csv", "v1", 5), file("raw/quiet.csv", "v1", 5), file("raw/gone.csv", "v1", 5)]);
        await startStep("changes");
        await listed("s1", [file("raw/during.csv", "v2", 6)]);
        const names = ["during", "quiet", "gone"].map((name) => `/project/s1/raw/${name}.csv`);

        const { inputs, dropped } = await reconcileReads(names, {
            stepId: "changes",
            held: { "raw/during.csv": "v2", "raw/quiet.csv": "v2" },
        });

        expect(inputs.map(({ path, hash }) => [path, hash])).toEqual(names.map((path) => [path, `unknown:${RUN}/changes`]));
        expect(dropped).toEqual([]);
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

    it("scenario: A member of a dataset that changed during the step (exec-provenance-lineage spec)", async () => {
        await listed("s1", [dataset("zarr", "grown", "digest-1", 900, 4)]);
        await startStep("grown");
        await listed("s1", [dataset("zarr", "grown", "digest-2", 950, 5)]);
        const logger = createCapturingLogger();

        const { inputs, calls } = await reconcileReads(["/project/s1/grown/c/0/0"], { stepId: "grown", held: { "grown/c/0/0": "v1" }, logger });

        expect(recorded(inputs)).toEqual([{ path: "/project/s1/grown/c/0/0", hash: `unknown:${RUN}/grown`, size: undefined }]);
        expect(calls.lists).toEqual([]);
        expect(logger.records.map(({ fields }) => fields.why)).toEqual(["changed"]);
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
        expect(dropped).toEqual(others.map((path) => `project-absent ${path}`));
    });

    it("drops the read of a new file beside the slices of a series, by the names that its item says", async () => {
        const scan = dataset("dicom", "scan", "digest-scan", 80, 2);
        await listed("s1", [scan, { ...scan, path: "philips", version: "digest-philips", kind: "dataset", dataset: "dicom", members: 2, anySliceName: true }]);
        await startStep("beside");
        const members = ["scan/1.dcm", "philips/I10"].map((path) => `/project/s1/${path}`);
        const others = ["scan/I10", "scan/a.IMA", "philips/README", "philips/notes.txt"].map((path) => `/project/s1/${path}`);

        const { inputs, dropped } = await reconcileReads([...members, ...others], { stepId: "beside" });

        expect(inputs.map(({ path, hash }) => `${path} ${hash}`)).toEqual([
            "/project/s1/scan/1.dcm version:digest-scan",
            "/project/s1/philips/I10 version:digest-philips",
        ]);
        expect(dropped).toEqual(others.map((path) => `project-absent ${path}`));
    });

    it("gives the version of its own file to an index with no item, and not the one of its data file", async () => {
        await listed("s1", [file("lone/s.bam", "v1", 60)]);
        await startStep("lone");

        const { inputs } = await reconcileReads(["/project/s1/lone/s.bam.bai"], { stepId: "lone", held: { "lone/s.bam": "v1", "lone/s.bam.bai": "v7" } });

        expect(inputs.map(({ hash }) => hash)).toEqual(["version:v7"]);
    });

    it("gives no edge for a read of a source that the view does not hold, also when the source has an item", async () => {
        await listed("s2", [file("raw/b.fastq", "v1", 7)]);
        await startStep("qc");

        const { inputs, dropped } = await reconcileReads(["/project/s2/raw/b.fastq"], { stepId: "qc", held: { "raw/b.fastq": "v1" } });

        expect(inputs).toEqual([]);
        expect(dropped).toEqual(["project-out-of-view /project/s2/raw/b.fastq"]);
    });

    it("records the path and ends the step when the host gives no listing", async () => {
        await listed("s1", [file("raw/down.csv", "v1", 5)]);
        await startStep("down");
        const list: HostFiles["list"] = () => errAsync({ type: "read_failed", op: "hostFiles.list", cause: new Error("the host is down") });

        const { inputs, dropped } = await reconcileReads(["/project/s1/raw/down.csv"], { stepId: "down", host: { list } });

        expect(recorded(inputs)).toEqual([{ path: "/project/s1/raw/down.csv", hash: `unknown:${RUN}/down`, size: undefined }]);
        expect(dropped).toEqual([]);
    });

    it("fails the step with a log record when the query of the items fails", async () => {
        const logger = createCapturingLogger();

        const reconciled = reconcileReads(["/project/s1/raw/a.fastq"], { db: brokenDb, logger });

        await expect(reconciled).rejects.toThrow("the items of the project inputs could not be read");
        expect(logger.records.map(({ level, fields }) => [level, fields.throwSite])).toEqual([["error", "project-items"]]);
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
        reason: "A reference",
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

    it("drops a file that is gone and a named pipe, records the path of a file that changed after the start, and does not wait", async () => {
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

        const changed = reads.filter((path) => path.endsWith("changed.csv") || path.endsWith("set-back.csv"));
        expect(recorded(inputs)).toEqual(changed.map((path) => ({ path, hash: `unknown:${RUN}/${STEP}`, size: 4 })));
        expect([...dropped].sort()).toEqual(
            reads
                .filter((path) => !changed.includes(path))
                .map((path) => `other-analysis-unread ${path}`)
                .sort(),
        );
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

describe("the reconcile of an input that only the storage of the host holds", () => {
    const facts = (inputs: readonly InputRef[]) => inputs.map(({ path, hash, size }) => ({ path, hash, size }));

    it("names the output of an earlier run by its item, and reads no byte of it", async () => {
        const table = "gene,padj\nTP53,0.01\n";
        await registered("A", "de1", { "runs/r1/de1/work/output/de.csv": table });
        await startStep("stored-file");

        const { inputs, dropped, calls } = await reconcileReads(["/A/runs/r1/de1/work/output/de.csv"], {
            stepId: "stored-file",
            stored: { "runs/r1/de1/work/output/de.csv": table },
        });

        expect(dropped).toEqual([]);
        expect(facts(inputs)).toEqual([{ path: "/A/runs/r1/de1/work/output/de.csv", hash: sha(table), size: table.length }]);
        expect(calls.ranges).toEqual([]);
    });

    it("names a chunk of a store by its bytes, as the step that wrote it did, and not by the digest of the store", async () => {
        const store = "runs/r1/zarr1/work/output/cells.zarr";
        await registered("A", "zarr1", {}, { [store]: 7 });
        await startStep("stored-chunk");
        const stored = { [`${store}/zarr.json`]: "{}", [`${store}/X/c/0`]: "chunk" };

        const { inputs } = await reconcileReads(
            Object.keys(stored).map((path) => `/A/${path}`),
            { stepId: "stored-chunk", stored },
        );

        expect(facts(inputs)).toEqual(Object.entries(stored).map(([path, content]) => ({ path: `/A/${path}`, hash: sha(content), size: content.length })));
    });

    it("names an old import with no item, and a file larger than one read, by their bytes", async () => {
        const large = new Uint8Array(9 * 1024 * 1024).fill(7);
        await startStep("stored-import");

        const { inputs, calls } = await reconcileReads(["/A/imports/a.csv", "/A/imports/large.bin"], {
            stepId: "stored-import",
            stored: { "imports/a.csv": "a\n", "imports/large.bin": large },
        });

        expect(facts(inputs)).toEqual([
            { path: "/A/imports/a.csv", hash: sha("a\n"), size: 2 },
            { path: "/A/imports/large.bin", hash: computeSha256(large), size: large.length },
        ]);
        expect(Math.max(...calls.ranges.map(({ length }) => length))).toBeLessThanOrEqual(8 * 1024 * 1024);
    });

    it("drops a file that a person deleted, also when its item is still there", async () => {
        await registered("A", "gone1", { "runs/r1/gone1/work/output/gone.csv": "x\n" });
        await startStep("deleted");

        const { inputs, dropped } = await reconcileReads(["/A/runs/r1/gone1/work/output/gone.csv"], { stepId: "deleted" });

        expect(inputs).toEqual([]);
        expect(dropped).toEqual(["input-enoent /A/runs/r1/gone1/work/output/gone.csv"]);
    });

    it("names a file whose folder leaves the disk between its stat and its hash", async () => {
        const relative = "runs/r1/move1/work/output/move.csv";
        const onDisk = join(rootOf("A"), relative);
        await mkdir(join(onDisk, ".."), { recursive: true });
        await writeFile(onDisk, "moved\n");
        await listed("s1", [file("raw/view.csv", "v1", 3)]);
        await startStep("move");
        const { host } = memoryHost({ [relative]: "moved\n", "raw/view.csv": "abc" }, { "raw/view.csv": "v1" });
        // The listing of the project file comes after the stat of the own file and before its hash.
        const list: HostFiles["list"] = (...args) => ResultAsync.fromSafePromise(rm(onDisk, { force: true })).andThen(() => host.list(...args));

        const { inputs } = await reconcileReads([`/A/${relative}`, "/project/s1/raw/view.csv"], { stepId: "move", host: { ...host, list } });

        expect(facts(inputs)).toContainEqual({ path: `/A/${relative}`, hash: sha("moved\n"), size: 6 });
    });

    it("drops the edge with a warning when the host does not answer, and does not fail the step", async () => {
        await startStep("stored-down");
        const list: HostFiles["list"] = () => errAsync({ type: "fetch_failed", op: "storage.list", cause: new Error("the storage is down") });

        const { inputs, dropped } = await reconcileReads(["/A/runs/r1/de1/work/output/de.csv"], { stepId: "stored-down", host: { list } });

        expect(inputs).toEqual([]);
        expect(dropped).toEqual(["input-unread /A/runs/r1/de1/work/output/de.csv"]);
    });

    it("drops the edge with a warning when the host lists the file and does not give its bytes", async () => {
        await startStep("stored-unread");
        const read: HostFiles["read"] = () => errAsync({ type: "fetch_failed", op: "storage.read", cause: new Error("the storage is down") });

        const { inputs, dropped } = await reconcileReads(["/A/imports/unread.csv"], {
            stepId: "stored-unread",
            stored: { "imports/unread.csv": "x\n" },
            host: { read },
        });

        expect(inputs).toEqual([]);
        expect(dropped).toEqual(["input-unread /A/imports/unread.csv"]);
    });

    it("says that the host refused a file, and not that the file is missing", async () => {
        await startStep("stored-refused");
        const list: HostFiles["list"] = () => okAsync({ kind: "refused" });

        const { inputs, dropped } = await reconcileReads(["/A/imports/refused.csv"], { stepId: "stored-refused", host: { list } });

        expect(inputs).toEqual([]);
        expect(dropped).toEqual(["input-unread /A/imports/refused.csv"]);
    });

    it("records the path of a file that changed between the listing and the read of its bytes", async () => {
        const path = "runs/r1/sib3/work/output/cells.zarr/X/c/0";
        await registered("B", "sib3", {}, { "runs/r1/sib3/work/output/cells.zarr": 5 });
        await startStep("sibling-switch");
        const before = memoryHost({ [path]: "chunk" }).host;
        const after = memoryHost({ [path]: "other" }, { [path]: "2" }).host;
        let listings = 0;
        const host: Partial<HostFiles> = {
            list: (...args) => (++listings === 1 ? before : after).list(...args),
            read: (_session, _root, ranges) =>
                ranges.some(({ file }) => file.version === "1")
                    ? okAsync(ranges.map(() => ({ kind: "changed" }) as const))
                    : after.read(_session, _root, ranges),
        };

        const { inputs, dropped } = await reconcileReads([`/B/${path}`], { stepId: "sibling-switch", host });

        expect(recorded(inputs)).toEqual([{ path: `/B/${path}`, hash: `unknown:${RUN}/sibling-switch`, size: 5 }]);
        expect(dropped).toEqual([]);
    });

    it("keeps the hash that a read tool gave to a file, and takes its size from the host", async () => {
        const hash = `sha256:${"b".repeat(64)}`;
        const { access, calls } = accessOver({}, view, { "imports/tool.csv": "abc" });
        const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN });
        const ref = collector.trackInputAccess("/A", "imports/tool.csv", null);
        if (ref === null) throw new Error("the read is not tracked");
        ref.hash = hash;

        await reconcileCollector(collector, access);

        expect(facts(collector.getTrackedInputs())).toEqual([{ path: "/A/imports/tool.csv", hash, size: 3 }]);
        expect(calls.ranges).toEqual([]);
    });

    it("drops a folder", async () => {
        await startStep("stored-folder");

        const { inputs } = await reconcileReads(["/A/runs/r1/dir1/work/output"], {
            stepId: "stored-folder",
            stored: { "runs/r1/dir1/work/output/a.csv": "a\n" },
        });

        expect(inputs).toEqual([]);
    });

    it("reads a file one time for each of its versions", async () => {
        await startStep("stored-cache");
        const reconcile = (version: string, content: string) =>
            reconcileReads(["/A/imports/cached.csv"], {
                stepId: "stored-cache",
                stored: { "imports/cached.csv": content },
                held: { "imports/cached.csv": version },
            });

        const first = await reconcile("v1", "one\n");
        const again = await reconcile("v1", "one\n");
        const changed = await reconcile("v2", "two\n");

        expect([first, again, changed].map(({ inputs }) => inputs.map(({ hash }) => hash))).toEqual([[sha("one\n")], [sha("one\n")], [sha("two\n")]]);
        expect([first, again, changed].map(({ calls }) => calls.ranges.length)).toEqual([1, 0, 1]);
    });

    it("fails the step with a log record when the query of the items fails", async () => {
        const logger = createCapturingLogger();

        const reconciled = reconcileReads(["/A/imports/a.csv"], { stored: { "imports/a.csv": "a\n" }, db: brokenDb, logger });

        await expect(reconciled).rejects.toThrow("the items of the stored inputs could not be read");
        expect(logger.records.map(({ level, fields }) => [level, fields.throwSite])).toEqual([["error", "written-items"]]);
    });

    it("names the synthesis of a sibling, whose item has no hash, by its bytes", async () => {
        const text = '{"findings":[]}';
        const path = "runs/r1/synthesis.json";
        const origin = { by: "run", runId: "r1", role: "synthesis" } as const;
        const item: ItemOf<"run"> = { path, sizeBytes: text.length, format: null, columns: null, origin };
        (await upsertSynthesisItem(pool, { kind: "analysis", analysisId: "B", projectId: "P" }, item))._unsafeUnwrap();
        await startStep("sibling-synthesis");

        const { inputs } = await reconcileReads([`/B/${path}`], { stepId: "sibling-synthesis", stored: { [path]: text } });

        expect(facts(inputs)).toEqual([{ path: `/B/${path}`, hash: sha(text), size: text.length }]);
    });

    it("names the file and the chunk of a sibling that have an item from before the start", async () => {
        const table = "gene,count\nTP53,42\n";
        const store = "runs/r1/sib1/work/output/cells.zarr";
        await registered("B", "sib1", { "runs/r1/sib1/work/output/qc.csv": table }, { [store]: 5 });
        await startStep("stored-sibling");

        const { inputs } = await reconcileReads(["/B/runs/r1/sib1/work/output/qc.csv", `/B/${store}/X/c/0`], {
            stepId: "stored-sibling",
            stored: { "runs/r1/sib1/work/output/qc.csv": table, [`${store}/X/c/0`]: "chunk" },
        });

        expect(facts(inputs)).toEqual([
            { path: "/B/runs/r1/sib1/work/output/qc.csv", hash: sha(table), size: table.length },
            { path: `/B/${store}/X/c/0`, hash: sha("chunk"), size: 5 },
        ]);
    });

    it("records the path of a file of a sibling whose item changed after the start, has another size, or is not there", async () => {
        const dir = "runs/r1/sib2/work/output";
        await registered("B", "sib2", { [`${dir}/late.csv`]: "old\n", [`${dir}/size.csv`]: "short\n" });
        await startStep("sibling-doubt");
        await registered("B", "sib2", { [`${dir}/late.csv`]: "new\n", [`${dir}/size.csv`]: "short\n" });
        const names = ["late.csv", "size.csv", "none.csv"];

        const { inputs, dropped } = await reconcileReads(
            names.map((name) => `/B/${dir}/${name}`),
            { stepId: "sibling-doubt", stored: { [`${dir}/late.csv`]: "new\n", [`${dir}/size.csv`]: "longer text\n", [`${dir}/none.csv`]: "x\n" } },
        );

        expect(inputs.map(({ path, hash }) => [path, hash])).toEqual(names.map((name) => [`/B/${dir}/${name}`, `unknown:${RUN}/sibling-doubt`]));
        expect(dropped).toEqual([]);
    });
});
