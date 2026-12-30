/** The reports of a host, against the Postgres test schema and a workspace on disk. */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { archiveThreadRow } from "../../memory/__fixtures__/archive-thread.js";
import type { DraftDocument } from "../../report-model/draft.js";
import { createFixtureResolver } from "../../report-model/fixture-resolver.js";
import type { ReportSnapshot } from "../../report-model/reference-resolver.js";
import { optionOf } from "../../report-render/test/options.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { createReportSessionStateStore } from "../../state/report-session-state.js";
import { createReportVersionStore } from "../../state/report-versions.js";
import { createReportAuthoringTools } from "../../tools/report-authoring/authoring-tools.js";
import { sessionContext, SESSION_ANALYSIS_ID } from "../../tools/report-session/__fixtures__/session.js";
import { resolveReportAssetFromInstallation } from "../../report-render/asset-lookup.js";
import { createLookAtBlockTool } from "../../tools/report-session/look-at-block.js";
import { createPreviewReportTool } from "../../tools/report-session/preview-report.js";
import { createRecordVersionTool } from "../../tools/report-session/record-version.js";
import { createStartReportSessionTool } from "../../tools/start-report-session.js";
import { readAccessOver } from "../../workspace/__fixtures__/read-access.js";
import { reportSessionSeeds } from "../__fixtures__/report-session-seeds.js";
import { createReportReads, type ReportReads } from "../report-reads.js";
import { createReportSessionRuntime, type ReportSessionRuntime } from "../report-session-runtime.js";
import { refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";

const SNAPSHOT: ReportSnapshot = { artifacts: { "data/x.csv": { hash: "sha256:aa", rows: [{ n: 42, gene: "TP53" }] } } };

/** A finished draft of one metric. The table holds the row 0 only. */
function draftWith(title: string, row = 0): DraftDocument {
    return {
        title,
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
                        value: { kind: "artifact-value", path: "data/x.csv", hash: "sha256:aa", locator: { column: "n", row } },
                    },
                ],
            },
        ],
    };
}

let pool: Pool;
let drop: () => Promise<void>;
let root: string;
let runtime: ReportSessionRuntime;
let reads: ReportReads;
const logger = createCapturingLogger();
/** The resolver of each read. A case swaps it for one that finds no evidence. */
let resolverOf = createFixtureResolver;

const makeResolver = () => Promise.resolve(resolverOf());
const sessionOf = (threadId: string, analysisId?: string) => sessionContext(threadId, analysisId).ctx.session;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("report_reads"));
    root = await mkdtemp(join(tmpdir(), "report-reads-"));
    (await upsertAnalysis(pool, SESSION_ANALYSIS_ID))._unsafeUnwrap();
    runtime = createReportSessionRuntime({ pool, readAccess: refusingReadAccess });
    reads = createReportReads({
        state: runtime.state,
        versions: createReportVersionStore({ pool }),
        makeResolver,
        readAccess: readAccessOver(root),
        resolveAsset: resolveReportAssetFromInstallation,
        logger,
    });
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    await drop();
});

/** A report thread whose session holds the given draft. */
async function seed(threadId: string, draft: DraftDocument, snapshot = SNAPSHOT): Promise<void> {
    (await createThreadStore(pool).createThread({ userId: "u-1", threadId, analysisId: SESSION_ANALYSIS_ID, type: "report" }))._unsafeUnwrap();
    const store = createReportSessionStateStore({ pool });
    (await store.writeSnapshot({ threadId, analysisId: SESSION_ANALYSIS_ID, snapshot }))._unsafeUnwrap();
    expect((await store.persistDocument({ threadId, document: draft, expected: null }))._unsafeUnwrap()).toBe("persisted");
}

async function edit(threadId: string, from: DraftDocument, to: DraftDocument): Promise<void> {
    expect(await runtime.gateway.persist(threadId, to, from)).toEqual({ outcome: "persisted" });
}

async function preview(threadId: string, analysisId?: string): Promise<void> {
    const tool = createPreviewReportTool({ gateway: runtime.gateway, makeResolver, readAccess: readAccessOver(root) });
    expect((await tool.execute({}, sessionContext(threadId, analysisId).ctx))._unsafeUnwrap().outcome).toBe("rendered");
}

/** Record the draft, and give the parts that the call emitted. */
async function record(threadId: string, analysisId?: string): Promise<unknown[]> {
    const tool = createRecordVersionTool({
        gateway: runtime.gateway,
        store: createReportVersionStore({ pool }),
        threads: createThreadStore(pool),
        pool,
        resolveWorkspaceRoot: () => Promise.resolve(root),
        makeResolver,
        readAccess: readAccessOver(root),
    });
    const { ctx, emitted } = sessionContext(threadId, analysisId);
    expect((await tool.execute({}, ctx))._unsafeUnwrap().outcome).toBe("recorded");
    return emitted;
}

describe("the report of an analysis that has only a chat", () => {
    it("starts, takes an edit, saves, opens again, and records a version", async () => {
        const analysisId = "analysis-chat-only";
        await reportSessionSeeds(pool, createThreadStore(pool)).seedConversation("chat-only", analysisId, "Chat");
        const start = createStartReportSessionTool({ pool, anchorSession: (threadId, session) => runtime.ensureSessionState(threadId, session) });
        const brief = { title: "The report", objective: "Tell the plan", audience: [], findings: [], exclusions: [], openQuestions: [] };
        const started = (await start.execute(brief, sessionContext("chat-only", analysisId).ctx))._unsafeUnwrap();
        if (started.outcome !== "started") throw new Error(started.outcome);
        const { threadId } = started;
        expect((await runtime.state.readState(threadId))._unsafeUnwrap()).toMatchObject({ analysisId, document: null });

        const { ctx } = sessionContext(threadId, analysisId);
        const { set_title, add_block } = createReportAuthoringTools(runtime.gateway);
        expect((await set_title.execute({ title: "The report" }, ctx))._unsafeUnwrap()).toMatchObject({ applied: true });
        const section = { kind: "section" as const, id: "s1", title: "Plan", blocks: [{ kind: "text" as const, id: "t1", content: { prose: "One." } }] };
        expect((await add_block.execute({ block: section }, ctx))._unsafeUnwrap()).toMatchObject({ applied: true });
        await preview(threadId, analysisId);

        const reopened = await createReportSessionRuntime({ pool, readAccess: refusingReadAccess }).gateway.load(threadId, sessionOf(threadId, analysisId));
        expect(reopened).toMatchObject({ outcome: "found", state: { document: { title: "The report", sections: [section] } } });
        expect((await reads.draftView(sessionOf(threadId, analysisId)))._unsafeUnwrap()).toMatchObject({
            current: true,
            view: { document: { title: "The report" } },
        });

        await record(threadId, analysisId);
        expect((await reads.versionView(sessionOf(threadId, analysisId)))._unsafeUnwrap()).toMatchObject({ view: { document: { title: "The report" } } });
    });
});

describe("the draft of a report", () => {
    it("keeps the last finished view while the agent edits, and says that it is not current", async () => {
        const first = draftWith("First");
        await seed("t-edit", first);
        await preview("t-edit");
        expect((await reads.draftView(sessionOf("t-edit")))._unsafeUnwrap()).toMatchObject({ current: true, view: { document: { title: "First" } } });

        await edit("t-edit", first, { ...first, sections: [] });
        expect((await reads.draftView(sessionOf("t-edit")))._unsafeUnwrap()).toMatchObject({ current: false, view: { document: { title: "First" } } });
    });

    it("builds the view of a finished draft that no preview saved, and gives null for a draft with a gap", async () => {
        await seed("t-new", draftWith("New"));
        expect((await reads.draftView(sessionOf("t-new")))._unsafeUnwrap()).toMatchObject({ current: true, view: { values: { m1: { text: "42" } } } });
        await seed("t-gap", { title: "Gap", sections: [] });
        expect((await reads.draftView(sessionOf("t-gap")))._unsafeUnwrap()).toBeNull();
    });
});

describe("a finished draft whose view does not build", () => {
    const unavailable = { type: "report_unavailable" as const, detail: "the draft of the report is finished, but it cannot show now" };
    const warnings = (threadId: string) => logger.records.filter(({ level, fields }) => level === "warn" && fields.threadId === threadId);

    it("refuses with a sentence, and the log names the block of a reference that does not resolve", async () => {
        await seed("t-lost", draftWith("Lost", 9));
        expect((await reads.draftView(sessionOf("t-lost")))._unsafeUnwrapErr()).toEqual(unavailable);
        expect(warnings("t-lost")).toMatchObject([
            { msg: "[report-reads] a finished draft gives no view", fields: { outcome: "unresolved-references", blocks: [{ blockId: "m1" }] } },
        ]);
    });

    it("names the block that does not draw", async () => {
        const draft = draftWith("Empty chart");
        const [section] = draft.sections;
        if (section?.kind !== "section") throw new Error("the draft opens with a section");
        section.blocks.push({
            kind: "chart",
            id: "c1",
            chartType: "bar",
            encoding: { x: "n", y: "gene" },
            binding: { kind: "artifact-table", path: "data/x.csv", hash: "sha256:aa" },
        });
        await seed("t-chart", draft);
        expect((await reads.draftView(sessionOf("t-chart")))._unsafeUnwrapErr()).toEqual(unavailable);
        expect(warnings("t-chart")).toMatchObject([{ fields: { outcome: "render-problems", blocks: [{ blockId: "c1", cause: "invalid-chart-input" }] } }]);
    });
});

describe("a draft that changes", () => {
    it("gives the recorded draft after a record with no new preview", async () => {
        const first = draftWith("Before");
        await seed("t-record", first);
        await preview("t-record");
        await edit("t-record", first, draftWith("After"));
        expect(await record("t-record")).toMatchObject([{ type: "data-report-rendered", data: { title: "After" } }]);
        expect((await reads.draftView(sessionOf("t-record")))._unsafeUnwrap()).toMatchObject({ current: true, view: { document: { title: "After" } } });
        // The person has the recorded draft now, thus a second record announces nothing.
        expect(await record("t-record")).toEqual([]);
    });

    it("keeps the newer view when an edit and its preview land during a slow preview", async () => {
        const first = draftWith("Slow");
        const second = draftWith("Fast");
        await seed("t-slow", first);
        let moved = false;
        resolverOf = () => {
            const resolver = createFixtureResolver();
            return {
                resolve: async (...args) => {
                    if (!moved) {
                        moved = true;
                        await edit("t-slow", first, second);
                        await preview("t-slow");
                    }
                    return resolver.resolve(...args);
                },
            };
        };
        try {
            const tool = createPreviewReportTool({ gateway: runtime.gateway, makeResolver, readAccess: readAccessOver(root) });
            expect((await tool.execute({}, sessionContext("t-slow").ctx))._unsafeUnwrap()).toEqual({
                outcome: "save-failed",
                detail: "the draft changed while the call ran, thus preview it again",
            });
        } finally {
            resolverOf = createFixtureResolver;
        }
        expect((await reads.draftView(sessionOf("t-slow")))._unsafeUnwrap()).toMatchObject({ current: true, view: { document: { title: "Fast" } } });
    });
});

describe("a read of a host", () => {
    it("starts no session for a thread with none", async () => {
        (await createThreadStore(pool).createThread({ userId: "u-1", threadId: "t-none", analysisId: SESSION_ANALYSIS_ID, type: "report" }))._unsafeUnwrap();
        expect((await reads.draftView(sessionOf("t-none")))._unsafeUnwrap()).toBeNull();
        expect((await runtime.state.readState("t-none"))._unsafeUnwrap()).toBeNull();
    });

    it("gives nothing for an archived thread", async () => {
        await seed("t-archived", draftWith("Hidden"));
        await preview("t-archived");
        await record("t-archived");
        await archiveThreadRow(pool, "t-archived");
        expect((await reads.draftView(sessionOf("t-archived")))._unsafeUnwrap()).toBeNull();
        expect((await reads.versionView(sessionOf("t-archived")))._unsafeUnwrap()).toBeNull();
    });
});

describe("the recorded version of a report", () => {
    it("gives the saved view after a source changed", async () => {
        await seed("t-version", draftWith("Recorded"));
        expect((await reads.versionView(sessionOf("t-version")))._unsafeUnwrap()).toBeNull();
        await record("t-version");
        resolverOf = () => ({ resolve: () => Promise.reject(new Error("a saved view resolves nothing")) });
        try {
            const read = (await reads.versionView(sessionOf("t-version")))._unsafeUnwrap();
            expect(read?.view.values.m1).toEqual({ type: "metric", text: "42" });
        } finally {
            resolverOf = createFixtureResolver;
        }
    });

    it("draws its bars as they stood at the record, from the saved view and from its pins", async () => {
        const rows = [
            { gene: "IL6", fold: 2 },
            { gene: "TP53", fold: 5 },
            { gene: "MYC", fold: 3 },
        ];
        const chart = (id: string, rowBound?: { column: string; count: number }) => ({
            kind: "chart" as const,
            id,
            chartType: "bar" as const,
            encoding: { x: "gene", y: "fold" },
            binding: { kind: "artifact-table" as const, path: "data/genes.csv", hash: "sha256:bb", rowBound },
        });
        const draft: DraftDocument = {
            title: "Bars",
            sections: [{ kind: "section", id: "s1", title: "Genes", blocks: [chart("all"), chart("top", { column: "fold", count: 2 })] }],
        };
        await seed("t-bars", draft, { artifacts: { "data/genes.csv": { hash: "sha256:bb", rows } } });
        const look = createLookAtBlockTool({
            gateway: runtime.gateway,
            makeResolver,
            readAccess: readAccessOver(root),
            resolveAsset: resolveReportAssetFromInstallation,
        });
        expect((await look.execute({ blockIds: ["all", "top"] }, sessionContext("t-bars").ctx))._unsafeUnwrap()).toMatchObject({
            outcome: "looked",
            blocks: [{ shown: true }, { shown: true }],
        });
        await record("t-bars");
        const bars = async (): Promise<unknown[]> => {
            const read = (await reads.versionView(sessionOf("t-bars")))._unsafeUnwrap();
            return ["all", "top"].map((id) => {
                const value = read?.view.values[id];
                return value?.type === "chart" ? optionOf(value.option.xAxis).data : value;
            });
        };
        const recorded = [
            ["IL6", "TP53", "MYC"],
            ["TP53", "MYC"],
        ];
        expect(await bars()).toEqual(recorded);
        await pool.query("UPDATE cortex_report_versions SET view = NULL WHERE thread_id = 't-bars'");
        expect(await bars()).toEqual(recorded);
    });

    it("builds the view of a version with no saved view from its pins, and refuses with a sentence when a source changed", async () => {
        await seed("t-old", draftWith("Old"));
        await record("t-old");
        await pool.query("UPDATE cortex_report_versions SET view = NULL WHERE thread_id = 't-old'");
        expect((await reads.versionView(sessionOf("t-old")))._unsafeUnwrap()?.view.values.m1).toEqual({ type: "metric", text: "42" });

        await pool.query(`UPDATE cortex_report_versions SET snapshot = '{"artifacts":{}}' WHERE thread_id = 't-old'`);
        expect((await reads.versionView(sessionOf("t-old")))._unsafeUnwrapErr()).toEqual({
            type: "report_unavailable",
            detail: "a source of the recorded report changed or is absent, thus the report cannot show",
        });
    });
});

it("reads a thread of another analysis as absent", async () => {
    await seed("t-other", draftWith("Other"));
    await record("t-other");
    expect((await reads.draftView(sessionOf("t-other", "analysis-002")))._unsafeUnwrap()).toBeNull();
    expect((await reads.versionView(sessionOf("t-other", "analysis-002")))._unsafeUnwrap()).toBeNull();
});
