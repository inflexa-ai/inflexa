/**
 * The tests of the record tool, against the Postgres test schema.
 *
 * Each test drives the tool through `execute` with a session in memory, the real version store, the real
 * thread store, and the fixture resolver. The store is real, thus each test asserts the durable state and not a spy.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";

import { createNoopLogger } from "../../../lib/console-logger.js";
import type { Logger } from "../../../lib/logger.js";
import { createThreadStore, type ThreadStore } from "../../../memory/thread-store.js";
import type { DraftDocument } from "../../../report-model/draft.js";
import { createFixtureResolver } from "../../../report-model/fixture-resolver.js";
import type { ReportSnapshot } from "../../../report-model/reference-resolver.js";
import { createCapturingLogger } from "../../../__tests__/setup/logger.js";
import { withSchema } from "../../../__tests__/setup/postgres.js";
import { upsertAnalysis } from "../../../state/analyses.js";
import { seedSessionItem } from "../../../state/__fixtures__/items.js";
import type { DerivationRecord } from "../../../state/report-session-state.js";
import { createReportVersionStore, type ReportVersionStore } from "../../../state/report-versions.js";
import { reportSessionDerivedDir } from "../../../workspace/paths.js";
import type { ToolContext } from "../../define-tool.js";
import type { ReportSessionStateGateway } from "../../report-authoring/authoring-tools.js";
import type { ProvenanceSeam, SessionProvenanceEvent } from "../../../provenance/seam.js";
import { createPreviewReportTool } from "../preview-report.js";
import { createRecordVersionTool, type RecordVersionResult } from "../record-version.js";
import { readAccessOver } from "../../../workspace/__fixtures__/read-access.js";
import { memorySession, sessionContext } from "../__fixtures__/session.js";
import { resolveReportAssetFromInstallation } from "../../../report-render/asset-lookup.js";
import { createLookAtBlockTool } from "../look-at-block.js";

const ANALYSIS_ID = "analysis-001";

/** Each workspace root that a test made. The cleanup removes them after the suite. */
const createdRoots: string[] = [];

/** Make one temp directory as a workspace root, and register it for the cleanup. */
async function makeRoot(prefix: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), prefix));
    createdRoots.push(root);
    return root;
}

/** A snapshot with one readable artifact that the metric binds to. */
const metricSnapshot: ReportSnapshot = { artifacts: { "data/x.csv": { hash: "sha256:aaa", rows: [{ n: 42 }] } } };

/** A valid draft with one metric that resolves to the scalar 42. An assert value forces a value-tier failure. */
function metricDoc(assertValue?: number): DraftDocument {
    return {
        title: "Report",
        sections: [
            {
                kind: "section",
                id: "s1",
                title: "Intro",
                blocks: [
                    {
                        kind: "metric",
                        id: "m1",
                        label: "count",
                        value: {
                            kind: "artifact-value",
                            path: "data/x.csv",
                            hash: "sha256:aaa",
                            locator: { column: "n", row: 0 },
                            assert: assertValue === undefined ? undefined : { value: assertValue },
                        },
                    },
                ],
            },
        ],
    };
}

/** The content hash that every derived table of these tests carries. */
const DERIVED_HASH = `sha256:${"b".repeat(64)}`;

/** One derivation record of a session. The output path is the workspace-relative path that the record holds. */
function derivation(outputPath: string): DerivationRecord {
    return {
        outputPath,
        outputHash: DERIVED_HASH,
        sources: [{ path: "data/x.csv", hash: "sha256:aaa" }],
        scriptHash: `sha256:${"c".repeat(64)}`,
        script: "import pandas",
    };
}

/** The path of one derived table of a thread, under the derived directory of its session. */
function derivedPath(threadId: string, name: string): string {
    return `${reportSessionDerivedDir(threadId)}/${name}`;
}

/** A snapshot that holds the metric artifact and each named derived table. */
function snapshotWithDerived(paths: readonly string[]): ReportSnapshot {
    const artifacts: ReportSnapshot["artifacts"] = { ...metricSnapshot.artifacts };
    for (const path of paths) {
        artifacts[path] = { hash: DERIVED_HASH, rows: [{ gene: "TP53", padj: 0.004 }] };
    }
    return { artifacts };
}

/** A valid draft with the metric of `metricDoc` and one table that binds the given derived path. */
function docWithTable(path: string): DraftDocument {
    const draft = metricDoc();
    const section = draft.sections[0];
    if (section === undefined) throw new Error("the metric draft holds no section");
    section.blocks.push({ kind: "table", id: "tb1", binding: { kind: "artifact-table", path, hash: DERIVED_HASH } });
    return draft;
}

/** A valid draft with the metric of `metricDoc` and one chart that binds the given derived path. */
function docWithChart(path: string): DraftDocument {
    const draft = metricDoc();
    const section = draft.sections[0];
    if (section === undefined) throw new Error("the metric draft holds no section");
    section.blocks.push({
        kind: "chart",
        id: "ch1",
        binding: { kind: "artifact-table", path, hash: DERIVED_HASH },
        chartType: "bar",
        encoding: { x: "gene", y: "padj" },
    });
    return draft;
}

/** Write one file under a workspace root, and make each directory over it. */
async function stageFile(root: string, path: string): Promise<string> {
    const absolute = join(root, path);
    await mkdir(join(absolute, ".."), { recursive: true });
    await writeFile(absolute, "gene,padj\nTP53,0.004\n", "utf8");
    return absolute;
}

/** Write the item of a file of the session, the same as a write of the session does. */
async function registerSessionFile(pool: Pool, threadId: string, path: string): Promise<void> {
    await seedSessionItem(pool, ANALYSIS_ID, path, threadId, DERIVED_HASH);
}

/** The paths of the items of a thread, in path order. */
async function sessionItemPaths(pool: Pool, threadId: string): Promise<string[]> {
    const { rows } = await pool.query<{ path: string }>("SELECT path FROM cortex_outputs WHERE thread_id = $1 ORDER BY path", [threadId]);
    return rows.map((row) => row.path);
}

/** A logger that keeps each warn message, thus a test reads the one record of a failed prune. */
function recordingLogger(): { logger: Logger; warns: string[] } {
    const warns: string[] = [];
    const logger: Logger = {
        ...createNoopLogger(),
        warn: (msg) => {
            warns.push(msg);
        },
        with: () => logger,
        named: () => logger,
    };
    return { logger, warns };
}

function gatewayFor(
    threadId: string,
    document: DraftDocument,
    snapshot: ReportSnapshot,
    derivations: readonly DerivationRecord[] = [],
): ReportSessionStateGateway {
    return memorySession(threadId, document, snapshot, derivations).gateway;
}

/** A tool context whose scope names a report thread. */
function ctxForThread(threadId: string): ToolContext {
    return sessionContext(threadId).ctx;
}

/** Look at the chart of `docWithChart`. */
async function look(gateway: ReportSessionStateGateway, threadId: string, root: string): Promise<void> {
    const tool = createLookAtBlockTool({
        gateway,
        makeResolver: () => Promise.resolve(createFixtureResolver()),
        readAccess: readAccessOver(root),
        resolveAsset: resolveReportAssetFromInstallation,
    });
    const looked = (await tool.execute({ blockIds: ["ch1"] }, ctxForThread(threadId)))._unsafeUnwrap();
    if (looked.outcome !== "looked") throw new Error(looked.outcome);
}

describe("createRecordVersionTool", () => {
    let pool: Pool;
    let drop: () => Promise<void>;
    let store: ReportVersionStore;
    let threads: ThreadStore;
    /** The workspace root of the suite. The prune resolves the derived directory of a session under it. */
    let suiteRoot: string;

    beforeAll(async () => {
        const ctx = await withSchema("record_report_version");
        pool = ctx.pool;
        drop = ctx.drop;
        store = createReportVersionStore({ pool });
        threads = createThreadStore(pool);
        (await upsertAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
        suiteRoot = await makeRoot("record-suite-");
    });

    afterAll(async () => {
        for (const root of createdRoots) {
            await rm(root, { recursive: true, force: true });
        }
        await drop();
    });

    function makeTool(gateway: ReportSessionStateGateway, root?: string, logger?: Logger, emitSessionEvent?: ProvenanceSeam["emitSessionEvent"]) {
        return createRecordVersionTool({
            gateway,
            store,
            threads,
            pool,
            resolveWorkspaceRoot: () => Promise.resolve(root ?? suiteRoot),
            readAccess: readAccessOver(root ?? suiteRoot),
            makeResolver: () => Promise.resolve(createFixtureResolver()),
            logger,
            provenance: { emitSessionEvent },
        });
    }

    /** Anchor one report thread and its parent conversation, thus the record reaches the store. */
    async function anchorThread(threadId: string, parentId: string): Promise<void> {
        (await threads.createThread({ userId: "u-1", threadId: parentId, analysisId: ANALYSIS_ID }))._unsafeUnwrap();
        (
            await threads.createThread({ userId: "u-1", threadId, analysisId: ANALYSIS_ID, type: "report", parentThreadId: parentId, parentSeq: 1 })
        )._unsafeUnwrap();
    }

    it("records nothing and names the block when an assert fails", async () => {
        const threadId = "thread-invalid";
        const doc = metricDoc(999);
        const tool = makeTool(gatewayFor(threadId, doc, metricSnapshot));

        const result = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

        expect(result.outcome).toBe("unresolved-references");
        if (result.outcome === "unresolved-references") {
            expect(result.unresolved.map((failure) => failure.blockId)).toEqual(["m1"]);
        }
        // The gate refused before the store, thus the thread holds no version.
        expect((await store.getThreadVersion(threadId))._unsafeUnwrap()).toBeNull();
    });

    it("carries the advisory warnings of the finish on the gap list", async () => {
        const threadId = "thread-gaps-warnings";
        // The draft has no title, thus the finish gives a gap. The prose types a number, thus it warns too.
        const doc: DraftDocument = {
            title: "",
            sections: [{ kind: "section", id: "s1", title: "Intro", blocks: [{ kind: "text", id: "t1", content: { prose: "The cohort holds 48 samples." } }] }],
        };
        const tool = makeTool(gatewayFor(threadId, doc, metricSnapshot));

        const result = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

        expect(result.outcome).toBe("gaps");
        if (result.outcome === "gaps") {
            expect(result.warnings).toEqual([{ blockId: "t1", kind: "free-numeral", detail: "48" }]);
        }
        expect((await store.getThreadVersion(threadId))._unsafeUnwrap()).toBeNull();
    });

    it("names each chart with no look, and records nothing", async () => {
        const threadId = "thread-never-seen";
        const path = derivedPath(threadId, "plotted.csv");
        const tool = makeTool(gatewayFor(threadId, docWithChart(path), snapshotWithDerived([path])));

        const result = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

        expect(result).toEqual({ outcome: "charts-not-seen", blockIds: ["ch1"] });
        expect((await store.getThreadVersion(threadId))._unsafeUnwrap()).toBeNull();
    });

    it("names the unresolvable root when the resolver construction throws", async () => {
        const threadId = "thread-root-unresolvable";
        const doc = metricDoc();
        const gateway = gatewayFor(threadId, doc, metricSnapshot);
        const tool = createRecordVersionTool({
            gateway,
            store,
            threads,
            pool,
            resolveWorkspaceRoot: () => Promise.resolve(suiteRoot),
            readAccess: readAccessOver(suiteRoot),
            makeResolver: () => {
                return Promise.reject(new Error("the workspace root did not resolve"));
            },
        });

        const result = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

        expect(result.outcome).toBe("root-unresolvable");
        if (result.outcome === "root-unresolvable") {
            expect(result.detail).toContain("workspace root");
        }
        expect((await store.getThreadVersion(threadId))._unsafeUnwrap()).toBeNull();
    });

    it("records one version and returns its id", async () => {
        const parentId = "parent-conv";
        const threadId = "thread-record";
        (await threads.createThread({ userId: "u-1", threadId: parentId, analysisId: ANALYSIS_ID }))._unsafeUnwrap();
        (
            await threads.createThread({ userId: "u-1", threadId, analysisId: ANALYSIS_ID, type: "report", parentThreadId: parentId, parentSeq: 7 })
        )._unsafeUnwrap();

        const doc = metricDoc();
        const tool = makeTool(gatewayFor(threadId, doc, metricSnapshot));

        const result = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

        expect(result.outcome).toBe("recorded");
        let versionId: string | undefined;
        if (result.outcome === "recorded") {
            versionId = result.versionId;
            expect(versionId).toBeTruthy();
            // The metric carries no prose, thus the finish warns about nothing.
            expect(result.warnings).toEqual([]);
        }
        if (versionId === undefined) throw new Error("the recorded version id is absent");

        // The store holds one version, and it carries the anchor from the thread row.
        const stored = (await store.getThreadVersion(threadId))._unsafeUnwrap();
        expect(stored).not.toBeNull();
        expect(stored?.versionId).toBe(versionId);
        expect(stored?.parentThreadId).toBe(parentId);
        expect(stored?.parentSeq).toBe(7);
        expect(stored?.document.title).toBe("Report");
    });

    it("gives a rerun of the call in its turn the same version, and the rerun does not read as a replacement", async () => {
        const threadId = "thread-record-rerun";
        await anchorThread(threadId, "parent-record-rerun");
        const doc = metricDoc();
        const tool = createRecordVersionTool({
            gateway: gatewayFor(threadId, doc, metricSnapshot),
            store,
            threads,
            pool,
            resolveWorkspaceRoot: () => Promise.resolve(suiteRoot),
            readAccess: readAccessOver(suiteRoot),
            makeResolver: () => Promise.resolve(createFixtureResolver()),
        });
        const call = { ...ctxForThread(threadId), turn: { turnId: "turn-1", atMs: 0 } };

        const first = (await tool.execute({}, call))._unsafeUnwrap();
        const second = (await tool.execute({}, call))._unsafeUnwrap();

        expect(first).toMatchObject({ outcome: "recorded", replaced: false });
        expect(second).toEqual(first);
        const { rows } = await pool.query<{ n: number }>({
            text: "SELECT COUNT(*)::int AS n FROM cortex_report_versions WHERE thread_id = $1",
            values: [threadId],
        });
        expect(rows).toEqual([{ n: 1 }]);
    });

    describe("the record loop", () => {
        /** The draft of `metricDoc`, under a title that a test tells from the first one. */
        function amendedDoc(title: string, assertValue?: number): DraftDocument {
            const draft = metricDoc(assertValue);
            draft.title = title;
            return draft;
        }

        it("replaces the one version on a record that follows an amend", async () => {
            const threadId = "thread-rerecord";
            await anchorThread(threadId, "parent-rerecord");
            const session = memorySession(threadId, metricDoc(), metricSnapshot);
            const tool = makeTool(session.gateway);

            const first = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();
            expect(first.outcome).toBe("recorded");

            session.amend(amendedDoc("An amended report"));
            const second = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            expect(second.outcome).toBe("recorded");
            if (first.outcome === "recorded" && second.outcome === "recorded") {
                // The later record writes over the one version, thus the id that the first record gave
                // still names the version that stands.
                expect(second.versionId).toBe(first.versionId);
                expect(first.replaced).toBe(false);
                expect(second.replaced).toBe(true);
            }

            const stored = (await store.getThreadVersion(threadId))._unsafeUnwrap();
            expect(stored?.document.title).toBe("An amended report");
        });

        it("keeps the stored version when a later record fails its gate", async () => {
            const threadId = "thread-rerecord-invalid";
            await anchorThread(threadId, "parent-rerecord-invalid");
            const session = memorySession(threadId, metricDoc(), metricSnapshot);
            const tool = makeTool(session.gateway);

            const first = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();
            expect(first.outcome).toBe("recorded");

            // The amend breaks the assert of the metric.
            session.amend(amendedDoc("A broken report", 999));
            const second = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            expect(second.outcome).toBe("unresolved-references");
            // The gate refused before the store, thus the earlier record still stands whole.
            const stored = (await store.getThreadVersion(threadId))._unsafeUnwrap();
            expect(stored?.document.title).toBe("Report");
            if (first.outcome === "recorded") {
                expect(stored?.versionId).toBe(first.versionId);
            }
        });

        it("needs a new look at a chart that changed, needs none for prose, and keeps the stored version on a refusal", async () => {
            const threadId = "thread-rerecord-stale";
            await anchorThread(threadId, "parent-rerecord-stale");
            const path = derivedPath(threadId, "plotted.csv");
            const session = memorySession(threadId, docWithChart(path), snapshotWithDerived([path]));
            const tool = makeTool(session.gateway);
            await look(session.gateway, threadId, suiteRoot);
            expect((await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap().outcome).toBe("recorded");

            session.amend({ ...docWithChart(path), title: "New words" });
            expect((await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap().outcome).toBe("recorded");

            const changed = docWithChart(path);
            const chart = changed.sections[0]?.blocks[1];
            if (chart?.kind !== "chart") throw new Error("the draft holds no chart");
            chart.orientation = "horizontal";
            session.amend({ ...changed, title: "An unseen chart" });
            const refused = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            expect(refused).toEqual({ outcome: "charts-not-seen", blockIds: ["ch1"] });
            expect((await store.getThreadVersion(threadId))._unsafeUnwrap()?.document.title).toBe("New words");
        });
    });

    describe("the derivation prune", () => {
        it("removes the unused output, keeps the used one, and keeps both records", async () => {
            const threadId = "thread-prune";
            await anchorThread(threadId, "parent-prune");
            const root = await makeRoot("record-prune-");

            const used = derivedPath(threadId, "used.csv");
            const unused = derivedPath(threadId, "unused.csv");
            const usedFile = await stageFile(root, used);
            const unusedFile = await stageFile(root, unused);
            const absent = derivedPath(threadId, "absent.csv");
            for (const path of [used, unused, absent]) await registerSessionFile(pool, threadId, path);

            const doc = docWithTable(used);
            const records = [derivation(used), derivation(unused), derivation(absent)];
            const gateway = gatewayFor(threadId, doc, snapshotWithDerived([used, unused, absent]), records);

            const result = (await makeTool(gateway, root).execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            expect(result.outcome).toBe("recorded");
            // A binding names the used path, thus its bytes stay. No binding names the other, thus its file
            // goes and the disk of the session holds the closure of the recorded report.
            expect(existsSync(usedFile)).toBe(true);
            expect(existsSync(unusedFile)).toBe(false);
            // The ledger row goes with the file, also for a file that a prune before already removed.
            expect(await sessionItemPaths(pool, threadId)).toEqual([used]);
            // The records are append-only. The bytes are reproducible from the script and the sources, thus
            // the prune touches no record.
            expect(records.map((record) => record.outputPath)).toEqual([used, unused, absent]);
        });

        it("keeps the output that a chart block binds", async () => {
            const threadId = "thread-prune-chart";
            await anchorThread(threadId, "parent-prune-chart");
            const root = await makeRoot("record-prune-chart-");

            const plotted = derivedPath(threadId, "plotted.csv");
            const plottedFile = await stageFile(root, plotted);

            const doc = docWithChart(plotted);
            const gateway = gatewayFor(threadId, doc, snapshotWithDerived([plotted]), [derivation(plotted)]);
            await look(gateway, threadId, root);

            const result = (await makeTool(gateway, root).execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            expect(result.outcome).toBe("recorded");
            // A chart holds no card of its own rows, and it still names its artifact. Thus the whole-table
            // binding of a chart uses the derivation and the prune removes nothing.
            expect(existsSync(plottedFile)).toBe(true);
        });

        it("keeps the version and logs when a removal fails", async () => {
            const threadId = "thread-prune-fault";
            await anchorThread(threadId, "parent-prune-fault");
            const root = await makeRoot("record-prune-fault-");

            const unused = derivedPath(threadId, "unused.csv");
            // A directory at the output name refuses a plain file removal, thus the removal throws and the
            // prune reports one failure.
            await mkdir(join(root, unused, "inner"), { recursive: true });
            await registerSessionFile(pool, threadId, unused);

            const doc = metricDoc();
            const { logger, warns } = recordingLogger();
            const gateway = gatewayFor(threadId, doc, metricSnapshot, [derivation(unused)]);

            const result = (await makeTool(gateway, root, logger).execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            // The prune runs after the version lands, thus a failed removal costs the cleanup alone.
            expect(result.outcome).toBe("recorded");
            expect((await store.getThreadVersion(threadId))._unsafeUnwrap()).not.toBeNull();
            expect(warns).toContain("an unused derivation did not go");
            // The file stays on disk, thus its ledger row stays too.
            expect(await sessionItemPaths(pool, threadId)).toEqual([unused]);
        });

        it("keeps the version and logs when the delete of the ledger rows fails", async () => {
            const threadId = "thread-prune-ledger-fault";
            await anchorThread(threadId, "parent-prune-ledger-fault");
            const root = await makeRoot("record-prune-ledger-fault-");
            const unused = derivedPath(threadId, "unused.csv");
            const unusedFile = await stageFile(root, unused);
            await registerSessionFile(pool, threadId, unused);
            await pool.query(
                `CREATE FUNCTION refuse_item_delete() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated ledger failure'; END; $$ LANGUAGE plpgsql`,
            );
            await pool.query("CREATE TRIGGER refuse_item_delete_trg BEFORE DELETE ON cortex_outputs FOR EACH ROW EXECUTE FUNCTION refuse_item_delete()");

            try {
                const doc = metricDoc();
                const { logger, warns } = recordingLogger();
                const gateway = gatewayFor(threadId, doc, metricSnapshot, [derivation(unused)]);

                const result = (await makeTool(gateway, root, logger).execute({}, ctxForThread(threadId)))._unsafeUnwrap();

                expect(result.outcome).toBe("recorded");
                expect((await store.getThreadVersion(threadId))._unsafeUnwrap()).not.toBeNull();
                expect(existsSync(unusedFile)).toBe(false);
                expect(warns).toContain("the items of the pruned derivations did not go");
            } finally {
                await pool.query("DROP TRIGGER refuse_item_delete_trg ON cortex_outputs");
                await pool.query("DROP FUNCTION refuse_item_delete()");
            }
        });

        it("removes no file that sits outside the derived directory of the session", async () => {
            const threadId = "thread-prune-escape";
            await anchorThread(threadId, "parent-prune-escape");
            const parent = await makeRoot("record-prune-escape-");
            const root = join(parent, "workspace");
            await mkdir(root, { recursive: true });

            // One record names a run output inside the tree, and one climbs out of the tree. The prune owns
            // the derived directory alone, thus it removes neither.
            const inTree = "runs/r1/output/stray.csv";
            const outOfTree = "../escape.csv";
            const inTreeFile = await stageFile(root, inTree);
            const outOfTreeFile = await stageFile(parent, "escape.csv");

            const doc = metricDoc();
            const { logger, warns } = recordingLogger();
            const gateway = gatewayFor(threadId, doc, metricSnapshot, [derivation(inTree), derivation(outOfTree)]);

            const result = (await makeTool(gateway, root, logger).execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            expect(result.outcome).toBe("recorded");
            expect(existsSync(inTreeFile)).toBe(true);
            expect(existsSync(outOfTreeFile)).toBe(true);
            expect(warns.filter((line) => line === "an unused derivation sits outside the derived directory of the session").length).toBe(2);
        });

        it("prunes nothing for a session that derived nothing", async () => {
            const threadId = "thread-prune-none";
            await anchorThread(threadId, "parent-prune-none");
            const root = await makeRoot("record-prune-none-");

            // A file under the derived directory that no record names stays, because the prune reads the
            // records and never the directory.
            const stray = await stageFile(root, derivedPath(threadId, "stray.csv"));

            const doc = metricDoc();
            const gateway = gatewayFor(threadId, doc, metricSnapshot);

            const result = (await makeTool(gateway, root).execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            expect(result.outcome).toBe("recorded");
            expect(existsSync(stray)).toBe(true);
        });

        it("removes at the later record the output that an amend unbound", async () => {
            const threadId = "thread-prune-rerecord";
            await anchorThread(threadId, "parent-prune-rerecord");
            const root = await makeRoot("record-prune-rerecord-");

            const bound = derivedPath(threadId, "bound.csv");
            const boundFile = await stageFile(root, bound);
            const records = [derivation(bound)];

            const doc = docWithTable(bound);
            const session = memorySession(threadId, doc, snapshotWithDerived([bound]), records);
            const tool = makeTool(session.gateway, root);

            expect((await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap().outcome).toBe("recorded");
            // The first record binds the output, thus the prune keeps its bytes.
            expect(existsSync(boundFile)).toBe(true);

            // The amend drops the one block that binds the derived output.
            session.amend(metricDoc());
            const second = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            expect(second.outcome).toBe("recorded");
            // The prune runs again on the later record, thus the unbound output goes and the record stays.
            expect(existsSync(boundFile)).toBe(false);
            expect(records.map((record) => record.outputPath)).toEqual([bound]);
        });
    });

    it("saves the view that the preview showed", async () => {
        const threadId = "thread-view";
        await anchorThread(threadId, "parent-view");
        const session = memorySession(threadId, metricDoc(), metricSnapshot);
        const previewTool = createPreviewReportTool({
            gateway: session.gateway,
            makeResolver: () => Promise.resolve(createFixtureResolver()),
            readAccess: readAccessOver(suiteRoot),
        });
        expect((await previewTool.execute({}, ctxForThread(threadId)))._unsafeUnwrap().outcome).toBe("rendered");
        expect((await makeTool(session.gateway).execute({}, ctxForThread(threadId)))._unsafeUnwrap().outcome).toBe("recorded");

        const recorded = (await store.getThreadView(threadId, ANALYSIS_ID))._unsafeUnwrap();
        expect(recorded?.view?.values.m1).toEqual({ type: "metric", text: "42" });
        expect(recorded?.view).toEqual(session.rendered()?.view ?? null);
    });

    describe("the result detail", () => {
        /** Run the tool's result hook, asserting that the tool declares one. */
        function detailOf(tool: ReturnType<typeof createRecordVersionTool>, result: RecordVersionResult): string | undefined {
            expect(typeof tool.describeResult).toBe("function");
            const describeResult = tool.describeResult?.bind(tool);
            if (describeResult === undefined) throw new Error("the tool declares no result detail");
            return describeResult({}, result);
        }

        it("names the version that landed", async () => {
            const parentId = "parent-detail";
            const threadId = "thread-detail";
            (await threads.createThread({ userId: "u-1", threadId: parentId, analysisId: ANALYSIS_ID }))._unsafeUnwrap();
            (
                await threads.createThread({ userId: "u-1", threadId, analysisId: ANALYSIS_ID, type: "report", parentThreadId: parentId, parentSeq: 1 })
            )._unsafeUnwrap();
            const doc = metricDoc();
            const tool = makeTool(gatewayFor(threadId, doc, metricSnapshot));

            const result = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            expect(result.outcome).toBe("recorded");
            if (result.outcome === "recorded") {
                expect(detailOf(tool, result)).toBe(`version ${result.versionId}`);
            }
        });

        it("names the update on a record that replaced the version", async () => {
            const threadId = "thread-detail-update";
            await anchorThread(threadId, "parent-detail-update");
            const session = memorySession(threadId, metricDoc(), metricSnapshot);
            const tool = makeTool(session.gateway);

            expect((await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap().outcome).toBe("recorded");

            const amended = metricDoc();
            amended.title = "An amended report";
            session.amend(amended);
            const second = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            // The line reads as an update, thus a watcher does not read the later record as a refusal.
            expect(detailOf(tool, second)).toBe("version updated");
        });

        it("names the outcome kind of a gate that refused", async () => {
            const threadId = "thread-detail-never-seen";
            const path = derivedPath(threadId, "plotted.csv");
            const tool = makeTool(gatewayFor(threadId, docWithChart(path), snapshotWithDerived([path])));

            const result = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            expect(detailOf(tool, result)).toBe("charts-not-seen");
        });
    });

    describe("the report observation", () => {
        it("gives one event for the version that landed, and it marks the record that replaced it", async () => {
            const threadId = "thread-observed";
            await anchorThread(threadId, "parent-observed");
            const events: SessionProvenanceEvent[] = [];
            const session = memorySession(threadId, metricDoc(), metricSnapshot);
            const tool = makeTool(session.gateway, undefined, undefined, (event) => events.push(event));

            const first = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();
            const amended = metricDoc();
            amended.title = "An amended report";
            session.amend(amended);
            const second = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            expect(first.outcome).toBe("recorded");
            expect(second.outcome).toBe("recorded");
            if (first.outcome !== "recorded") throw new Error("expected a recorded version");
            // The thread holds one version, thus the second event names the same id and it marks the
            // replacement.
            expect(events).toEqual([
                { type: "record-version", by: { model: "test-model" }, analysisId: ANALYSIS_ID, threadId, versionId: first.versionId, replaced: false },
                { type: "record-version", by: { model: "test-model" }, analysisId: ANALYSIS_ID, threadId, versionId: first.versionId, replaced: true },
            ]);
        });

        it("emits nothing when the look rule refuses", async () => {
            const threadId = "thread-observed-never-seen";
            const events: SessionProvenanceEvent[] = [];
            const path = derivedPath(threadId, "plotted.csv");
            const tool = makeTool(gatewayFor(threadId, docWithChart(path), snapshotWithDerived([path])), undefined, undefined, (event) => events.push(event));

            expect((await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap().outcome).toBe("charts-not-seen");
            expect(events).toEqual([]);
        });

        it("logs a throw of the seam, and the version still stands", async () => {
            const threadId = "thread-observed-throws";
            await anchorThread(threadId, "parent-observed-throws");
            const logger = createCapturingLogger();
            const doc = metricDoc();
            const tool = makeTool(gatewayFor(threadId, doc, metricSnapshot), undefined, logger, () => {
                throw new Error("the recorder is down");
            });

            const result = (await tool.execute({}, ctxForThread(threadId)))._unsafeUnwrap();

            // The version stands before the emit, thus a defect of the host costs the event alone.
            expect(result.outcome).toBe("recorded");
            expect((await store.getThreadVersion(threadId))._unsafeUnwrap()).not.toBeNull();
            const record = logger.records.find((held) => held.msg.includes("the session emit of the provenance seam threw"));
            expect(record?.level).toBe("error");
            expect(record?.fields).toMatchObject({ analysisId: ANALYSIS_ID, threadId, event: "record-version", err: "the recorder is down" });
        });
    });
});
