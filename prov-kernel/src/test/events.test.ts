import { describe, expect, test } from "bun:test";
import { createProvDocumentModel, defaultProvDigest, PROV_UNIFY_OPTIONS, type ProvDocumentModel } from "../document.js";
import { applyProvEvent, applyProvEventDelta, type ProvEvent } from "../events.js";
import { keepAllTexts } from "../phi_filter.js";
import type { ProvActor, ProvDownloadSource } from "../types.js";
import { parseProvJson, relationRecords } from "./prov-json.js";

/**
 * Event-driven coverage of the core switch: each test drives {@link applyProvEvent} against
 * `createProvDocumentModel()` and asserts on the serialized statements. Fixed ids and fixed
 * epoch-ms timestamps only — never `Date.now()`.
 */

const actor: ProvActor = { kind: "system", label: "test-host", version: "0.0.0", commit: "abc123" };

type ParsedDoc = Record<string, Record<string, unknown> | undefined>;

function makeModel(): ProvDocumentModel {
    let actionN = 0;
    return createProvDocumentModel({
        now: () => new Date(1_699_999_999_500),
        mintActionId: () => `evt-${++actionN}`,
    });
}

function serialize(model: ProvDocumentModel, events: ProvEvent[], analysisId = "a1"): ParsedDoc {
    const doc = model.freshDocument({ analysisId, name: "Test Analysis" });
    for (const event of events) applyProvEvent(model, doc, event);
    return parseProvJson(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"));
}

function runEvents(analysisId: string): ProvEvent[] {
    const step = { runId: "r1", stepId: "s1" };
    return [
        { type: "run_started", analysisId, actor, run: { runId: "r1", planSummary: "test plan", startedAtMs: 1_700_000_000_000 } },
        {
            type: "command_executed",
            analysisId,
            actor,
            step,
            model: "anthropic/test-model",
            command: {
                kind: "command",
                command: "python run.py",
                exitCode: 0,
                durationMs: 1200,
                outputs: [{ path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb" }],
                inputs: [{ path: "data/inputs/counts.csv", hash: "sha256:aaa", source: "input" }],
            },
        },
        {
            type: "file_written",
            analysisId,
            actor,
            model: "anthropic/test-model",
            generation: "command",
            file: { path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb", size: 10, producer: "command" },
        },
        { type: "input_used", analysisId, actor, step, input: { path: "data/inputs/counts.csv", hash: "sha256:aaa", source: "input" } },
        {
            type: "step_completed",
            analysisId,
            actor,
            model: "anthropic/test-model",
            outcome: { runId: "r1", stepId: "s1", status: "completed", completedAtMs: 1_700_000_100_000, durationMs: 100_000 },
        },
        {
            type: "run_completed",
            analysisId,
            actor,
            outcome: { runId: "r1", status: "completed", completedAtMs: 1_700_000_200_000, durationMs: 200_000 },
        },
    ];
}

const outputDigest = defaultProvDigest("runs/r1/s1/output/result.csv|sha256:bbb");
const inputDigest = defaultProvDigest("data/inputs/counts.csv|sha256:aaa");
const groupDigest = defaultProvDigest(outputDigest);
const systemAgentDigest = defaultProvDigest("inflexa:agent-system");

describe("applyProvEvent", () => {
    test("one run's events produce the run, step, command, file, and agent statements", () => {
        const model = makeModel();
        const doc = serialize(model, runEvents("a1"));

        expect(Object.keys(doc.activity ?? {})).toContain("inflexa:run-r1");
        expect(Object.keys(doc.activity ?? {})).toContain("inflexa:step-r1-s1");
        expect(Object.keys(doc.activity ?? {})).toContain(`inflexa:cmd-r1-s1-${groupDigest}`);
        expect(Object.keys(doc.agent ?? {})).toContain("inflexa:agent-system");
        expect(Object.keys(doc.agent ?? {})).toContain(model.modelAgentQName("anthropic/test-model"));
        expect(Object.keys(doc.entity ?? {})).toContain(model.fileQName({ path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb" }));
    });

    test("re-emission of the same events dedupes under unified() with no blank-node relations", () => {
        const model = makeModel();
        const doc = serialize(model, [...runEvents("a1"), ...runEvents("a1")]);

        const fileQn = model.fileQName({ path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb" });
        expect(Object.keys(doc.entity ?? {}).filter((k) => k === fileQn).length).toBe(1);
        // Exactly one generation edge for the file, under its deterministic relation id.
        const genIds = Object.keys(doc.wasGeneratedBy ?? {});
        expect(genIds.filter((k) => k.includes(outputDigest)).length).toBe(1);
        // No anonymous (blank-node) relations — every execution relation must carry its deterministic id.
        for (const relKind of ["used", "wasGeneratedBy", "wasAssociatedWith", "wasInformedBy", "wasAttributedTo", "wasDerivedFrom"]) {
            for (const id of Object.keys(doc[relKind] ?? {})) expect(id.startsWith("_:")).toBe(false);
        }
    });

    test("a command event appends the command activity, its reads, and its generation authority", () => {
        const doc = serialize(makeModel(), runEvents("a1"));

        const cmdQn = `inflexa:cmd-r1-s1-${groupDigest}`;
        expect(doc.activity?.[cmdQn]).toMatchObject({
            "prov:type": "inflexa:Command",
            "inflexa:command": "python run.py",
            "inflexa:exitCode": { $: "0", type: "xsd:int" },
            "inflexa:durationMs": { $: "1200", type: "xsd:int" },
        });
        expect(doc.wasInformedBy?.[`inflexa:informed-cmd-r1-s1-${groupDigest}`]).toMatchObject({
            "prov:informed": cmdQn,
            "prov:informant": "inflexa:step-r1-s1",
        });
        expect(doc.used?.[`inflexa:used-cmd-r1-s1-${groupDigest}-${inputDigest}`]).toMatchObject({ "prov:activity": cmdQn });
        expect(doc.wasGeneratedBy?.[`inflexa:gen-${outputDigest}`]).toMatchObject({
            "prov:entity": `inflexa:file-${outputDigest}`,
            "prov:activity": cmdQn,
        });
    });

    test("file and input events append the entities, attribution, derivation, and the step read", () => {
        const doc = serialize(makeModel(), runEvents("a1"));

        expect(doc.entity?.[`inflexa:file-${outputDigest}`]).toMatchObject({
            "prov:type": "inflexa:File",
            "inflexa:path": "runs/r1/s1/output/result.csv",
            "inflexa:hash": "sha256:bbb",
            "inflexa:size": { $: "10", type: "xsd:int" },
            "inflexa:producer": "command",
        });
        expect(doc.wasAttributedTo?.[`inflexa:attr-${outputDigest}-${systemAgentDigest}`]).toMatchObject({ "prov:agent": "inflexa:agent-system" });
        expect(doc.wasDerivedFrom?.[`inflexa:deriv-${outputDigest}`]).toMatchObject({ "prov:usedEntity": "inflexa:analysis-a1" });
        expect(doc.entity?.[`inflexa:file-${inputDigest}`]).toMatchObject({
            "inflexa:path": "data/inputs/counts.csv",
            "inflexa:hash": "sha256:aaa",
            "inflexa:source": "input",
        });
        expect(doc.used?.[`inflexa:used-input-r1-s1-${inputDigest}`]).toMatchObject({
            "prov:activity": "inflexa:step-r1-s1",
            "prov:entity": `inflexa:file-${inputDigest}`,
        });
    });

    test("run and step lifecycle events carry the payload timestamps and terminal attributes", () => {
        const doc = serialize(makeModel(), runEvents("a1"));

        expect(doc.activity?.["inflexa:run-r1"]).toMatchObject({
            "prov:startTime": "2023-11-14T22:13:20+00:00",
            "prov:endTime": "2023-11-14T22:16:40+00:00",
            "prov:type": "inflexa:Run",
            "inflexa:planSummary": "test plan",
            "inflexa:status": "completed",
            "inflexa:durationMs": { $: "200000", type: "xsd:int" },
        });
        expect(doc.activity?.["inflexa:step-r1-s1"]).toMatchObject({
            "prov:endTime": "2023-11-14T22:15:00+00:00",
            "prov:type": "inflexa:Step",
            "inflexa:status": "completed",
        });
        expect(doc.wasInformedBy?.["inflexa:informed-r1-s1"]).toMatchObject({ "prov:informed": "inflexa:step-r1-s1", "prov:informant": "inflexa:run-r1" });
        expect(doc.wasAssociatedWith?.[`inflexa:assoc-run-r1-${systemAgentDigest}`]).toBeDefined();
        expect(doc.wasAssociatedWith?.[`inflexa:assoc-step-r1-s1-${systemAgentDigest}`]).toBeDefined();
        expect(doc.used?.["inflexa:used-run-r1"]).toMatchObject({ "prov:entity": "inflexa:analysis-a1" });
    });

    test("the creation of an analysis mints a typed action activity against the subject", () => {
        const doc = serialize(makeModel(), [{ type: "analysis_created", analysisId: "a1", actor }]);

        expect(doc.activity?.["inflexa:action-evt-1"]).toMatchObject({ "prov:type": "inflexa:CreateAnalysis" });
        expect(Object.values(doc.wasGeneratedBy ?? {})).toContainEqual(
            expect.objectContaining({ "prov:entity": "inflexa:analysis-a1", "prov:activity": "inflexa:action-evt-1" }),
        );
    });

    test("the agent of a person has its type and no other attribute", () => {
        const doc = serialize(makeModel(), [{ type: "analysis_created", analysisId: "a1", actor: { kind: "user", id: "u-42" } }]);
        expect(doc.agent).toEqual({ "inflexa:agent-user-u-42": { "prov:type": "prov:Person" } });
    });

    test("the name of a person whose id has a replaced character holds the digest of the id", () => {
        const agentsOf = (id: string): string[] =>
            Object.keys(serialize(makeModel(), [{ type: "analysis_created", analysisId: "a1", actor: { kind: "user", id } }]).agent ?? {});
        expect(agentsOf("auth0|a.b")).toEqual([`inflexa:agent-user-auth0_a_b.${defaultProvDigest("auth0|a.b")}`]);
        expect(agentsOf("auth0_a_b")).toEqual(["inflexa:agent-user-auth0_a_b"]);
    });

    test("the type of a person holds an opaque id only", () => {
        type Person = Extract<ProvActor, { kind: "user" }>;
        type Exactly<A, B> = [keyof A] extends [B] ? ([B] extends [keyof A] ? true : false) : false;
        const exactly: Exactly<Person, "kind" | "id"> = true;
        expect(exactly).toBe(true);
    });

    test("an event outside the union throws instead of appending", () => {
        const model = makeModel();
        const doc = model.freshDocument({ analysisId: "a1" });
        const before = doc.serialize("json");
        const removed: ProvEvent = { type: "analysis_created", analysisId: "a1", actor };
        // SAFETY: the widening cast only permits the write of a kind outside the union, the defect under test. The kernel
        // 0.12.0 had this one.
        (removed as { type: string }).type = "input_added";
        expect(() => applyProvEvent(model, doc, removed)).toThrow("unhandled prov event type");
        expect(doc.serialize("json")).toBe(before);
    });

    test("a step-generation file write without a step ref is rejected", () => {
        const model = makeModel();
        const doc = model.freshDocument({ analysisId: "a1" });
        const event: ProvEvent = {
            type: "file_written",
            analysisId: "a1",
            actor,
            model: "anthropic/test-model",
            generation: "step",
            file: { path: "runs/r1/s1/logs/run.log", hash: "sha256:ddd", size: 3, producer: "command" },
        };
        expect(() => applyProvEvent(model, doc, event)).toThrow('generation "step" requires a step ref');
    });

    test("a call-generation file write without a call ref is rejected", () => {
        const model = makeModel();
        const doc = model.freshDocument({ analysisId: "a1" });
        const event: ProvEvent = {
            type: "file_written",
            analysisId: "a1",
            actor,
            model: "anthropic/test-model",
            generation: "call",
            step: { runId: "r1", stepId: "s1" },
            file: { path: "runs/r1/s1/output/notes.md", hash: "sha256:fff", size: 7, producer: "file_tool" },
        };
        expect(() => applyProvEvent(model, doc, event)).toThrow('generation "call" requires a call ref');
    });
});

describe("a rendered template script", () => {
    test("the call activity of the write carries the facts of the render", () => {
        const doc = serialize(makeModel(), [
            {
                type: "file_written",
                analysisId: "a1",
                actor,
                model: "anthropic/test-model",
                generation: "call",
                step: { runId: "r1", stepId: "s1" },
                file: { path: "runs/r1/s1/work/qc.R", hash: "sha256:fff", size: 7, producer: "file_tool" },
                call: {
                    invocationId: "call-1",
                    tool: "run_template",
                    template: {
                        template: "tpl-qc-eda@1.4.0",
                        label: "QC",
                        method: { id: "M-0001", label: "VST and PCA" },
                        snapshot: "sha256:71ac",
                        settings: [{ name: "alpha", value: 0.05, source: "plan" }],
                        overrides: [{ slot: "alpha", reason: "a small cohort" }],
                        environmentMatch: "exact",
                    },
                },
            },
        ]);

        expect(Object.values(doc.activity ?? {})).toContainEqual(
            expect.objectContaining({
                "prov:type": "inflexa:FileToolWrite",
                "inflexa:template": "tpl-qc-eda@1.4.0",
                "inflexa:templateLabel": "QC",
                "inflexa:method": "M-0001",
                "inflexa:methodLabel": "VST and PCA",
                "inflexa:snapshot": "sha256:71ac",
                "inflexa:templateSettings": '[{"name":"alpha","value":0.05,"source":"plan"}]',
                "inflexa:templateOverrides": '[{"slot":"alpha","reason":"a small cohort"}]',
                "inflexa:environmentMatch": "exact",
            }),
        );
    });

    test("omits method, snapshot, and environmentMatch when a custom template render has none", () => {
        const doc = serialize(makeModel(), [
            {
                type: "file_written",
                analysisId: "a1",
                actor,
                model: "anthropic/test-model",
                generation: "call",
                step: { runId: "r1", stepId: "s1" },
                file: { path: "runs/r1/s1/work/my-de.R", hash: "sha256:eee", size: 7, producer: "file_tool" },
                call: {
                    invocationId: "call-custom",
                    tool: "run_template",
                    template: {
                        template: "custom/my-de@1",
                        label: "My DE",
                        settings: [{ name: "alpha", value: 0.05, source: "caller" }],
                        overrides: [],
                    },
                },
            },
        ]);

        const callActivity = Object.entries(doc.activity ?? {}).find(([id]) => id.startsWith("inflexa:call-"))?.[1];
        expect(callActivity).toEqual(
            expect.objectContaining({
                "prov:type": "inflexa:FileToolWrite",
                "inflexa:template": "custom/my-de@1",
                "inflexa:templateLabel": "My DE",
                "inflexa:templateSettings": '[{"name":"alpha","value":0.05,"source":"caller"}]',
                "inflexa:templateOverrides": "[]",
            }),
        );
        expect(callActivity).not.toHaveProperty("inflexa:method");
        expect(callActivity).not.toHaveProperty("inflexa:methodLabel");
        expect(callActivity).not.toHaveProperty("inflexa:snapshot");
        expect(callActivity).not.toHaveProperty("inflexa:environmentMatch");
    });
});

describe("the plan approval", () => {
    const person: ProvActor = { kind: "user", id: "u-42" };
    const approved: ProvEvent = {
        type: "plan_approved",
        analysisId: "a1",
        actor: person,
        approval: { threadId: "t-chat", planId: "pln-0000000a", runId: "r1", approvedAtMs: 1_000 },
    };
    const started: ProvEvent = { type: "run_started", analysisId: "a1", actor, run: { runId: "r1", planSummary: "test plan", startedAtMs: 2_000 } };

    test("names its plan, its thread, and its run, and associates the person and no model", () => {
        const model = makeModel();
        const doc = serialize(model, [approved]);

        expect(doc.activity?.["inflexa:action-evt-1"]).toMatchObject({
            "prov:type": "inflexa:ApprovePlan",
            "inflexa:threadId": "t-chat",
            "inflexa:planId": "pln-0000000a",
            "inflexa:runId": "r1",
        });
        const userAgent = "inflexa:agent-user-u-42";
        expect(Object.keys(doc.agent ?? {})).toEqual([userAgent]);
        expect(Object.values(doc.wasAssociatedWith ?? {})).toEqual([{ "prov:activity": "inflexa:action-evt-1", "prov:agent": userAgent }]);
        expect(doc.actedOnBehalfOf).toBeUndefined();
    });

    test("takes both formal times from the payload and not from the model clock", () => {
        const doc = serialize(makeModel(), [approved]);

        expect(doc.activity?.["inflexa:action-evt-1"]).toMatchObject({
            "prov:startTime": "1970-01-01T00:00:01+00:00",
            "prov:endTime": "1970-01-01T00:00:01+00:00",
        });
    });

    for (const [order, events] of [
        ["the approval first", [approved, started]],
        ["the run start first", [started, approved]],
    ] as const) {
        test(`places the approval before the start of its run, with ${order}`, () => {
            const doc = serialize(makeModel(), [...events]);

            expect(doc.activity?.["inflexa:action-evt-1"]).toMatchObject({ "prov:startTime": "1970-01-01T00:00:01+00:00" });
            expect(doc.activity?.["inflexa:run-r1"]).toMatchObject({ "prov:startTime": "1970-01-01T00:00:02+00:00", "inflexa:planSummary": "test plan" });
            expect(doc.wasInformedBy?.["inflexa:informed-approval-r1"]).toMatchObject({
                "prov:informed": "inflexa:run-r1",
                "prov:informant": "inflexa:action-evt-1",
            });
        });
    }

    test("merges the informed edge of a repeated delivery under its explicit id", () => {
        const doc = serialize(makeModel(), [started, approved, approved]);

        expect(Object.keys(doc.wasInformedBy ?? {})).toEqual(["inflexa:informed-approval-r1"]);
    });
});

const reportThread = "t-report";
const reportQn = `inflexa:report-${defaultProvDigest(reportThread)}`;
const versionQn = `inflexa:report-version-${defaultProvDigest("v-1")}`;

const reportSession: ProvEvent = {
    type: "session_created",
    analysisId: "a1",
    actor,
    model: "anthropic/test-model",
    session: { threadId: reportThread, kind: "report", parentThreadId: "t-chat" },
};

const blockAdded: ProvEvent = {
    type: "report_block_added",
    analysisId: "a1",
    actor,
    model: "anthropic/test-model",
    block: { threadId: reportThread, blockId: "b-1", blockKind: "chart" },
};

const versionRecorded = {
    type: "report_version_recorded",
    analysisId: "a1",
    actor,
    model: "anthropic/test-model",
    version: { threadId: reportThread, versionId: "v-1", replaced: false },
} satisfies ProvEvent;

/** The relation records of one kind whose `field` endpoint names `qn` — the count a first-declaration guard holds at one. */
function endpointRecords(doc: ParsedDoc, relation: string, field: string, qn: string): Record<string, unknown>[] {
    return relationRecords(doc, relation).filter((record) => record[field] === qn);
}

describe("applyProvEvent — the session and report family", () => {
    test("a re-emitted report session leaves one generation edge and one attribution", () => {
        const doc = serialize(makeModel(), [reportSession, reportSession]);

        expect(Object.keys(doc.entity ?? {}).filter((k) => k === reportQn)).toHaveLength(1);
        expect(endpointRecords(doc, "wasGeneratedBy", "prov:entity", reportQn)).toHaveLength(1);
        expect(endpointRecords(doc, "wasAttributedTo", "prov:entity", reportQn)).toHaveLength(1);
    });

    test("a re-emitted version leaves one specialization of its report", () => {
        const doc = serialize(makeModel(), [reportSession, versionRecorded, versionRecorded]);

        expect(doc.entity?.[versionQn]).toMatchObject({
            "prov:type": "inflexa:ReportVersion",
            "inflexa:versionId": "v-1",
            "inflexa:threadId": reportThread,
        });
        expect(endpointRecords(doc, "specializationOf", "prov:specificEntity", versionQn)).toHaveLength(1);
        expect(endpointRecords(doc, "specializationOf", "prov:generalEntity", reportQn)).toHaveLength(1);
        expect(endpointRecords(doc, "wasGeneratedBy", "prov:entity", versionQn)).toHaveLength(1);
    });

    test("a replaced version keeps its edges in a document that has no earlier record of it", () => {
        const replaced: ProvEvent = { ...versionRecorded, version: { ...versionRecorded.version, replaced: true } };
        for (const history of [[replaced], [versionRecorded, replaced]]) {
            const doc = serialize(makeModel(), history);
            for (const [relation, field] of [
                ["wasGeneratedBy", "prov:entity"],
                ["wasAttributedTo", "prov:entity"],
                ["specializationOf", "prov:specificEntity"],
            ])
                expect(endpointRecords(doc, relation, field, versionQn)).toHaveLength(1);
        }
    });

    test("an act with no session start mints the report entity lazily, with no parent thread", () => {
        const doc = serialize(makeModel(), [blockAdded]);

        expect(doc.entity?.[reportQn]).toMatchObject({ "prov:type": "inflexa:Report", "inflexa:threadId": reportThread });
        expect(doc.entity?.[reportQn]).not.toHaveProperty("inflexa:parentThreadId");
        expect(endpointRecords(doc, "used", "prov:entity", reportQn).filter((r) => r["prov:activity"] === "inflexa:action-evt-1")).toHaveLength(1);
    });

    test("a conversation session mints no entity and draws no read edge", () => {
        const doc = serialize(makeModel(), [
            { type: "session_created", analysisId: "a1", actor, model: "anthropic/test-model", session: { threadId: "t-chat", kind: "conversation" } },
        ]);

        expect(doc.activity?.["inflexa:action-evt-1"]).toMatchObject({
            "prov:type": "inflexa:CreateSession",
            "inflexa:threadId": "t-chat",
            "inflexa:sessionKind": "conversation",
        });
        expect(Object.keys(doc.entity ?? {}).filter((k) => k.startsWith("inflexa:report-"))).toEqual([]);
        expect(Object.keys(doc.used ?? {})).toHaveLength(0);
    });

    test("a block act stamps the kind of the block", () => {
        const doc = serialize(makeModel(), [blockAdded]);

        expect(doc.activity?.["inflexa:action-evt-1"]).toMatchObject({
            "prov:type": "inflexa:AddReportBlock",
            "inflexa:threadId": reportThread,
            "inflexa:blockId": "b-1",
            "inflexa:blockKind": "chart",
        });
    });
});

describe("applyProvEvent — the call generation arm", () => {
    const chatFileDigest = defaultProvDigest("notes/summary.md|sha256:ccc");
    const stepFileDigest = defaultProvDigest("runs/r1/s1/output/notes.md|sha256:fff");

    test("a thread-scoped call mints a deterministic FileToolWrite activity that generates the shared file entity", () => {
        const model = makeModel();
        const callDigest = defaultProvDigest("t-chat|inv-1");
        const callQn = `inflexa:call-${callDigest}`;
        const doc = serialize(model, [
            {
                type: "file_written",
                analysisId: "a1",
                actor,
                model: "anthropic/test-model",
                generation: "call",
                call: { invocationId: "inv-1", tool: "write_file", threadId: "t-chat" },
                file: { path: "notes/summary.md", hash: "sha256:ccc", size: 20, producer: "file_tool" },
            },
        ]);

        expect(doc.activity?.[callQn]).toMatchObject({
            "prov:type": "inflexa:FileToolWrite",
            "inflexa:tool": "write_file",
            "inflexa:invocationId": "inv-1",
            "inflexa:threadId": "t-chat",
        });
        // No formal time anywhere: the only timestamp at this seam is replay-unstable.
        expect(doc.activity?.[callQn]).not.toHaveProperty("prov:startTime");
        expect(doc.activity?.[callQn]).not.toHaveProperty("prov:endTime");
        expect(doc.entity?.[`inflexa:file-${chatFileDigest}`]).toMatchObject({
            "prov:type": "inflexa:File",
            "inflexa:path": "notes/summary.md",
            "inflexa:hash": "sha256:ccc",
            "inflexa:size": { $: "20", type: "xsd:int" },
            "inflexa:producer": "file_tool",
        });
        // The generation edge carries the shared `gen-{fileDigest}` id, so one file
        // entity keeps exactly one generation record across every authority.
        expect(doc.wasGeneratedBy?.[`inflexa:gen-${chatFileDigest}`]).toMatchObject({
            "prov:entity": `inflexa:file-${chatFileDigest}`,
            "prov:activity": callQn,
        });
        expect(doc.wasAssociatedWith?.[`inflexa:assoc-call-${callDigest}-${systemAgentDigest}`]).toMatchObject({ "prov:agent": "inflexa:agent-system" });
        expect(doc.wasAttributedTo?.[`inflexa:attr-${chatFileDigest}-${systemAgentDigest}`]).toMatchObject({ "prov:agent": "inflexa:agent-system" });
        expect(doc.wasDerivedFrom?.[`inflexa:deriv-${chatFileDigest}`]).toMatchObject({ "prov:usedEntity": "inflexa:analysis-a1" });
        // The model agent is associated with the call, so the record names the
        // intelligence that authored the content.
        const modelQn = model.modelAgentQName("anthropic/test-model");
        expect(Object.keys(doc.agent ?? {})).toContain(modelQn);
        expect(doc.wasAssociatedWith?.[`inflexa:assoc-call-${callDigest}-${defaultProvDigest(modelQn)}`]).toMatchObject({ "prov:agent": modelQn });
        // A thread-scoped call anchors to no step.
        expect(Object.keys(doc.wasInformedBy ?? {})).toHaveLength(0);
    });

    test("a step-scoped call keys its QName on (runId, stepId, invocationId) and informs the step", () => {
        const callDigest = defaultProvDigest("r1|s1|inv-1");
        const callQn = `inflexa:call-${callDigest}`;
        const doc = serialize(makeModel(), [
            {
                type: "file_written",
                analysisId: "a1",
                actor,
                model: "anthropic/test-model",
                generation: "call",
                call: { invocationId: "inv-1", tool: "edit_file" },
                step: { runId: "r1", stepId: "s1" },
                file: { path: "runs/r1/s1/output/notes.md", hash: "sha256:fff", size: 7, producer: "file_tool" },
            },
        ]);

        expect(doc.activity?.[callQn]).toMatchObject({ "prov:type": "inflexa:FileToolWrite", "inflexa:tool": "edit_file", "inflexa:invocationId": "inv-1" });
        expect(doc.activity?.[callQn]).not.toHaveProperty("inflexa:threadId");
        expect(doc.wasInformedBy?.[`inflexa:informed-call-${callDigest}`]).toMatchObject({ "prov:informed": callQn, "prov:informant": "inflexa:step-r1-s1" });
        expect(doc.wasGeneratedBy?.[`inflexa:gen-${stepFileDigest}`]).toMatchObject({ "prov:activity": callQn });
    });

    test("a re-emitted call dedupes to one activity and one record set", () => {
        const event: ProvEvent = {
            type: "file_written",
            analysisId: "a1",
            actor,
            model: "anthropic/test-model",
            generation: "call",
            call: { invocationId: "inv-1", tool: "write_file" },
            step: { runId: "r1", stepId: "s1" },
            file: { path: "runs/r1/s1/output/notes.md", hash: "sha256:fff", size: 7, producer: "file_tool" },
        };
        const doc = serialize(makeModel(), [event, event]);

        const callQn = `inflexa:call-${defaultProvDigest("r1|s1|inv-1")}`;
        expect(Object.keys(doc.activity ?? {}).filter((k) => k === callQn)).toHaveLength(1);
        expect(Object.keys(doc.wasGeneratedBy ?? {}).filter((k) => k.includes(stepFileDigest))).toHaveLength(1);
        // Every call relation carries a deterministic id — nothing anonymous to duplicate.
        for (const relKind of ["used", "wasGeneratedBy", "wasAssociatedWith", "wasInformedBy", "wasAttributedTo", "wasDerivedFrom"]) {
            for (const id of Object.keys(doc[relKind] ?? {})) expect(id.startsWith("_:")).toBe(false);
        }
    });
});

describe("a script run", () => {
    const run: ProvEvent = {
        type: "script_run",
        analysisId: "a1",
        actor,
        model: "anthropic/test-model",
        script: {
            invocationId: "toolu_1",
            threadId: "t-chat",
            script: { path: "conversation-sessions/t-chat/scripts/toolu_1.js", hash: "sha256:s", size: 40 },
            reads: [{ path: "runs/r1/s1/output/de.csv", hash: "sha256:in" }],
            writes: [{ path: "conversation-sessions/t-chat/derived/top.csv", hash: "sha256:out", size: 12 }],
            tools: ["read_table", "write_derived"],
            ok: true,
        },
    };
    const sDigest = defaultProvDigest("t-chat|toolu_1");
    const scriptQn = `inflexa:script-${sDigest}`;
    const fileQn = (path: string, hash: string): string => `inflexa:file-${defaultProvDigest(`${path}|${hash}`)}`;

    test("records a deterministic activity that uses the script and each read, and generates each write", () => {
        const doc = serialize(makeModel(), [run]);

        expect(doc.activity?.[scriptQn]).toEqual({
            "prov:type": "inflexa:ScriptRun",
            "inflexa:invocationId": "toolu_1",
            "inflexa:threadId": "t-chat",
            "inflexa:tool": ["read_table", "write_derived"],
            "inflexa:ok": true,
        });
        const written = fileQn("conversation-sessions/t-chat/derived/top.csv", "sha256:out");
        expect(doc.entity?.[written]).toMatchObject({ "prov:type": "inflexa:File", "inflexa:producer": "script" });
        expect(doc.wasGeneratedBy?.[`inflexa:gen-${defaultProvDigest("conversation-sessions/t-chat/derived/top.csv|sha256:out")}`]).toMatchObject({
            "prov:entity": written,
            "prov:activity": scriptQn,
        });
        expect(Object.values(doc.used ?? {})).toMatchObject([
            { "prov:activity": scriptQn, "prov:entity": fileQn("conversation-sessions/t-chat/scripts/toolu_1.js", "sha256:s") },
            { "prov:activity": scriptQn, "prov:entity": fileQn("runs/r1/s1/output/de.csv", "sha256:in") },
        ]);
    });

    test("a re-emission merges into the same records", () => {
        expect(serialize(makeModel(), [run, run])).toEqual(serialize(makeModel(), [run]));
    });
});

describe("a download", () => {
    const path = "/project/s1/downloads/x.fa.gz";
    const url = "https://ftp.example.org/x.fa.gz";
    const fileDigest = defaultProvDigest(`${path}|sha256:x`);
    const fileQn = `inflexa:file-${fileDigest}`;
    const downloadOf = (source: ProvDownloadSource): ProvEvent => ({
        type: "files_downloaded",
        analysisId: "a1",
        actor,
        model: "anthropic/test-model",
        download: { invocationId: "toolu_c", threadId: "t-chat", files: [{ path, hash: "sha256:x", size: 30, source }] },
    });
    const downloadQn = `inflexa:download-${defaultProvDigest("t-chat|toolu_c")}`;

    test("records an activity that generates each file and uses no source", () => {
        const doc = serialize(makeModel(), [downloadOf({ kind: "url", url })]);

        expect(doc.activity?.[downloadQn]).toEqual({ "prov:type": "inflexa:Download", "inflexa:invocationId": "toolu_c", "inflexa:threadId": "t-chat" });
        expect(doc.entity?.[fileQn]).toMatchObject({ "prov:type": "inflexa:File", "inflexa:producer": "download" });
        expect(doc.wasGeneratedBy?.[`inflexa:gen-${fileDigest}`]).toMatchObject({ "prov:entity": fileQn, "prov:activity": downloadQn });
        expect(doc.used).toBeUndefined();
    });

    const sources: [ProvDownloadSource, string, Record<string, string>][] = [
        [{ kind: "url", url }, `inflexa:source-${defaultProvDigest(`|||${url}`)}`, { "prov:label": url, "inflexa:url": url }],
        [
            { kind: "geo", accession: "GSE1", url },
            `inflexa:source-${defaultProvDigest(`GSE1|||${url}`)}`,
            { "prov:label": url, "inflexa:url": url, "inflexa:accession": "GSE1" },
        ],
        [
            { kind: "dataset", name: "hallmark", version: "2024.1", url },
            `inflexa:source-${defaultProvDigest(`|hallmark|2024.1|${url}`)}`,
            { "prov:label": url, "inflexa:url": url, "inflexa:dataset": "hallmark", "inflexa:version": "2024.1" },
        ],
        [
            { kind: "repository", host: "github.com", repository: "acme/pipelines", commit: "0a1b2c", path: ".claude/de.R" },
            `inflexa:commit-${defaultProvDigest("github.com|acme/pipelines|0a1b2c")}`,
            {
                "prov:label": "github.com/acme/pipelines@0a1b2c",
                "inflexa:host": "github.com",
                "inflexa:repository": "acme/pipelines",
                "inflexa:commit": "0a1b2c",
            },
        ],
    ];
    test.each(sources)("the file derives from its source %j", (source, sourceQn, attributes) => {
        const doc = serialize(makeModel(), [downloadOf(source)]);

        expect(doc.entity?.[sourceQn]).toMatchObject(attributes);
        const derivation: Record<string, unknown> = { "prov:generatedEntity": fileQn, "prov:usedEntity": sourceQn };
        if (source.kind === "repository") derivation["inflexa:repositoryPath"] = source.path;
        expect(relationRecords(doc, "wasDerivedFrom")).toContainEqual(derivation);
    });

    test.each<[string, (field: string) => ProvDownloadSource]>([
        ["accession", (accession) => ({ kind: "geo", accession, url })],
        ["dataset name", (name) => ({ kind: "dataset", name, version: "1", url })],
        ["dataset version", (version) => ({ kind: "dataset", name: "hallmark", version, url })],
        ["host", (host) => ({ kind: "repository", host, repository: "acme/pipelines", commit: "0a1b2c", path: "de.R" })],
        ["repository", (repository) => ({ kind: "repository", host: "github.com", repository, commit: "0a1b2c", path: "de.R" })],
    ])("the kernel refuses a download with an empty %s or a `|` in it", (_field, sourceOf) => {
        for (const field of ["", "a|b"]) {
            expect(applyProvEventDelta(makeModel(), downloadOf(sourceOf(field)), keepAllTexts)._unsafeUnwrapErr()).toEqual({
                type: "prov_apply_failed",
                cause: new Error("a field of a download source is empty or holds a `|`"),
            });
        }
    });

    test("a re-emission merges into the same records", () => {
        const event = downloadOf({ kind: "url", url });
        expect(serialize(makeModel(), [event, event])).toEqual(serialize(makeModel(), [event]));
    });

    test("a read that names the source adds no second source and no second derivation", () => {
        const source: ProvDownloadSource = { kind: "url", url };
        const read: ProvEvent = {
            type: "input_used",
            analysisId: "a1",
            actor,
            step: { runId: "r1", stepId: "s1" },
            input: { path, hash: "sha256:x", source: "project", download: source },
        };
        const alone = serialize(makeModel(), [downloadOf(source)]);
        const both = serialize(makeModel(), [downloadOf(source), read]);

        const sourcesOf = (doc: typeof both): string[] => Object.keys(doc.entity ?? {}).filter((qn) => qn.startsWith("inflexa:source-"));
        expect(sourcesOf(both)).toEqual(sourcesOf(alone));
        expect(Object.keys(both.wasDerivedFrom ?? {})).toEqual(Object.keys(alone.wasDerivedFrom ?? {}));
    });

    const commitOf = (from: string): ProvDownloadSource => ({
        kind: "repository",
        host: "github.com",
        repository: "acme/pipelines",
        commit: "0a1b2c",
        path: from,
    });
    test.each<[string, ProvDownloadSource, ProvDownloadSource]>([
        ["two URLs", { kind: "url", url }, { kind: "url", url: "https://mirror.example.org/x.fa.gz" }],
        ["two paths of one commit", commitOf("a/de.R"), commitOf("b/de.R")],
    ])("one file from %s has two derivations, and each one has one source", (_name, first, second) => {
        const derivationsOf = (events: ProvEvent[]): Record<string, unknown>[] =>
            relationRecords(serialize(makeModel(), events), "wasDerivedFrom").filter((record) => record["prov:usedEntity"] !== "inflexa:analysis-a1");

        const both = derivationsOf([downloadOf(first), downloadOf(second)]);
        expect(both).toHaveLength(2);
        expect(both).toEqual([...derivationsOf([downloadOf(first)]), ...derivationsOf([downloadOf(second)])]);
    });
});
