/**
 * The reconcile of the reads of a step in its own analysis tree. The comment on `attestInputs` gives the
 * outcome of each read.
 */

import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { okAsync } from "neverthrow";
import { metrics } from "@opentelemetry/api";
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import type { Logger } from "../../lib/logger.js";
import { __resetMetricsForTest } from "../../lib/metrics.js";
import { ProvenanceCollector } from "../../provenance/collector.js";
import { feedExecFrame } from "../../provenance/exec-frame.js";
import { __clearInputHashCacheForTest, attestInputs, hashResults } from "../reconcile-manifest.js";
import { computeSha256File } from "../../lib/fs-helpers.js";
import type { ArtifactManifestEntry } from "../../schemas/artifact-manifest.js";
import { presentAt } from "../../lib/present.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";

const RID = "a1";

/** Hash the results of the step `de` and attest its inputs, over a host that holds no more than the disk. */
async function reconcileDeRun(root: string, results: ArtifactManifestEntry[], collector: ProvenanceCollector, logger: Logger = createNoopLogger()) {
    const step = { resourceId: RID, runId: "run-001", stepId: "de" };
    const agentId = "agent-x";
    const hashed = await hashResults({ stepDir: join(root, "runs/run-001/de"), results, collector, agentId, logger });
    const attested = await attestInputs(
        {
            pool: { query: () => Promise.resolve({ rows: [], rowCount: 0 }) },
            registry: { versionsRead: (_step, paths) => okAsync(paths.map(() => ({ kind: "absent" }) as const)) },
            readAccess: refusingReadAccess,
        },
        {
            workspaceRoot: root,
            step,
            agentId,
            session: makeSession({ scope: { kind: "analysis", analysisId: RID, projectId: "p1" } }),
            view: EMPTY_PROJECT_VIEW,
            startedAtFsMs: 0,
            collector,
            logger,
        },
    );
    attested._unsafeUnwrap();
    return hashed;
}

/** Lay out a session tree with a prior step's output (the upstream input) and
 *  the current step's output, then drive a collector frame over them. */
async function setup(opts: { writeUpstream: boolean }) {
    const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
    const root = join(sessionPath, RID);
    const upstreamRel = "runs/run-001/qc/output/qc.csv";
    const outRel = "output/result.csv";

    if (opts.writeUpstream) {
        await mkdir(join(root, "runs/run-001/qc/output"), { recursive: true });
        await writeFile(join(root, upstreamRel), "gene,count\nTP53,42\n");
    }
    await mkdir(join(root, "runs/run-001/de/output"), { recursive: true });
    await writeFile(join(root, "runs/run-001/de", outRel), "result\n1\n");

    const collector = new ProvenanceCollector({ stepId: "de", runId: "run-001", dependsOn: ["qc"] });
    feedExecFrame({
        callId: "c1",
        by: { model: "test-model" },
        collector,
        mountRoot: `/${RID}`,
        command: ["python3", "scripts/de.py"],
        exitCode: 0,
        durationMs: 100,
        provenance: {
            disabled: false,
            reads: [{ path: `/${RID}/${upstreamRel}`, layers: ["python"] }],
            writes: [{ path: `/${RID}/runs/run-001/de/${outRel}`, layers: ["inotify"] }],
            deletes: [],
        },
    });

    const manifest: ArtifactManifestEntry[] = [{ stepId: "de", runId: "run-001", path: outRel, size: 0, type: "output", hash: "" }];

    return { sessionPath, root, upstreamRel, collector, manifest };
}

/** Stages the de-step output, feeds one exec frame over the given reads and writes, and reconciles the manifest — the default entry unless the test gives its own. */
async function reconcileStagedFrame(opts: {
    root: string;
    reads: Array<{ path: string; layers: string[] }>;
    writes?: Array<{ path: string; layers: string[] }>;
    command?: string[];
    exitCode?: number;
    dependsOn?: string[];
    manifest?: ArtifactManifestEntry[];
    logger?: ReturnType<typeof createCapturingLogger>;
    stage?: (root: string) => Promise<void>;
}): Promise<{ collector: ProvenanceCollector; manifest: ArtifactManifestEntry[]; result: Awaited<ReturnType<typeof reconcileDeRun>> }> {
    await opts.stage?.(opts.root);
    await mkdir(join(opts.root, "runs/run-001/de/output"), { recursive: true });
    await writeFile(join(opts.root, "runs/run-001/de/output/result.csv"), "result\n1\n");

    const collector = new ProvenanceCollector({ stepId: "de", runId: "run-001", dependsOn: opts.dependsOn });
    feedExecFrame({
        callId: "c1",
        by: { model: "test-model" },
        collector,
        mountRoot: `/${RID}`,
        command: opts.command ?? ["python3", "scripts/de.py"],
        exitCode: opts.exitCode ?? 0,
        durationMs: 100,
        provenance: {
            disabled: false,
            reads: opts.reads,
            writes: opts.writes ?? [{ path: `/${RID}/runs/run-001/de/output/result.csv`, layers: ["inotify"] }],
            deletes: [],
        },
    });
    const manifest = opts.manifest ?? [{ stepId: "de", runId: "run-001", path: "output/result.csv", size: 0, type: "output", hash: "" }];
    const result = await reconcileDeRun(opts.root, manifest, collector, opts.logger);
    return { collector, manifest, result };
}

describe("the hashes of a step — input content attestation", () => {
    test("fills the upstream input hash from disk (immutable bytes the step read)", async () => {
        const { sessionPath, root, upstreamRel, collector, manifest } = await setup({ writeUpstream: true });
        try {
            const expected = await computeSha256File(join(root, upstreamRel));

            await reconcileDeRun(root, manifest, collector);

            const upstream = collector.getTrackedInputs().find((r) => r.source === "artifact");
            expect(upstream?.hash).toBe(expected);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("drops a directory read from lineage instead of failing the step", async () => {
        // Reproduces the staging failure: a command that lists a mounted directory
        // (e.g. `list.files("/a1/data")`) gets the dir tracked as an input by the
        // inotify frame. A directory is not a content-attestable file artifact, so
        // reconcile must drop it — not throw.
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        try {
            await mkdir(join(root, "data"), { recursive: true });
            await mkdir(join(root, "runs/run-001/de/output"), { recursive: true });
            await writeFile(join(root, "runs/run-001/de/output/result.csv"), "result\n1\n");

            const collector = new ProvenanceCollector({ stepId: "de", runId: "run-001" });
            feedExecFrame({
                callId: "c1",
                by: { model: "test-model" },
                collector,
                mountRoot: `/${RID}`,
                command: ["Rscript", "scripts/de.R"],
                exitCode: 0,
                durationMs: 100,
                provenance: {
                    disabled: false,
                    reads: [{ path: `/${RID}/data`, layers: ["inotify"] }],
                    writes: [{ path: `/${RID}/runs/run-001/de/output/result.csv`, layers: ["inotify"] }],
                    deletes: [],
                },
            });
            const manifest: ArtifactManifestEntry[] = [{ stepId: "de", runId: "run-001", path: "output/result.csv", size: 0, type: "output", hash: "" }];

            const result = await reconcileDeRun(root, manifest, collector);

            expect(result.manifest).toHaveLength(1);
            // The directory ref is gone from both the tracked inputs and any record.
            expect(collector.getTrackedInputs().some((r) => r.path === `/${RID}/data`)).toBe(false);
            const recordInputs = collector.getRecords().flatMap((r) => r.inputs);
            expect(recordInputs.some((i) => i.path === `/${RID}/data`)).toBe(false);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("drops a read resolving outside the analysis tree instead of failing the step", async () => {
        // The field failure this behaviour exists for: a capture layer reported a
        // read of `/{RID}/..` — the container root, since the tree mounts at
        // `/{RID}` — which maps to a host path ABOVE the workspace root. It is not
        // attestable and not this analysis's lineage, but it is not drift either:
        // throwing here killed a whole enrichment run in the field.
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        const logger = createCapturingLogger();
        try {
            const { collector, result } = await reconcileStagedFrame({
                root,
                reads: [{ path: `/${RID}/..`, layers: ["preload"] }],
                command: ["python3", "scripts/enrich.py"],
                logger,
            });

            // The step survives and its real output still reconciles.
            expect(result.manifest).toHaveLength(1);
            // The out-of-tree ref is gone from both the tracked inputs and any record.
            expect(collector.getTrackedInputs().some((r) => r.path === `/${RID}/..`)).toBe(false);
            expect(
                collector
                    .getRecords()
                    .flatMap((r) => r.inputs)
                    .some((i) => i.path === `/${RID}/..`),
            ).toBe(false);

            // Dropping lineage is never silent — the warn names the ref and the bound.
            const warns = logger.records.filter((r) => r.level === "warn");
            expect(warns).toHaveLength(1);
            expect(presentAt(warns, 0).msg).toBe("[attest-inputs] dropping out-of-tree input from lineage");
            expect(presentAt(warns, 0).fields).toMatchObject({
                runId: "run-001",
                stepId: "de",
                path: `/${RID}/..`,
                boundSite: "workspace-root",
            });
            // A drop is not a failure: nothing is logged at error.
            expect(logger.records.filter((r) => r.level === "error")).toHaveLength(0);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("drops a read that never names the mount root (container-prefix bound)", async () => {
        // The other bound: a frame report naming somewhere outside the mount
        // entirely — a hook that failed to filter, e.g. a leaked stdlib read.
        // `feedExecFrame` keeps such a path verbatim on the ref, so reconcile
        // sees the real name and reaches the same verdict as the workspace-root
        // bound: out of scope, not drift. A root that is a safe id reads as a
        // tree of another analysis, and the view of the step refuses it; a root
        // that is no safe id never reaches the view.
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        const logger = createCapturingLogger();
        try {
            const { collector, result } = await reconcileStagedFrame({
                root,
                reads: [
                    { path: "/etc/passwd", layers: ["preload"] },
                    { path: "/../etc/passwd", layers: ["preload"] },
                ],
                logger,
            });

            expect(result.manifest).toHaveLength(1);
            expect(collector.getTrackedInputs()).toEqual([]);

            const warns = logger.records.filter((r) => r.level === "warn");
            expect(warns).toHaveLength(2);
            expect(presentAt(warns, 0).fields).toMatchObject({ path: "/../etc/passwd", boundSite: "container-prefix" });
            expect(presentAt(warns, 1).fields).toMatchObject({ path: "/etc/passwd", dropSite: "other-analysis-out-of-view" });
            expect(logger.records.filter((r) => r.level === "error")).toHaveLength(0);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("does not attest an output entry whose symlink escapes the tree, and the run continues", async () => {
        // The sandbox can plant `output/leak.csv -> <outside secret>`; the lexical
        // step-root bound passes (the string is in-bounds), so only the realpath
        // classification keeps the escaping bytes out of the attested manifest.
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        const logger = createCapturingLogger();
        try {
            const secret = join(sessionPath, "outside-secret.txt");
            await writeFile(secret, "PRIVATE KEY\n");
            await mkdir(join(root, "runs/run-001/de/output"), { recursive: true });
            await writeFile(join(root, "runs/run-001/de/output/result.csv"), "result\n1\n");
            await symlink(secret, join(root, "runs/run-001/de/output/leak.csv"));

            const collector = new ProvenanceCollector({ stepId: "de", runId: "run-001" });
            feedExecFrame({
                callId: "c1",
                by: { model: "test-model" },
                collector,
                mountRoot: `/${RID}`,
                command: ["python3", "scripts/de.py"],
                exitCode: 0,
                durationMs: 100,
                provenance: {
                    disabled: false,
                    reads: [],
                    writes: [
                        { path: `/${RID}/runs/run-001/de/output/result.csv`, layers: ["inotify"] },
                        { path: `/${RID}/runs/run-001/de/output/leak.csv`, layers: ["inotify"] },
                    ],
                    deletes: [],
                },
            });
            const manifest: ArtifactManifestEntry[] = [
                { stepId: "de", runId: "run-001", path: "output/result.csv", size: 0, type: "output", hash: "" },
                { stepId: "de", runId: "run-001", path: "output/leak.csv", size: 0, type: "output", hash: "" },
            ];

            const result = await reconcileDeRun(root, manifest, collector, logger);

            // The escaping entry is skipped — no hash of the outside bytes is
            // recorded anywhere — while the real output still reconciles.
            expect(result.manifest.map((e) => e.path)).toEqual(["output/result.csv"]);
            const outsideHash = await computeSha256File(secret);
            expect(result.manifest.some((e) => e.hash === outsideHash)).toBe(false);

            const warns = logger.records.filter((r) => r.level === "warn");
            expect(warns).toHaveLength(1);
            expect(presentAt(warns, 0).msg).toBe("[hash-results] dropping a result that leads out of the folder of the step");
            expect(presentAt(warns, 0).fields).toMatchObject({ path: "output/leak.csv" });
            // A skip is not a failure: the reconcile completes without an error.
            expect(logger.records.filter((r) => r.level === "error")).toHaveLength(0);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("drops an input whose symlink escapes the tree from lineage", async () => {
        // Same hole on the input side: the tracked read names an in-tree path,
        // but the path is a symlink to an outside file, so hashing through it
        // would attest outside bytes as this analysis's lineage.
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        const logger = createCapturingLogger();
        const upstreamRel = "runs/run-001/qc/output/qc.csv";
        try {
            const { collector, result } = await reconcileStagedFrame({
                root,
                dependsOn: ["qc"],
                reads: [{ path: `/${RID}/${upstreamRel}`, layers: ["python"] }],
                stage: async (stagedRoot) => {
                    const secret = join(sessionPath, "outside-secret.txt");
                    await writeFile(secret, "PRIVATE KEY\n");
                    await mkdir(join(stagedRoot, "runs/run-001/qc/output"), { recursive: true });
                    await symlink(secret, join(stagedRoot, upstreamRel));
                },
                logger,
            });

            // The step survives; the escaping ref leaves the tracked inputs and
            // every record, so registration never sees the outside bytes' edge.
            expect(result.manifest).toHaveLength(1);
            expect(collector.getTrackedInputs()).toEqual([]);
            expect(collector.getRecords().flatMap((r) => r.inputs)).toHaveLength(0);

            const warns = logger.records.filter((r) => r.level === "warn");
            expect(warns).toHaveLength(1);
            expect(presentAt(warns, 0).msg).toBe("[attest-inputs] dropping out-of-tree input from lineage");
            expect(presentAt(warns, 0).fields).toMatchObject({ path: `/${RID}/${upstreamRel}`, boundSite: "realpath" });
            expect(logger.records.filter((r) => r.level === "error")).toHaveLength(0);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("drops an input that is not present at reconcile instead of failing the step", async () => {
        const { sessionPath, root, upstreamRel, collector, manifest } = await setup({ writeUpstream: false });
        try {
            const result = await reconcileDeRun(root, manifest, collector);

            // The step's own output still reconciles, and the unhashable ref
            // leaves both the tracked inputs and every record that cited it —
            // registration never sees a hashless edge.
            expect(result.manifest).toHaveLength(1);
            expect(collector.getTrackedInputs().some((r) => r.path === `/${RID}/${upstreamRel}`)).toBe(false);
            expect(collector.getRecords().flatMap((r) => r.inputs)).toHaveLength(0);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("names the dropped input and its drop site in the log", async () => {
        // A dropped edge is invisible by nature — the lineage graph simply lacks
        // it — so this record is the only account of which input the step lost
        // and why. It is also how a reader tells a noisy capture layer from an
        // artifact that genuinely vanished under the step.
        const { sessionPath, root, upstreamRel, collector, manifest } = await setup({ writeUpstream: false });
        const logger = createCapturingLogger();
        try {
            await reconcileDeRun(root, manifest, collector, logger);

            const warns = logger.records.filter((r) => r.level === "warn");
            expect(warns).toHaveLength(1);
            expect(presentAt(warns, 0).msg).toBe("[attest-inputs] dropping an input that is not present from lineage");
            expect(presentAt(warns, 0).fields).toMatchObject({
                // Which step, which input, and how it was classified — the read's
                // `source` is what says whether the step ever declared this input.
                runId: "run-001",
                stepId: "de",
                agentId: "agent-x",
                path: `/${RID}/${upstreamRel}`,
                source: "artifact",
                dropSite: "input-enoent",
            });
            expect(logger.records.filter((r) => r.level === "error")).toHaveLength(0);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("a traceback's source-file probe under an upstream step does not fail the step", async () => {
        // The reported failure, end to end. The step ran a script living in its
        // upstream's `scripts/` directory; the script died with an uncaught
        // pandas KeyError, and CPython's traceback printer looked for the Cython
        // source of the frame by probing "<entry>/hashtable_class_helper.pxi"
        // for every sys.path entry — sys.path[0] being that same directory. The
        // Python audit hook fires before the open, so the failed probe was
        // reported as a read; the path classifies `upstream` (a declared
        // dependency), which is attested. The step had already finished its work
        // when reconcile killed it over a file that never existed.
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        const logger = createCapturingLogger();
        const phantomRel = "runs/run-001/qc/scripts/hashtable_class_helper.pxi";
        const scriptRel = "runs/run-001/qc/scripts/qc.py";
        try {
            await mkdir(join(root, "runs/run-001/qc/scripts"), { recursive: true });
            await writeFile(join(root, scriptRel), "import pandas as pd\n");
            await mkdir(join(root, "runs/run-001/de/output"), { recursive: true });
            await writeFile(join(root, "runs/run-001/de/output/result.csv"), "result\n1\n");

            const collector = new ProvenanceCollector({ stepId: "de", runId: "run-001", dependsOn: ["qc"] });
            feedExecFrame({
                callId: "c1",
                by: { model: "test-model" },
                collector,
                mountRoot: `/${RID}`,
                command: ["python3", `/${RID}/${scriptRel}`],
                exitCode: 1,
                durationMs: 100,
                provenance: {
                    disabled: false,
                    reads: [
                        { path: `/${RID}/${scriptRel}`, layers: ["python"] },
                        { path: `/${RID}/${phantomRel}`, layers: ["python"] },
                    ],
                    writes: [{ path: `/${RID}/runs/run-001/de/output/result.csv`, layers: ["inotify"] }],
                    deletes: [],
                },
            });
            const manifest: ArtifactManifestEntry[] = [{ stepId: "de", runId: "run-001", path: "output/result.csv", size: 0, type: "output", hash: "" }];

            const result = await reconcileDeRun(root, manifest, collector, logger);

            expect(result.manifest).toHaveLength(1);
            // The probe is gone; the real read of the script it was probing for
            // survives, attested.
            const tracked = collector.getTrackedInputs();
            expect(tracked.map((r) => r.path)).toEqual([`/${RID}/${scriptRel}`]);
            expect(presentAt(tracked, 0).hash).toBe(await computeSha256File(join(root, scriptRel)));
            expect(logger.records.filter((r) => r.level === "error")).toHaveLength(0);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("stays silent when no logger is wired, without failing the reconcile", async () => {
        const { sessionPath, root, collector, manifest } = await setup({ writeUpstream: true });
        try {
            const result = await reconcileDeRun(root, manifest, collector);
            expect(result.manifest).toHaveLength(1);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });
});

describe("the hashes of a step — input hashes at scale", () => {
    test("each attested input carries the size of its stat beside its hash", async () => {
        const { sessionPath, root, upstreamRel, collector, manifest } = await setup({ writeUpstream: true });
        try {
            await reconcileDeRun(root, manifest, collector);
            const upstream = collector.getTrackedInputs().find((r) => r.source === "artifact");
            expect(upstream?.size).toBe((await stat(join(root, upstreamRel))).size);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("an input with a hash and no size gets the size of its stat and keeps its hash", async () => {
        const { sessionPath, root, collector, manifest } = await setup({ writeUpstream: true });
        const dataRel = "data/inputs/f1/seqs.fasta";
        try {
            await mkdir(join(root, "data/inputs/f1"), { recursive: true });
            await writeFile(join(root, dataRel), ">s1\nACGT\n");
            const hash = await computeSha256File(join(root, dataRel));
            // The ref of a call record that a read tool wrote before its read carried a size.
            const ref = collector.trackInputAccess(`/${RID}`, dataRel, null);
            if (ref === null) throw new Error("expected a data input to be tracked");
            ref.hash = hash;

            await reconcileDeRun(root, manifest, collector);

            expect(ref.hash).toBe(hash);
            expect(ref.size).toBe((await stat(join(root, dataRel))).size);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("many inputs get the hash of their own bytes, in ref order", async () => {
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        try {
            const names = Array.from({ length: 12 }, (_, i) => `data/inputs/local/f${i}.csv`);
            const { collector } = await reconcileStagedFrame({
                root,
                reads: names.map((name) => ({ path: `/${RID}/${name}`, layers: ["python"] })),
                stage: async (r) => {
                    await mkdir(join(r, "data/inputs/local"), { recursive: true });
                    for (const [i, name] of names.entries()) await writeFile(join(r, name), `value,${i}\n`);
                },
            });
            const tracked = collector.getTrackedInputs();
            expect(tracked.map((ref) => ref.path)).toEqual(names.map((name) => `/${RID}/${name}`));
            for (const [i, name] of names.entries()) expect(presentAt(tracked, i).hash).toBe(await computeSha256File(join(root, name)));
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("an input edited in place after an earlier reconcile gets the hash of its new bytes", async () => {
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        const rel = "data/inputs/local/counts.csv";
        const reads = [{ path: `/${RID}/${rel}`, layers: ["python"] }];
        try {
            await mkdir(join(root, "data/inputs/local"), { recursive: true });
            await writeFile(join(root, rel), "gene,count\nTP53,42\n");
            const before = await stat(join(root, rel));
            const first = await reconcileStagedFrame({ root, reads });
            const firstHash = presentAt(first.collector.getTrackedInputs(), 0).hash;

            // Same size and same mtime: only the ctime and the bytes tell the two apart.
            await writeFile(join(root, rel), "gene,count\nTP53,43\n");
            await utimes(join(root, rel), before.atime, before.mtime);
            const second = await reconcileStagedFrame({ root, reads });

            expect(presentAt(second.collector.getTrackedInputs(), 0).hash).toBe(await computeSha256File(join(root, rel)));
            expect(presentAt(second.collector.getTrackedInputs(), 0).hash).not.toBe(firstHash);
        } finally {
            __clearInputHashCacheForTest();
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("a read of an own file and an input with a hash and a size stay as they are, with no look at the disk", async () => {
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        try {
            const collector = new ProvenanceCollector({ stepId: "de", runId: "run-001" });
            const attested = { hash: `sha256:${"a".repeat(64)}`, size: 7 };
            collector.trackInputAccess(`/${RID}`, "runs/run-001/de/work/own.csv", null);
            collector.trackInputAccess(`/${RID}`, "data/inputs/f1/read.csv", attested);

            await reconcileDeRun(root, [], collector);

            expect(collector.getTrackedInputs()).toMatchObject([{ source: "own" }, { source: "input", ...attested }]);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("a fault of the stat fails the reconcile, with a log record that names the read", async () => {
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        const logger = createCapturingLogger();
        try {
            await mkdir(join(root, "data/inputs/local"), { recursive: true });
            await writeFile(join(root, "data/inputs/local/a.csv"), "x\n");
            const path = `/${RID}/data/inputs/local/a.csv/below`;

            const reconcile = reconcileStagedFrame({ root, reads: [{ path, layers: ["python"] }], logger });

            await expect(reconcile).rejects.toMatchObject({ code: "ENOTDIR" });
            expect(logger.records.filter(({ level }) => level === "error").map(({ fields }) => [fields.throwSite, fields.path])).toEqual([
                ["input-stat", path],
            ]);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("a folder that refuses the resolution of a path fails the reconcile, with no log record", async () => {
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        const locked = join(root, "data/inputs/locked");
        const logger = createCapturingLogger();
        try {
            await mkdir(locked, { recursive: true });
            await chmod(locked, 0o000);

            const reconcile = reconcileStagedFrame({ root, reads: [{ path: `/${RID}/data/inputs/locked/a.csv`, layers: ["python"] }], logger });

            await expect(reconcile).rejects.toMatchObject({ code: "EACCES" });
            expect(logger.records.filter(({ level }) => level === "error")).toEqual([]);
        } finally {
            await chmod(locked, 0o755);
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("an input that cannot be read fails the reconcile with the read error", async () => {
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        const rel = "data/inputs/local/locked.csv";
        try {
            await mkdir(join(root, "data/inputs/local"), { recursive: true });
            await writeFile(join(root, rel), "x\n");
            await chmod(join(root, rel), 0o000);
            const reconcile = reconcileStagedFrame({ root, reads: [{ path: `/${RID}/${rel}`, layers: ["python"] }] });
            await expect(reconcile).rejects.toMatchObject({ code: "EACCES" });
        } finally {
            await chmod(join(root, rel), 0o644);
            await rm(sessionPath, { recursive: true, force: true });
        }
    });
});

describe("the hashes of a step — undeclared sibling reads", () => {
    test("a vanished undeclared sibling read does not fail the step", async () => {
        // The reported failure: a concurrently-running step wrote a scratch file,
        // this step's capture layer observed it, and the writer deleted it before
        // reconcile. Refusing the edge at classification is what leaves nothing
        // here to attest — reconcile fails a step only over a *tracked* input.
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        const outRel = "output/result.csv";
        try {
            await mkdir(join(root, "runs/run-001/de/output"), { recursive: true });
            await writeFile(join(root, "runs/run-001/de", outRel), "result\n1\n");

            const collector = new ProvenanceCollector({ stepId: "de", runId: "run-001", dependsOn: ["qc"] });
            feedExecFrame({
                callId: "c1",
                by: { model: "test-model" },
                collector,
                mountRoot: `/${RID}`,
                command: ["python3", "scripts/de.py"],
                exitCode: 0,
                durationMs: 100,
                provenance: {
                    disabled: false,
                    // `norm` is not declared, and its scratch file was never written
                    // to this tree — exactly the state reconcile would have hit.
                    reads: [{ path: `/${RID}/runs/run-001/norm/output/_scratch.csv`, layers: ["inotify"] }],
                    writes: [{ path: `/${RID}/runs/run-001/de/${outRel}`, layers: ["inotify"] }],
                    deletes: [],
                },
            });

            const manifest: ArtifactManifestEntry[] = [{ stepId: "de", runId: "run-001", path: outRel, size: 0, type: "output", hash: "" }];

            const result = await reconcileDeRun(root, manifest, collector);

            expect(collector.getTrackedInputs()).toEqual([]);
            expect(result.manifest).toHaveLength(1);
            expect(presentAt(result.manifest, 0).hash).not.toBe("");
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("the same read, if tracked, is dropped at reconcile — the refusal is what avoids the edge", async () => {
        // Guards the test above from passing vacuously: force the ref into the
        // collector the way an admissible classification would, and it reaches
        // reconcile, which drops it and says so. Refusing at classification is
        // what keeps the edge from ever being asserted; reconcile is the backstop
        // that keeps an asserted-then-vanished one from being registered.
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        const outRel = "output/result.csv";
        const scratchRel = "runs/run-001/norm/output/_scratch.csv";
        const logger = createCapturingLogger();
        try {
            await mkdir(join(root, "runs/run-001/de/output"), { recursive: true });
            await writeFile(join(root, "runs/run-001/de", outRel), "result\n1\n");

            const collector = new ProvenanceCollector({ stepId: "de", runId: "run-001", dependsOn: ["qc"] });
            collector.trackInputAccess(`/${RID}`, scratchRel, null, {
                source: "artifact",
                stepId: "norm",
                runId: "run-001",
            });

            const manifest: ArtifactManifestEntry[] = [{ stepId: "de", runId: "run-001", path: outRel, size: 0, type: "output", hash: "" }];

            const result = await reconcileDeRun(root, manifest, collector, logger);

            expect(result.manifest).toHaveLength(1);
            expect(collector.getTrackedInputs()).toEqual([]);
            const warns = logger.records.filter((r) => r.level === "warn");
            expect(warns).toHaveLength(1);
            expect(presentAt(warns, 0).fields).toMatchObject({ path: `/${RID}/${scratchRel}`, dropSite: "input-enoent" });
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });
});

describe("the hashes of a step — metric labels", () => {
    test("the two reconcile counters carry agent_id (and reason), never step_id", async () => {
        // A per-step label multiplies the series count without bound; the
        // counters stay at one series per agent (per reason).
        const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
        const provider = new MeterProvider({
            readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })],
        });
        metrics.setGlobalMeterProvider(provider);
        __resetMetricsForTest();

        // A phantom manifest entry (never written) drops one manifest entry, and
        // the absent upstream input drops one lineage input with reason `missing`.
        const { sessionPath, root, collector, manifest } = await setup({ writeUpstream: false });
        try {
            manifest.push({ stepId: "de", runId: "run-001", path: "output/phantom.csv", size: 0, type: "output", hash: "" });
            await reconcileDeRun(root, manifest, collector);

            await provider.forceFlush();
            const exported = exporter
                .getMetrics()
                .flatMap((rm) => rm.scopeMetrics)
                .flatMap((sm) => sm.metrics);
            const dropped = exported.find((m) => m.descriptor.name === "cortex.artifact.reconcile.dropped");
            const inputDropped = exported.find((m) => m.descriptor.name === "cortex.artifact.reconcile.input_dropped");

            expect(dropped?.dataPoints.map((p) => p.attributes)).toEqual([{ agent_id: "agent-x" }]);
            expect(inputDropped?.dataPoints.map((p) => p.attributes)).toEqual([{ agent_id: "agent-x", reason: "missing" }]);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
            await provider.shutdown();
            metrics.disable();
            __resetMetricsForTest();
        }
    });
});

describe("a file-tool write that a command run reports again", () => {
    test("a command whose write leaves the bytes of the latest file-tool version did not make the file: the file-tool record stays", async () => {
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        try {
            const root = join(sessionPath, RID);
            const scriptRel = "work/qc.R";
            await mkdir(join(root, "runs/run-001/de/work"), { recursive: true });
            await writeFile(join(root, "runs/run-001/de", scriptRel), "library(DESeq2)\n");
            const rendered = await computeSha256File(join(root, "runs/run-001/de", scriptRel));
            const template = {
                template: "tpl-qc-eda@1.4.0",
                label: "QC",
                method: { id: "M-0001", label: "VST and PCA" },
                settings: [],
                overrides: [],
                environmentMatch: "exact",
            };
            const collector = new ProvenanceCollector({ stepId: "de", runId: "run-001" });
            collector.recordFileToolWrite(
                {
                    path: `runs/run-001/de/${scriptRel}`,
                    hash: rendered,
                    size: 16,
                    toolName: "run_template",
                    invocationId: "call-1",
                    template,
                },
                { model: "test-model" },
            );
            // The watcher of the sandbox reports the host write of the script inside the window of the run that reads it.
            collector.recordCommandExecution("Rscript", [scriptRel], 0, 100, [{ path: scriptRel, hash: "", size: 0 }], { model: "test-model" });

            await reconcileDeRun(root, [{ stepId: "de", runId: "run-001", path: scriptRel, size: 16, type: "script" }], collector);

            expect(collector.getRecords().map((record) => [record.outputPath, record.producer])).toEqual([
                [scriptRel, { type: "file_tool", tool: "run_template", invocationId: "call-1", by: { model: "test-model" }, template }],
            ]);
            expect(collector.getSupersededRecords()).toEqual([]);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test("a command that changed the bytes made the new version, and the file-tool write stays an earlier version", async () => {
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        try {
            const root = join(sessionPath, RID);
            const scriptRel = "work/qc.R";
            await mkdir(join(root, "runs/run-001/de/work"), { recursive: true });
            await writeFile(join(root, "runs/run-001/de", scriptRel), "library(DESeq2)\n# changed by the run\n");
            const collector = new ProvenanceCollector({ stepId: "de", runId: "run-001" });
            collector.recordFileToolWrite(
                {
                    path: `runs/run-001/de/${scriptRel}`,
                    hash: "sha256:render",
                    size: 16,
                    toolName: "run_template",
                    invocationId: "call-1",
                },
                { model: "test-model" },
            );
            collector.recordCommandExecution("sed", ["-i", "s/x/y/", scriptRel], 0, 100, [{ path: scriptRel, hash: "", size: 0 }], { model: "test-model" });

            await reconcileDeRun(root, [{ stepId: "de", runId: "run-001", path: scriptRel, size: 16, type: "script" }], collector);

            expect(collector.getRecords().map((record) => record.producer.type)).toEqual(["command"]);
            expect(collector.getSupersededRecords().map((record) => record.outputHash)).toEqual(["sha256:render"]);
        } finally {
            await rm(sessionPath, { recursive: true, force: true });
        }
    });

    test.each([
        { op: "stat", failTimes: 1 },
        { op: "stat", failTimes: 10 },
        { op: "hash", failTimes: 1 },
        { op: "hash", failTimes: 10 },
        { op: "realpath", failTimes: 1 },
        { op: "realpath", failTimes: 10 },
    ] as const)("handles $op ESTALE when failing $failTimes time(s)", async ({ op, failTimes }) => {
        const fsPromises = await import("node:fs/promises");
        const fsHelpers = await import("../../lib/fs-helpers.js");
        const { mock } = await import("bun:test");
        const sessionPath = await mkdtemp(join(tmpdir(), "cortex-reconcile-"));
        const root = join(sessionPath, RID);
        const upstreamRel = "runs/run-001/qc/output/qc.csv";
        const realStat = fsPromises.stat;
        const realRealpath = fsPromises.realpath;
        const realHash = fsHelpers.computeSha256File;
        let attempts = 0;
        const staleError = () => Object.assign(new Error("stale"), { code: "ESTALE" });
        __clearInputHashCacheForTest();
        try {
            await mkdir(join(root, "runs/run-001/qc/output"), { recursive: true });
            await writeFile(join(root, upstreamRel), "gene,count\nTP53,42\n");
            const expectedHash = await realHash(join(root, upstreamRel));
            const collector = new ProvenanceCollector({ stepId: "de", runId: "run-001", dependsOn: ["qc"] });
            feedExecFrame({
                callId: "c1",
                by: { model: "test-model" },
                collector,
                mountRoot: `/${RID}`,
                command: ["python3", "scripts/de.py"],
                exitCode: 0,
                durationMs: 100,
                provenance: {
                    disabled: false,
                    reads: [{ path: `/${RID}/${upstreamRel}`, layers: ["python"] }],
                    writes: [],
                    deletes: [],
                },
            });
            if (op === "stat") {
                await mock.module("node:fs/promises", () => ({
                    ...fsPromises,
                    stat: (p: Parameters<typeof realStat>[0], o?: Parameters<typeof realStat>[1]) =>
                        String(p).endsWith(upstreamRel) && attempts++ < failTimes ? Promise.reject(staleError()) : realStat(p, o),
                }));
            } else if (op === "realpath") {
                await mock.module("node:fs/promises", () => ({
                    ...fsPromises,
                    realpath: (p: Parameters<typeof realRealpath>[0], o?: Parameters<typeof realRealpath>[1]) =>
                        String(p).endsWith(upstreamRel) && attempts++ < failTimes ? Promise.reject(staleError()) : realRealpath(p, o),
                }));
            } else {
                await mock.module("../../lib/fs-helpers.js", () => ({
                    ...fsHelpers,
                    computeSha256File: (p: string) => (p.endsWith(upstreamRel) && attempts++ < failTimes ? Promise.reject(staleError()) : realHash(p)),
                }));
            }
            if (failTimes === 1) {
                await reconcileDeRun(root, [], collector);
                expect(attempts).toBe(2);
                expect(collector.getTrackedInputs().map((ref) => [ref.path, ref.hash])).toEqual([[`/${RID}/${upstreamRel}`, expectedHash]]);
            } else {
                await expect(reconcileDeRun(root, [], collector)).rejects.toThrow("could not be read again");
                expect(attempts).toBe(3);
                expect(collector.getTrackedInputs().map((ref) => ref.path)).toEqual([`/${RID}/${upstreamRel}`]);
            }
        } finally {
            await mock.module("node:fs/promises", () => ({ ...fsPromises, stat: realStat, realpath: realRealpath }));
            await mock.module("../../lib/fs-helpers.js", () => ({ ...fsHelpers, computeSha256File: realHash }));
            await rm(sessionPath, { recursive: true, force: true });
        }
    });
});
