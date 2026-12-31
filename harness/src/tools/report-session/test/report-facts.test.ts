/** The acts of a report session as facts of the provenance log, over the real session state, version store, and tables. */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Pool } from "pg";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import { asKept, keepingRecorder, keptFacts } from "../../../__tests__/setup/prov-facts.js";
import { reportSessionSeeds } from "../../../app/__fixtures__/report-session-seeds.js";
import { createReportSessionRuntime } from "../../../app/report-session-runtime.js";
import type { Scope } from "../../../auth/types.js";
import { computeSha256 } from "../../../lib/fs-helpers.js";
import { createThreadStore } from "../../../memory/thread-store.js";
import type { ProvFact } from "../../../provenance/event-map.js";
import { computeDraftHash } from "../../../report-model/draft-hash.js";
import type { DraftDocument } from "../../../report-model/draft.js";
import { createFixtureResolver } from "../../../report-model/fixture-resolver.js";
import { createReportSessionStateStore, type ReportSessionState } from "../../../state/report-session-state.js";
import { createReportVersionStore } from "../../../state/report-versions.js";
import { diskReads, readAccessOver, refusingReadAccess } from "../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import type { Tool, ToolContext } from "../../define-tool.js";
import { createReportAuthoringTools, refuseSecondRunOf, type ReportSessionStateGateway } from "../../report-authoring/authoring-tools.js";
import { createPreviewReportTool, createRecordVersionTool } from "../index.js";
import { createReportScriptTools } from "../script-tools.js";

const TEXT = { kind: "text" as const, id: "t1", content: { prose: "One." } };
const CITATION = { kind: "citation" as const, id: "t1", binding: { kind: "citation" as const, idKind: "pmid" as const, id: "12345", raw: "Doe 2020" } };
const SECTION = { kind: "section" as const, id: "s1", title: "Plan", blocks: [TEXT, { ...TEXT, id: "t2" }] };
const DRAFT: DraftDocument = { title: "The report", sections: [SECTION] };
const PINS = { "runs/r1/s1/output/de.csv": `sha256:${"0a".repeat(32)}`, "runs/r1/s1/output/meta.csv": `sha256:${"0b".repeat(32)}` };
const SOURCES = Object.entries(PINS).map(([path, hash]) => ({ path, hash }));
const CODE = "return 1;";

let root: string;
let pool: Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("report_facts"));
    root = await mkdtemp(join(tmpdir(), "report-facts-"));
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    await drop();
});

type ReportToolId = "add_block" | "change_block" | "remove_block" | "move_block" | "set_title" | "write_derived" | "preview_report" | "record_report_version";

type Report = {
    readonly threadId: string;
    /** Runs one call of a turn, and gives its ok value or its failure. */
    readonly call: (id: ReportToolId, input: unknown, callId: string) => Promise<unknown>;
    readonly facts: () => ReturnType<typeof keptFacts>;
    /** What each fact of a call has. */
    readonly ofCall: (
        callId: string,
    ) => { analysisId: string; threadId: string } & Pick<
        Extract<ProvFact, { type: "report_previewed" }>,
        "runId" | "turnId" | "callId" | "atMs" | "userId" | "model"
    >;
    readonly state: () => Promise<ReportSessionState>;
    /** Another writer changes the draft of the row to `document`. */
    readonly changeDraft: (document: DraftDocument) => Promise<unknown>;
    /** `act` runs, after the next call loaded the state and before that call writes. */
    readonly duringNextCall: (act: () => Promise<unknown>) => void;
};

/** A report session of an analysis of its own, on a host with a log. */
async function reportWith(draft?: DraftDocument, lockMs?: number): Promise<Report> {
    const analysisId = randomUUID();
    const parentThreadId = randomUUID();
    const threadId = randomUUID();
    const turn = { turnId: randomUUID(), atMs: 1_700_000_000_000 };
    const threads = createThreadStore(pool);
    await reportSessionSeeds(pool, threads).seedConversation(parentThreadId, analysisId, "Chat");
    (await threads.createThread({ userId: "u-1", threadId, analysisId, type: "report", parentThreadId, parentSeq: 1 }))._unsafeUnwrap();
    const store = createReportSessionStateStore({ pool });
    const artifacts = Object.fromEntries(SOURCES.map(({ path, hash }) => [path, { hash }]));
    (await store.writeSnapshot({ threadId, analysisId, snapshot: { artifacts, citations: ["pmid:12345"] } }))._unsafeUnwrap();
    if (draft !== undefined) (await store.persistDocument({ threadId, document: draft, expected: null }))._unsafeUnwrap();
    const state = async (): Promise<ReportSessionState> => {
        const read = (await store.readState(threadId))._unsafeUnwrap();
        if (read === null) throw new Error("no state row");
        return read;
    };

    let during: (() => Promise<unknown>) | undefined;
    const runtime = createReportSessionRuntime({ pool, readAccess: refusingReadAccess });
    const gateway: ReportSessionStateGateway = {
        ...runtime.gateway,
        load: async (...args) => {
            const loaded = await runtime.gateway.load(...args);
            const act = during;
            during = undefined;
            await act?.();
            return loaded;
        },
    };
    const provRecorder = keepingRecorder(pool, undefined, lockMs);
    const readAccess = readAccessOver(root);
    const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(root);
    const workspaceFs = createWorkspaceFilesystem(diskReads({ resolveWorkspaceRoot, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }));
    const makeResolver = () => Promise.resolve(createFixtureResolver());
    const { finish_draft: _finish, read_outline: _outline, read_block: _block, ...edits } = createReportAuthoringTools(gateway, { provRecorder });
    const tools: Tool[] = [
        ...Object.values(edits),
        ...createReportScriptTools({ gateway, workspaceFs, resolveWorkspaceRoot, derivations: runtime.derivations, provRecorder }),
        createPreviewReportTool({ gateway, readAccess, makeResolver, provRecorder }),
        createRecordVersionTool({
            gateway,
            store: createReportVersionStore({ pool }),
            threads,
            pool,
            resolveWorkspaceRoot,
            readAccess,
            makeResolver,
            provRecorder,
        }),
    ];

    const started = new Set<string>();
    const scope: Scope = { kind: "analysis", analysisId, projectId: "p1", threadId };
    const { ctx } = makeToolContext();
    // An id with a position is the one of a call that a script makes. Only a script derives a table. Each script runs one time.
    const contextOf = (id: ReportToolId, invocationId: string): ToolContext => {
        const [callId = "", position] = invocationId.split(":");
        const call = { ...ctx, invocationId, session: { ...ctx.session, identity: { ...ctx.session.identity, user: "u-42" }, scope }, turn };
        return position === undefined && id !== "write_derived" ? call : { ...call, script: { code: CODE, description: "A script.", callId, run: callId } };
    };
    return {
        threadId,
        call: async (id, input, callId) => {
            const tool = tools.find((one) => one.id === id);
            if (tool === undefined) throw new Error(`no tool ${id}`);
            const call = contextOf(id, callId);
            if (call.script !== undefined && !started.has(call.script.callId)) {
                started.add(call.script.callId);
                expect(await refuseSecondRunOf(runtime.gateway)({ ...call, invocationId: call.script.callId }, call.script.run)).toBeUndefined();
            }
            const result = await tool.execute(input, call);
            return result.isOk() ? result.value : result.error;
        },
        facts: () => keptFacts(pool, analysisId),
        ofCall: (callId) => ({ analysisId, threadId, runId: null, ...turn, callId, userId: "u-42", model: "test-model" }),
        state,
        changeDraft: async (document) => (await store.persistDocument({ threadId, document, expected: (await state()).document }))._unsafeUnwrap(),
        duringNextCall: (act) => {
            during = act;
        },
    };
}

const derived = (name: string) => ({ name, rows: [{ n: 1 }], inputs: Object.keys(PINS) });

describe("each act of a report is a fact with its call", () => {
    test("the edits of the draft, in the order of the document, and the title", async () => {
        const report = await reportWith();
        const { call, ofCall } = report;

        expect(await call("add_block", { block: SECTION }, "c1:1")).toMatchObject({ applied: true });
        expect(await call("change_block", { targetId: "t1", block: CITATION }, "c1:2")).toMatchObject({ applied: true });
        expect(await call("change_block", { targetId: "s1", title: "Results" }, "c1:3")).toMatchObject({ applied: true });
        expect(await call("move_block", { targetId: "t1", after: "t2" }, "c1:4")).toMatchObject({ applied: true });
        expect(await call("remove_block", { targetId: "t1" }, "c1:5")).toMatchObject({ applied: true });
        expect(await call("set_title", { title: "The genes" }, "c1:6")).toMatchObject({ applied: true });

        const block = (callId: string, act: "add" | "change" | "move" | "remove", blockId: string, blockKind: string): ProvFact => ({
            type: "report_block",
            act,
            blockId,
            blockKind,
            ...ofCall(callId),
        });
        expect(await report.facts()).toEqual(
            asKept([
                block("c1:1", "add", "s1", "section"),
                block("c1:1", "add", "t1", "text"),
                block("c1:1", "add", "t2", "text"),
                // The kind of a change is the new one, and the kind of a removal is the one that the block had.
                block("c1:2", "change", "t1", "citation"),
                block("c1:3", "change", "s1", "section"),
                block("c1:4", "move", "t1", "citation"),
                block("c1:5", "remove", "t1", "citation"),
                { type: "report_title_set", title: "The genes", ...ofCall("c1:6") },
            ]),
        );
    });

    test("a derived table, with its script and the pinned digest of each source", async () => {
        const report = await reportWith();

        expect(await report.call("write_derived", derived("by_group.csv"), "c1:1")).toMatchObject({ columns: ["n"] });

        const outputPath = `report-sessions/${report.threadId}/derived/by_group.csv`;
        const hashes = { outputHash: computeSha256(Buffer.from("n\n1\n")), scriptHash: computeSha256(Buffer.from(CODE)) };
        expect(await report.facts()).toEqual(asKept([{ type: "report_derivation_run", outputPath, ...hashes, sources: SOURCES, ...report.ofCall("c1:1") }]));
    });

    test("a preview, two records with an edit of prose between them, and no preview for the view that a record saves", async () => {
        const report = await reportWith(DRAFT);
        const { call, ofCall } = report;

        expect(await call("preview_report", {}, "c1")).toMatchObject({ outcome: "rendered" });
        const first = await call("record_report_version", {}, "c2");
        expect(first).toMatchObject({ outcome: "recorded", replaced: false });
        expect(await call("change_block", { targetId: "t1", block: { ...TEXT, content: { prose: "Two." } } }, "c3:1")).toMatchObject({ applied: true });
        expect(await call("record_report_version", {}, "c4")).toMatchObject({ outcome: "recorded", replaced: true });

        const versionId = (await createReportVersionStore({ pool }).getThreadVersion(report.threadId))._unsafeUnwrap()?.versionId ?? "";
        expect(await report.facts()).toEqual(
            asKept([
                { type: "report_previewed", documentHash: computeDraftHash(DRAFT), ...ofCall("c1") },
                { type: "report_version_recorded", versionId, replaced: false, ...ofCall("c2") },
                { type: "report_block", act: "change", blockId: "t1", blockKind: "text", ...ofCall("c3:1") },
                { type: "report_version_recorded", versionId, replaced: true, ...ofCall("c4") },
            ]),
        );
    });
});

/** One call of each write that can run again, with what it gives when it did its act. A script that derived a table does not. */
const ACTS = [
    ["add_block", { block: { ...TEXT, id: "t3" }, parentId: "s1" }, { applied: true }],
    ["set_title", { title: "The genes" }, { applied: true }],
    ["preview_report", {}, { outcome: "rendered" }],
    ["record_report_version", {}, { outcome: "recorded", replaced: false }],
] as const;

test("a removed section has a fact for each block that went away with it", async () => {
    const report = await reportWith(DRAFT);

    expect(await report.call("remove_block", { targetId: "s1" }, "c1:1")).toMatchObject({ applied: true });

    const removed = (blockId: string, blockKind: string): ProvFact => ({
        type: "report_block",
        act: "remove",
        blockId,
        blockKind,
        ...report.ofCall("c1:1"),
    });
    expect(await report.facts()).toEqual(asKept([removed("s1", "section"), removed("t1", "text"), removed("t2", "text")]));
});

test.each(ACTS)("a second run of %s gives the result of the first one, and adds no fact", async (id, input, done) => {
    const report = await reportWith(DRAFT);

    const first = await report.call(id, input, "c1");
    const kept = await report.facts();
    const second = await report.call(id, input, "c1");

    expect(first).toMatchObject(done);
    expect(second).toEqual(first);
    expect(kept).toHaveLength(1);
    expect(await report.facts()).toEqual(kept);
});

test.each(ACTS)("a run of %s that overlaps the first run gives the result of the first one, and adds no fact", async (id, input, done) => {
    const report = await reportWith(DRAFT);
    let first: unknown;
    report.duringNextCall(async () => (first = await report.call(id, input, "c1")));

    const second = await report.call(id, input, "c1");

    expect(first).toMatchObject(done);
    expect(second).toEqual(first);
    expect(await report.facts()).toHaveLength(1);
});

describe("a call with no act has no fact", () => {
    test("a block that the draft does not hold, and a block id that it holds", async () => {
        const report = await reportWith(DRAFT);

        expect(await report.call("remove_block", { targetId: "t9" }, "c1:1")).toMatchObject({ applied: false, refusal: { reason: "unknown-target" } });
        expect(await report.call("add_block", { block: TEXT, parentId: "s1" }, "c1:2")).toMatchObject({ applied: false, refusal: { reason: "duplicate-id" } });

        expect(await report.facts()).toEqual([]);
    });

    test("a table with a name that the session has", async () => {
        const report = await reportWith();
        await report.call("write_derived", derived("by_group.csv"), "c1:1");
        const kept = await report.facts();

        expect(await report.call("write_derived", derived("by_group.csv"), "c1:2")).toMatchObject({
            error: `the evidence of this session already holds report-sessions/${report.threadId}/derived/by_group.csv, thus this table takes a new name`,
        });

        expect(await report.facts()).toEqual(kept);
    });

    test("a table whose name another run records during the call", async () => {
        const report = await reportWith();
        report.duringNextCall(async () => void (await report.call("write_derived", derived("by_group.csv"), "c1:1")));

        expect(await report.call("write_derived", derived("by_group.csv"), "c1:1")).toMatchObject({
            error: `another turn recorded report-sessions/${report.threadId}/derived/by_group.csv first, thus this table takes a new name`,
        });

        expect(await report.facts()).toHaveLength(1);
    });

    test.each([
        ["set_title", { title: "Mine" }, { applied: false, refusal: { reason: "stale-state" } }],
        ["preview_report", {}, { outcome: "save-failed" }],
    ] as const)("%s, when another turn changes the draft during the call", async (id, input, refused) => {
        const report = await reportWith(DRAFT);
        report.duringNextCall(() => report.changeDraft({ ...DRAFT, title: "Theirs" }));

        expect(await report.call(id, input, "c1")).toMatchObject(refused);

        expect(await report.facts()).toEqual([]);
        expect(await report.state()).toMatchObject({ document: { title: "Theirs" }, renderedDocumentHash: null });
    });
});

test.each([
    ["add_block", { block: { ...TEXT, id: "t3" }, parentId: "s1" }, { applied: false, refusal: { reason: "state-unavailable" } }],
    ["write_derived", derived("by_group.csv"), { error: "the derivation record did not land, thus the table is not evidence of this session" }],
    ["preview_report", {}, { outcome: "save-failed" }],
    ["record_report_version", {}, { outcome: "record-failed" }],
] as const)("%s does nothing when the table of the facts does not answer, and the agent reads that", async (id, input, refused) => {
    const report = await reportWith(DRAFT, 50);
    const before = await report.state();
    const holder = await pool.connect();
    try {
        await holder.query("BEGIN; LOCK TABLE cortex_prov_events IN SHARE MODE");
        expect(await report.call(id, input, "c1")).toMatchObject(refused);
    } finally {
        await holder.query("ROLLBACK");
        holder.release();
    }

    expect(await report.state()).toEqual(before);
    expect((await createReportVersionStore({ pool }).getThreadVersion(report.threadId))._unsafeUnwrap()).toBeNull();
    expect(await report.facts()).toEqual([]);
});
