/**
 * The reconcile of the reads of a step beyond its own tree: a staged file of the project takes the hash of its
 * staging record, and a file of another analysis takes the hash of its bytes, when nothing changed it after the start
 * of the step. Each other such read loses its edge with a warning, and the step does not fail.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { clearIndexRootFileHashes, writeIndexRootFiles } from "../../state/index-root-files.js";
import { insertStepExecution } from "../../state/step-executions.js";
import type { ProjectView } from "../../workspace/project-view.js";
import { createReadAccess } from "../../workspace/read-access.js";
import { reconcileManifestWithDisk } from "../reconcile-manifest.js";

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
    siblings: [{ analysisId: "B", name: "Cohort B" }],
};

/** The calls of the view port since the last reconcile started. */
let portCalls = 0;

/** The view of the step at its start, from the port of a read access, the same as the step body. */
async function startView(portView: ProjectView): Promise<ProjectView> {
    const access = createReadAccess({
        resolveWorkspaceRoot: (id) => Promise.resolve(rootOf(id)),
        resolveProjectView: () => {
            portCalls++;
            return Promise.resolve(portView);
        },
    });
    return (await access.view(session))._unsafeUnwrap();
}

const hex = (n: number): string => n.toString(16).padStart(64, "0");

beforeAll(async () => {
    ({ pool, drop } = await withSchema("reconcile_beyond"));
    base = await mkdtemp(join(tmpdir(), "reconcile-beyond-"));
    await mkdir(join(rootOf("A"), "runs", RUN, STEP, "work"), { recursive: true });
});

afterAll(async () => {
    await drop();
    await rm(base, { recursive: true, force: true });
});

/** Feed one exec that read `reads`, and reconcile the step with `startedAtFsMs`. */
async function reconcileReads(reads: readonly string[], startedAtFsMs: number, stepId = STEP, portView: ProjectView = view) {
    const logger = createCapturingLogger();
    const collector = new ProvenanceCollector({ stepId, runId: RUN });
    feedExecFrame({
        collector,
        mountRoot: "/A",
        command: ["python3", "de.py"],
        exitCode: 0,
        durationMs: 1,
        provenance: { disabled: false, reads: reads.map((path) => ({ path, layers: ["python"] })), writes: [], deletes: [] },
    });
    const resolved = await startView(portView);
    portCalls = 0;
    await reconcileManifestWithDisk({
        workspaceRoot: rootOf("A"),
        resourceId: "A",
        runId: RUN,
        stepId,
        agentId: "step-agent",
        manifest: [],
        collector,
        beyond: { pool, view: resolved, resolveWorkspaceRoot: (id) => Promise.resolve(rootOf(id)), startedAtFsMs },
        logger,
    });
    return { inputs: collector.getTrackedInputs(), logger };
}

describe("the reconcile of a project read", () => {
    it("takes the hash and the size of the staging record from before the start, reads no byte, and drops each other read", async () => {
        // No file exists at any of the paths: a hash can come only from the records.
        (
            await writeIndexRootFiles(pool, "s1", [
                { path: "raw/a.fastq", versionTag: "v1", sizeBytes: 10_000_000_000, sha256: hex(1) },
                { path: "raw/in-flight.fastq", versionTag: "v1", sizeBytes: 5, sha256: hex(2) },
                { path: "raw/again.fastq", versionTag: "v1", sizeBytes: 5, sha256: hex(3) },
            ])
        )._unsafeUnwrap();
        (await clearIndexRootFileHashes(pool, "s1", ["raw/in-flight.fastq"]))._unsafeUnwrap();
        // The start of the step has the resolution of a millisecond, thus the writes around it wait for the next one.
        await Bun.sleep(5);
        (await insertStepExecution(pool, { runId: RUN, stepId: STEP, analysisId: "A", wave: 0, agentId: "step-agent" }))._unsafeUnwrap();
        await Bun.sleep(5);
        (await writeIndexRootFiles(pool, "s1", [{ path: "raw/again.fastq", versionTag: "v2", sizeBytes: 6, sha256: hex(4) }]))._unsafeUnwrap();

        const { inputs, logger } = await reconcileReads(
            ["/project/s1/raw/a.fastq", "/project/s1/raw/in-flight.fastq", "/project/s1/raw/again.fastq", "/project/s1/raw/none.fastq"],
            Date.now(),
        );

        expect(inputs).toEqual([
            {
                path: "/project/s1/raw/a.fastq",
                hash: `sha256:${hex(1)}`,
                size: 10_000_000_000,
                source: "project",
                stepId: undefined,
                runId: undefined,
                fileId: undefined,
            },
        ]);
        const dropped = logger.records.filter((record) => record.fields.dropSite === "project-record").map((record) => textOf(record.fields.path));
        expect(dropped.sort()).toEqual(["/project/s1/raw/again.fastq", "/project/s1/raw/in-flight.fastq", "/project/s1/raw/none.fastq"]);
    });

    it("gives no edge for a read of a source that the view does not hold, also when the source has a staging record", async () => {
        (await writeIndexRootFiles(pool, "s2", [{ path: "raw/b.fastq", versionTag: "v1", sizeBytes: 7, sha256: hex(5) }]))._unsafeUnwrap();
        await Bun.sleep(5);
        (await insertStepExecution(pool, { runId: RUN, stepId: "qc", analysisId: "A", wave: 0, agentId: "step-agent" }))._unsafeUnwrap();

        const { inputs, logger } = await reconcileReads(["/project/s2/raw/b.fastq"], Date.now(), "qc");

        expect(inputs).toEqual([]);
        expect(logger.records.filter((record) => record.fields.dropSite === "project-out-of-view").map((record) => textOf(record.fields.path))).toEqual([
            "/project/s2/raw/b.fastq",
        ]);
    });
});

describe("the reconcile of a read of a downloaded file", () => {
    const row = (path: string, sha256: string, url: string): DownloadRow => ({
        indexRootId: "s1",
        path,
        sha256,
        requestKey: url,
        requestPath: path,
        requestFiles: 1,
        source: { kind: "url", url },
        analysisId: "B",
    });

    it("names the source, also for a file that the step downloaded, and no source for a file that changed after its download", async () => {
        (
            await writeIndexRootFiles(pool, "s1", [
                { path: "web/before.fa", versionTag: "v1", sizeBytes: 11, sha256: hex(11) },
                { path: "web/edited.fa", versionTag: "v2", sizeBytes: 13, sha256: hex(13) },
            ])
        )._unsafeUnwrap();
        await Bun.sleep(5);
        (await insertStepExecution(pool, { runId: RUN, stepId: "fetch", analysisId: "A", wave: 0, agentId: "step-agent" }))._unsafeUnwrap();
        await Bun.sleep(5);
        (await writeIndexRootFiles(pool, "s1", [{ path: "web/during.fa", versionTag: "v1", sizeBytes: 12, sha256: hex(12) }]))._unsafeUnwrap();
        (
            await writeDownloads(pool, [
                row("web/before.fa", hex(11), "https://example.org/before.fa"),
                row("web/during.fa", hex(12), "https://example.org/during.fa"),
                row("web/edited.fa", hex(99), "https://example.org/edited.fa"),
            ])
        )._unsafeUnwrap();

        const { inputs } = await reconcileReads(["/project/s1/web/before.fa", "/project/s1/web/during.fa", "/project/s1/web/edited.fa"], Date.now(), "fetch");

        expect(inputs.map(({ path, hash, size, download }) => ({ path, hash, size, download }))).toEqual([
            { path: "/project/s1/web/before.fa", hash: `sha256:${hex(11)}`, size: 11, download: { kind: "url", url: "https://example.org/before.fa" } },
            { path: "/project/s1/web/during.fa", hash: `sha256:${hex(12)}`, size: 12, download: { kind: "url", url: "https://example.org/during.fa" } },
            { path: "/project/s1/web/edited.fa", hash: `sha256:${hex(13)}`, size: 13, download: undefined },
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

        const { inputs } = await reconcileReads(["/B/runs/r1/qc/work/output/qc.csv"], start);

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
        const { inputs, logger } = await reconcileReads(reads, start);

        expect(inputs).toEqual([]);
        const sites = Object.fromEntries(
            logger.records
                .filter((record) => record.fields.dropSite !== undefined)
                .map((record) => [textOf(record.fields.path), textOf(record.fields.dropSite)]),
        );
        expect(sites).toEqual({
            [reads[0] ?? ""]: "other-analysis-unread",
            [reads[1] ?? ""]: "other-analysis-changed",
            [reads[2] ?? ""]: "other-analysis-changed",
            [reads[3] ?? ""]: "other-analysis-unread",
        });
    });

    it("attests the reads of other analyses and of the project with no call of the view port", async () => {
        const dir = join(rootOf("B"), "runs", "r2", "qc", "work", "output");
        await mkdir(dir, { recursive: true });
        const names = ["a.csv", "b.csv", "c.csv"];
        for (const name of names) await writeFile(join(dir, name), `${name}\n`);
        await Bun.sleep(20);
        (await writeIndexRootFiles(pool, "s1", [{ path: "raw/view.fastq", versionTag: "v1", sizeBytes: 3, sha256: hex(6) }]))._unsafeUnwrap();
        await Bun.sleep(5);
        (await insertStepExecution(pool, { runId: RUN, stepId: "view", analysisId: "A", wave: 0, agentId: "step-agent" }))._unsafeUnwrap();
        const start = await fileSystemNowMs(join(rootOf("A"), ".sandbox"));
        const reads = [...names.map((name) => `/B/runs/r2/qc/work/output/${name}`), "/project/s1/raw/view.fastq"];

        const { inputs } = await reconcileReads(reads, start, "view");

        expect(inputs.map((input) => input.path).sort()).toEqual([...reads].sort());
        expect(portCalls).toBe(0);
    });

    it("gives no edge for a read of an analysis that the start view does not list, also when the readable set is `all`", async () => {
        const file = join(rootOf("D"), "runs", "r1", "qc", "work", "output", "qc.csv");
        await mkdir(join(file, ".."), { recursive: true });
        await writeFile(file, "gene,count\nTP53,1\n");
        await Bun.sleep(20);
        const start = await fileSystemNowMs(join(rootOf("A"), ".sandbox"));

        const { inputs, logger } = await reconcileReads(["/D/runs/r1/qc/work/output/qc.csv"], start, STEP, { ...view });

        expect(inputs).toEqual([]);
        expect(logger.records.filter((record) => record.fields.dropSite === "other-analysis-unread").map((record) => textOf(record.fields.path))).toEqual([
            "/D/runs/r1/qc/work/output/qc.csv",
        ]);
    });

    it("gives no edge for a read under a root that the view does not hold", async () => {
        const { inputs, logger } = await reconcileReads(["/tmp/scratch.csv", "/C/runs/r1/qc/work/output/qc.csv"], Date.now());

        expect(inputs).toEqual([]);
        expect(logger.records.filter((record) => record.fields.dropSite === "other-analysis-unread").map((record) => textOf(record.fields.path))).toEqual([
            "/tmp/scratch.csv",
            "/C/runs/r1/qc/work/output/qc.csv",
        ]);
    });
});
