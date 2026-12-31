import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ProvDocument } from "@inflexa-ai/tsprov";
import { createProvDocumentModel, defaultProvDigest, PROV_UNIFY_OPTIONS, type ProvDocumentModel } from "../document.js";
import { applyProvEvent, applyProvEventDelta, type ProvEvent } from "../events.js";
import {
    computeLineage,
    computeReachable,
    deriveLineageModel,
    findFileEntity,
    type LineageActivityNode,
    type LineageEdge,
    type LineageEdgeKind,
    type LineageModel,
} from "../lineage.js";
import type { TextKey } from "../keys.js";
import { keepAllTexts } from "../phi_filter.js";
import type { ProvActor, ProvCallRef, ProvCommandRef, ProvDownloadSource, ProvFileRef, ProvModelId, ProvStepRef } from "../types.js";
import { parseProvJson, storedDocument } from "./prov-json.js";

// The read model is tested against two sources: the golden history as the kernel 0.12.0 stored it
// (with an input and an email, which no later kernel writes) and documents built with the real event switch — the record shapes
// production writes — round-tripped through PROV-JSON like a stored column.

const goldenJson = storedDocument("0.12.0");
const provModel = createProvDocumentModel();

// The two entities that the report family of the golden history declares: the thread `t-report` and its version `v-1`.
const reportQn = "inflexa:report-m4vsy1xm0cwf";
const reportVersionQn = "inflexa:report-version-1ebkcvsv7flfc";

function nodeOf(model: LineageModel, qn: string): LineageModel["nodes"][number] | undefined {
    return model.nodes.find((n) => n.qn === qn);
}

function edgeOf(model: LineageModel, id: string): LineageModel["edges"][number] | undefined {
    return model.edges.find((e) => e.id === id);
}

function qns(model: LineageModel): string[] {
    return model.nodes.map((n) => n.qn);
}

/** Whether the walk carries one edge of `kind` between `from` and `to`. */
function hasEdge(edges: readonly LineageEdge[], kind: LineageEdgeKind, from: string, to: string): boolean {
    return edges.some((e) => e.kind === kind && e.from === from && e.to === to);
}

describe("deriveLineageModel — the golden document of this kernel", () => {
    const golden = readFileSync(new URL("../__fixtures__/golden-document.json", import.meta.url), "utf8");
    // The lineage model has no edge for a delegation and for a specialization.
    const { prefix: _, specializationOf: __, actedOnBehalfOf: ___, entity, activity, agent, ...relations } = parseProvJson(golden);
    const model = deriveLineageModel(golden)._unsafeUnwrap();

    test("each element is a node, and each relation is an edge with its own id", () => {
        const elements = [entity, activity, agent].flatMap((section) => Object.keys(section ?? {}));
        const nodeIds = new Set(qns(model));
        expect(elements.filter((id) => !nodeIds.has(id))).toEqual([]);

        const ids = Object.values(relations).flatMap((section) => Object.keys(section ?? {}));
        const edgeIds = new Set(model.edges.map((edge) => edge.id));
        expect(ids.filter((id) => !id.startsWith("_:") && !edgeIds.has(id))).toEqual([]);
        expect(model.edges).toHaveLength(ids.length);
    });

    test("two relations of one kind with the same ends stay two edges when their ids differ", () => {
        const ends = { "prov:entity": "inflexa:file-1", "prov:agent": "inflexa:agent-system" };
        const json = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            wasAttributedTo: { "inflexa:attr-1": ends, "inflexa:attr-2": ends },
        });
        expect(
            deriveLineageModel(json)
                ._unsafeUnwrap()
                .edges.map((edge) => edge.id),
        ).toEqual(["inflexa:attr-1", "inflexa:attr-2"]);
    });
});

describe("deriveLineageModel — the stored document of the kernel 0.12.0", () => {
    const model = deriveLineageModel(goldenJson)._unsafeUnwrap();

    test("derives every PROV element into a node, plus the undeclared endpoints", () => {
        // 11 declared entities, the two sources of the download among them, + 2 synthesized from relation endpoints the
        // document references but never declares (the resolved script and the failed command's output).
        const entities = model.nodes.filter((n) => n.kind === "analysis" || n.kind === "input" || n.kind === "file");
        expect(entities.map((n) => n.qn).sort()).toEqual([
            "inflexa:analysis-a-golden",
            "inflexa:commit-2x5kfah4osx9o",
            "inflexa:file-18bvqsvo19q9p",
            "inflexa:file-1cwlnqmo0fdyw",
            "inflexa:file-1mnyqzx04by9n",
            "inflexa:file-2cl35k0tb4udj",
            "inflexa:file-2oo1fa1324nay",
            "inflexa:file-3fs0j2gi6dmuq",
            "inflexa:file-8cpsktnfc9if",
            "inflexa:file-c0kyjyc0bmim",
            "inflexa:file-monvuc8rxoat",
            "inflexa:input-39n74a7sqlbvc",
            "inflexa:source-2yqp9evuh1ks0",
        ]);
        expect(model.nodes.filter((n) => n.kind === "report" || n.kind === "report_version").map((n) => n.qn)).toEqual([reportQn, reportVersionQn]);
        // 9 execution and lifecycle activities, the 11 action activities of the report family and the plan approval,
        // the download, and the removal and the second add of the input.
        expect(model.nodes.filter((n) => n.kind === "activity")).toHaveLength(23);
        expect(model.nodes.filter((n) => n.kind === "agent")).toHaveLength(3);
    });

    test("maps the dialect attributes onto entity nodes", () => {
        expect(nodeOf(model, "inflexa:file-18bvqsvo19q9p")).toMatchObject({
            kind: "file",
            label: "runs/r1/s1/output/result.csv",
            path: "runs/r1/s1/output/result.csv",
            hash: "sha256:bbb",
            size: 10,
            producer: "command",
        });
        expect(nodeOf(model, "inflexa:file-2cl35k0tb4udj")).toMatchObject({
            kind: "file",
            path: "data/inputs/counts.csv",
            hash: "sha256:aaa",
            source: "input",
            fileId: "file-1",
        });
        expect(nodeOf(model, "inflexa:analysis-a-golden")).toMatchObject({
            kind: "analysis",
            label: "Golden Analysis",
            name: "Golden Analysis",
            slug: "golden-analysis",
        });
        expect(nodeOf(model, "inflexa:input-39n74a7sqlbvc")).toMatchObject({ kind: "input", path: "data/inputs/counts.csv", isDir: false });
    });

    test("omits each member the record does not hold — absent, never present as `undefined`", () => {
        const file = nodeOf(model, "inflexa:file-18bvqsvo19q9p");
        expect(file).toStrictEqual({
            kind: "file",
            qn: "inflexa:file-18bvqsvo19q9p",
            label: "runs/r1/s1/output/result.csv",
            path: "runs/r1/s1/output/result.csv",
            hash: "sha256:bbb",
            size: 10,
            producer: "command",
        });
        expect(Object.keys(file ?? {})).toEqual(["kind", "qn", "label", "path", "hash", "size", "producer"]);
        const threadCall = nodeOf(model, "inflexa:call-1jhn1c2qpy187");
        expect(threadCall).toStrictEqual({
            kind: "activity",
            qn: "inflexa:call-1jhn1c2qpy187",
            activity: "file_tool",
            label: "edit_file",
            tool: "edit_file",
            invocationId: "call-42",
        });
        expect(Object.keys(threadCall ?? {})).toEqual(["kind", "qn", "activity", "label", "tool", "invocationId"]);
        const systemAgent = nodeOf(model, "inflexa:agent-system");
        expect(systemAgent).toStrictEqual({
            kind: "agent",
            qn: "inflexa:agent-system",
            agent: "system",
            label: "golden-host",
            version: "1.0.0",
            commit: "deadbeef",
        });
        expect(Object.keys(systemAgent ?? {})).toEqual(["kind", "qn", "agent", "label", "version", "commit"]);
    });

    test("maps the report entities onto their own node kinds", () => {
        expect(nodeOf(model, reportQn)).toEqual({
            kind: "report",
            qn: reportQn,
            label: "t-report",
            threadId: "t-report",
            parentThreadId: "t-chat",
        });
        expect(nodeOf(model, reportVersionQn)).toEqual({
            kind: "report_version",
            qn: reportVersionQn,
            label: "v-1",
            versionId: "v-1",
            threadId: "t-report",
        });
    });

    test("a synthesized endpoint node carries the QName-derived kind and label only", () => {
        const plotQn = provModel.fileQName({ path: "runs/r1/s1/output/plot.png", hash: "sha256:eee" });
        const plot = nodeOf(model, plotQn);
        expect(plot).toEqual({ kind: "file", qn: plotQn, label: plotQn.slice("inflexa:".length) });
    });

    test("classifies activities and reads their terminal attributes", () => {
        expect(nodeOf(model, "inflexa:run-r1")).toMatchObject({
            kind: "activity",
            activity: "run",
            label: "r1",
            runId: "r1",
            status: "completed",
            durationMs: 200000,
            planSummary: "golden plan",
        });
        const run = nodeOf(model, "inflexa:run-r1");
        if (run?.kind === "activity") {
            expect(run.startTime).toBeDefined();
            expect(run.endTime).toBeDefined();
        }
        expect(nodeOf(model, "inflexa:step-r1-s1")).toMatchObject({
            kind: "activity",
            activity: "step",
            runId: "r1",
            stepId: "s1",
            status: "completed",
            durationMs: 100000,
        });
        // A command carries no runId/stepId attribute — both inherit from the informing step.
        expect(nodeOf(model, "inflexa:cmd-r1-s1-302d2bs8ad5ko")).toMatchObject({
            kind: "activity",
            activity: "command",
            label: "python run.py",
            command: "python run.py",
            args: "--seed 42",
            exitCode: 0,
            durationMs: 1200,
            runId: "r1",
            stepId: "s1",
        });
        expect(nodeOf(model, "inflexa:cmd-r1-s1-3on7qauhakeey")).toMatchObject({
            kind: "activity",
            activity: "command",
            exitCode: 1,
            unresolvedScript: "runs/r1/s1/scripts/analyze.R",
        });
        // A step-scoped call carries no runId/stepId attribute — both inherit from the informing step.
        expect(nodeOf(model, "inflexa:call-35vou98b3seid")).toMatchObject({
            kind: "activity",
            activity: "file_tool",
            tool: "write_file",
            invocationId: "call-77",
            runId: "r1",
            stepId: "s1",
        });
        // A thread-scoped call informs no step, thus it inherits nothing.
        const threadCall = nodeOf(model, "inflexa:call-1jhn1c2qpy187");
        expect(threadCall).toMatchObject({ kind: "activity", activity: "file_tool", tool: "edit_file", invocationId: "call-42" });
        if (threadCall?.kind === "activity") {
            expect(threadCall.runId).toBeUndefined();
            expect(threadCall.stepId).toBeUndefined();
        }
        expect(nodeOf(model, "inflexa:action-golden-1")).toMatchObject({ kind: "activity", activity: "action", actionType: "CreateAnalysis" });
        expect(nodeOf(model, "inflexa:action-golden-14")).toMatchObject({
            kind: "activity",
            activity: "action",
            actionType: "ApprovePlan",
            runId: "r1",
            startTime: "2023-11-14T22:13:19.900Z",
        });
    });

    test("classifies agents", () => {
        expect(nodeOf(model, "inflexa:agent-user-u-42")).toMatchObject({ kind: "agent", agent: "user", email: "golden@example.com" });
        expect(nodeOf(model, "inflexa:agent-system")).toMatchObject({
            kind: "agent",
            agent: "system",
            label: "golden-host",
            version: "1.0.0",
            commit: "deadbeef",
        });
        expect(nodeOf(model, "inflexa:agent-model-1j48pc6rh4s2c")).toMatchObject({
            kind: "agent",
            agent: "model",
            label: "anthropic/golden-model",
            model: "anthropic/golden-model",
        });
    });

    test("keys edges by their deterministic dialect ids, in the PROV assertion orientation", () => {
        expect(edgeOf(model, "inflexa:gen-18bvqsvo19q9p")).toEqual({
            id: "inflexa:gen-18bvqsvo19q9p",
            kind: "generated",
            from: "inflexa:file-18bvqsvo19q9p",
            to: "inflexa:cmd-r1-s1-302d2bs8ad5ko",
        });
        expect(edgeOf(model, "inflexa:used-cmd-r1-s1-302d2bs8ad5ko-2cl35k0tb4udj")).toEqual({
            id: "inflexa:used-cmd-r1-s1-302d2bs8ad5ko-2cl35k0tb4udj",
            kind: "used",
            from: "inflexa:cmd-r1-s1-302d2bs8ad5ko",
            to: "inflexa:file-2cl35k0tb4udj",
        });
        expect(edgeOf(model, "inflexa:informed-r1-s1")).toEqual({
            id: "inflexa:informed-r1-s1",
            kind: "informed",
            from: "inflexa:step-r1-s1",
            to: "inflexa:run-r1",
        });
        expect(edgeOf(model, "inflexa:assoc-run-r1-71ngm22zaedy")).toEqual({
            id: "inflexa:assoc-run-r1-71ngm22zaedy",
            kind: "associated",
            from: "inflexa:run-r1",
            to: "inflexa:agent-system",
        });
        expect(edgeOf(model, "inflexa:deriv-18bvqsvo19q9p")).toEqual({
            id: "inflexa:deriv-18bvqsvo19q9p",
            kind: "derived",
            from: "inflexa:file-18bvqsvo19q9p",
            to: "inflexa:analysis-a-golden",
        });
        expect(edgeOf(model, "inflexa:attr-18bvqsvo19q9p-71ngm22zaedy")).toEqual({
            id: "inflexa:attr-18bvqsvo19q9p-71ngm22zaedy",
            kind: "attributed",
            from: "inflexa:file-18bvqsvo19q9p",
            to: "inflexa:agent-system",
        });
    });

    test("keys an anonymous lifecycle relation by a value-derived fallback id", () => {
        expect(edgeOf(model, "generated:inflexa:analysis-a-golden->inflexa:action-golden-1")).toMatchObject({ kind: "generated" });
        expect(edgeOf(model, "used:inflexa:action-golden-2->inflexa:input-39n74a7sqlbvc")).toMatchObject({ kind: "used" });
    });

    test("derives exactly the seven edge kinds with no dangling endpoint; delegation is not an edge", () => {
        // 39 associations + 14 usages + 11 generations + 10 attributions + 9 derivations +
        // 5 communications + 1 invalidation; the model delegation is skipped.
        expect(model.edges).toHaveLength(89);
        expect(model.edges.some((e) => e.id.startsWith("inflexa:delegation-"))).toBe(false);
        const nodeQns = new Set(qns(model));
        for (const edge of model.edges) {
            expect(nodeQns.has(edge.from)).toBe(true);
            expect(nodeQns.has(edge.to)).toBe(true);
        }
    });

    test("is deterministic — the same bytes give the same model", () => {
        expect(deriveLineageModel(goldenJson)._unsafeUnwrap()).toEqual(model);
    });

    test("reads the run as informed by the plan approval", () => {
        expect(edgeOf(model, "inflexa:informed-approval-r1")).toEqual({
            id: "inflexa:informed-approval-r1",
            kind: "informed",
            from: "inflexa:run-r1",
            to: "inflexa:action-golden-14",
        });
    });

    test("bytes that do not parse return prov_corrupt", () => {
        expect(deriveLineageModel("not prov json")._unsafeUnwrapErr().type).toBe("prov_corrupt");
    });
});

describe("deriveLineageModel — the plan approval", () => {
    const approvalQn = "inflexa:action-approval-1";
    const approved: ProvEvent = {
        type: "plan_approved",
        analysisId: "a1",
        actor: { kind: "user", id: "u-1" },
        approval: { threadId: "t1", planId: "pln-0000000a", runId: "r1", approvedAtMs: 1_700_000_000_000 },
    };
    const started: ProvEvent = {
        type: "run_started",
        analysisId: "a1",
        actor: { kind: "system", label: "kernel-test", version: "0.0.1" },
        run: { runId: "r1", planSummary: "plan", startedAtMs: 1_700_000_005_000 },
    };

    function modelOfEvents(events: ProvEvent[]): LineageModel {
        const m = createProvDocumentModel({ now: () => new Date(1_800_000_000_000), mintActionId: () => "approval-1" });
        const doc = m.freshDocument({ analysisId: "a1" });
        for (const event of events) applyProvEvent(m, doc, event);
        return modelFrom(doc);
    }

    for (const [order, events] of [
        ["the approval before its run", [approved, started]],
        ["the run before its approval", [started, approved]],
    ] as const) {
        test(`gives an informed edge from the run to the approval, with ${order}`, () => {
            const lineage = modelOfEvents([...events]);

            expect(hasEdge(lineage.edges, "informed", "inflexa:run-r1", approvalQn)).toBe(true);
            expect(edgeOf(lineage, "inflexa:informed-approval-r1")).toMatchObject({ kind: "informed", from: "inflexa:run-r1", to: approvalQn });
            expect(lineage.nodes.filter((n) => n.qn === "inflexa:run-r1")).toHaveLength(1);
            expect(nodeOf(lineage, "inflexa:run-r1")).toMatchObject({ activity: "run", planSummary: "plan", startTime: "2023-11-14T22:13:25.000Z" });
            expect(nodeOf(lineage, approvalQn)).toMatchObject({ activity: "action", actionType: "ApprovePlan", startTime: "2023-11-14T22:13:20.000Z" });
        });
    }
});

// The traversal fixtures: the canonical chain counts.csv → command A (Rscript) → de_results.csv →
// command B (python) → heatmap.png, plus a script written by a file-tool call and read by A, a
// leaf file with only the step-level generation, and a step-level read of counts.csv.
const system: ProvActor = { kind: "system", label: "kernel-test", version: "0.0.1" };
const model: ProvModelId = "anthropic/test-model";
const stepRef: ProvStepRef = { runId: "run-001", stepId: "step-de" };

const countsKey = { path: "data/inputs/counts.csv", hash: "hashCount1" };
const deResultsKey = { path: "runs/run-001/step-de/output/de_results.csv", hash: "hashDe0001" };
const heatmapKey = { path: "runs/run-001/step-de/figures/heatmap.png", hash: "hashHeat01" };
const scriptKey = { path: "runs/run-001/step-de/scripts/de.R", hash: "hashScr001" };
const leafKey = { path: "runs/run-001/step-de/output/leaf.txt", hash: "hashLeaf01" };

const cmdA: ProvCommandRef = {
    kind: "command",
    command: "Rscript scripts/de.R",
    exitCode: 0,
    scriptPath: scriptKey.path,
    outputs: [deResultsKey],
    inputs: [
        { ...countsKey, source: "input", fileId: "file-1" },
        { ...scriptKey, source: "own" },
    ],
};
const cmdB: ProvCommandRef = { kind: "command", command: "python plot.py", exitCode: 0, outputs: [heatmapKey], inputs: [{ ...deResultsKey, source: "own" }] };
const writeScriptCall: ProvCallRef = { invocationId: "inv-script", tool: "write_file" };

function fileRefOf(key: { path: string; hash: string }, producer: "command" | "file_tool" = "command"): ProvFileRef {
    return { ...key, size: 100, producer };
}

function chainDoc(m: ProvDocumentModel): ProvDocument {
    const doc = m.freshDocument({ analysisId: "a1" });
    applyProvEvent(m, doc, { type: "run_started", analysisId: "a1", actor: system, run: { runId: "run-001", startedAtMs: 1_700_000_000_000 } });
    applyProvEvent(m, doc, {
        type: "step_completed",
        analysisId: "a1",
        actor: system,
        outcome: { runId: "run-001", stepId: "step-de", status: "completed", completedAtMs: 1_700_000_001_500 },
        model,
    });
    applyProvEvent(m, doc, {
        type: "file_written",
        analysisId: "a1",
        actor: system,
        model,
        file: fileRefOf(scriptKey, "file_tool"),
        generation: "call",
        call: writeScriptCall,
        step: stepRef,
    });
    applyProvEvent(m, doc, { type: "command_executed", analysisId: "a1", actor: system, step: stepRef, command: cmdA, model });
    applyProvEvent(m, doc, { type: "file_written", analysisId: "a1", actor: system, model, file: fileRefOf(deResultsKey), generation: "command" });
    applyProvEvent(m, doc, { type: "command_executed", analysisId: "a1", actor: system, step: stepRef, command: cmdB, model });
    applyProvEvent(m, doc, { type: "file_written", analysisId: "a1", actor: system, model, file: fileRefOf(heatmapKey), generation: "command" });
    applyProvEvent(m, doc, { type: "file_written", analysisId: "a1", actor: system, model, file: fileRefOf(leafKey), generation: "step", step: stepRef });
    applyProvEvent(m, doc, { type: "input_used", analysisId: "a1", actor: system, step: stepRef, input: { ...countsKey, source: "input", fileId: "file-1" } });
    return doc;
}

/** The model of a built document, read from the same bytes a host stores. */
function modelFrom(doc: ProvDocument): LineageModel {
    return deriveLineageModel(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();
}

const chainModel = modelFrom(chainDoc(provModel));
const fileQn = (key: { path: string; hash: string }): string => provModel.fileQName(key);
const aQn = provModel.commandQName(stepRef, cmdA.outputs);
const bQn = provModel.commandQName(stepRef, cmdB.outputs);
const writeQn = `inflexa:call-${defaultProvDigest(`${stepRef.runId}|${stepRef.stepId}|${writeScriptCall.invocationId}`)}`;
const stepQn = provModel.stepQName(stepRef);

describe("computeLineage — backward", () => {
    const walk = computeLineage(chainModel, [fileQn(heatmapKey)], { direction: "backward" });

    test("walks the chain heatmap → B → de_results → A → counts + script → write_file", () => {
        expect(qns(walk).sort()).toEqual([fileQn(heatmapKey), bQn, fileQn(deResultsKey), aQn, fileQn(countsKey), fileQn(scriptKey), writeQn].sort());
        expect(edgeOf(walk, "inflexa:gen-" + fileQn(heatmapKey).slice("inflexa:file-".length))).toMatchObject({ kind: "generated", to: bQn });
        expect(hasEdge(walk.edges, "used", aQn, fileQn(countsKey))).toBe(true);
        expect(hasEdge(walk.edges, "used", aQn, fileQn(scriptKey))).toBe(true);
        expect(hasEdge(walk.edges, "generated", fileQn(scriptKey), writeQn)).toBe(true);
    });

    test("traverses only generation and usage — the derived edge, the informed spine, and the agents stay out", () => {
        expect(qns(walk)).not.toContain("inflexa:analysis-a1");
        expect(qns(walk)).not.toContain("inflexa:run-run-001");
        expect(walk.nodes.some((n) => n.kind === "agent")).toBe(false);
        expect(walk.edges.every((e) => e.kind === "generated" || e.kind === "used")).toBe(true);
    });

    test("a leaf file's generator is its step, and the step's own reads lie behind it", () => {
        const leafWalk = computeLineage(chainModel, [fileQn(leafKey)], { direction: "backward" });
        expect(hasEdge(leafWalk.edges, "generated", fileQn(leafKey), stepQn)).toBe(true);
        // The step-level read of counts.csv is one hop further.
        expect(qns(leafWalk)).toContain(fileQn(countsKey));
    });

    test("a cross-run prior read chains into the producing run's command", () => {
        const doc = chainDoc(provModel);
        const readerStep: ProvStepRef = { runId: "run-002", stepId: "step-model" };
        const modelKey = { path: "runs/run-002/step-model/output/model.bin", hash: "hashModel1" };
        const fit: ProvCommandRef = {
            kind: "command",
            command: "python fit.py",
            exitCode: 0,
            outputs: [modelKey],
            inputs: [{ ...deResultsKey, source: "artifact" }],
        };
        applyProvEvent(provModel, doc, {
            type: "step_completed",
            analysisId: "a1",
            actor: system,
            outcome: { runId: "run-002", stepId: "step-model", status: "completed", completedAtMs: 1_700_000_003_000 },
            model,
        });
        applyProvEvent(provModel, doc, { type: "command_executed", analysisId: "a1", actor: system, step: readerStep, command: fit, model });
        applyProvEvent(provModel, doc, {
            type: "file_written",
            analysisId: "a1",
            actor: system,
            model,
            file: fileRefOf(modelKey),
            generation: "command",
        });

        const walk2 = computeLineage(modelFrom(doc), [fileQn(modelKey)], { direction: "backward" });
        const fitQn = provModel.commandQName(readerStep, fit.outputs);
        // The prior read IS run-001's entity — the walk continues into its producing command.
        expect(hasEdge(walk2.edges, "used", fitQn, fileQn(deResultsKey))).toBe(true);
        expect(hasEdge(walk2.edges, "generated", fileQn(deResultsKey), aQn)).toBe(true);
        expect(qns(walk2)).toContain(fileQn(countsKey));
    });

    test("a write-then-self-read command terminates, with both edges in the result", () => {
        const doc = provModel.freshDocument({ analysisId: "a1" });
        const selfKey = { path: "runs/run-001/step-de/output/self.csv", hash: "hashSelf01" };
        const selfRead: ProvCommandRef = { kind: "command", command: "bash gen.sh", exitCode: 0, outputs: [selfKey], inputs: [{ ...selfKey, source: "own" }] };
        applyProvEvent(provModel, doc, { type: "command_executed", analysisId: "a1", actor: system, step: stepRef, command: selfRead, model });
        applyProvEvent(provModel, doc, {
            type: "file_written",
            analysisId: "a1",
            actor: system,
            model,
            file: fileRefOf(selfKey),
            generation: "command",
        });

        const genQn = provModel.commandQName(stepRef, selfRead.outputs);
        const walk3 = computeLineage(modelFrom(doc), [fileQn(selfKey)], { direction: "backward" });
        expect(qns(walk3).sort()).toEqual([fileQn(selfKey), genQn].sort());
        expect(hasEdge(walk3.edges, "generated", fileQn(selfKey), genQn)).toBe(true);
        expect(hasEdge(walk3.edges, "used", genQn, fileQn(selfKey))).toBe(true);
    });
});

describe("computeLineage — forward", () => {
    test("walks from the staged input to every derived output", () => {
        const walk = computeLineage(chainModel, [fileQn(countsKey)], { direction: "forward" });
        // counts is read by command A and, at step grain, by the step; their outputs chain on.
        expect(qns(walk)).toContain(aQn);
        expect(qns(walk)).toContain(stepQn);
        expect(qns(walk)).toContain(fileQn(deResultsKey));
        expect(qns(walk)).toContain(fileQn(leafKey));
        expect(qns(walk)).toContain(bQn);
        expect(qns(walk)).toContain(fileQn(heatmapKey));
        expect(hasEdge(walk.edges, "used", stepQn, fileQn(countsKey))).toBe(true);
        expect(hasEdge(walk.edges, "generated", fileQn(leafKey), stepQn)).toBe(true);
    });
});

describe("computeLineage — depth", () => {
    test("depth counts file hops from a file root; the truncation lands on a file node", () => {
        const walk = computeLineage(chainModel, [fileQn(heatmapKey)], { direction: "backward", depth: 1 });
        expect(qns(walk).sort()).toEqual([fileQn(heatmapKey), bQn, fileQn(deResultsKey)].sort());
        // The cut file's own producer lies beyond the bound.
        expect(walk.edges.some((e) => e.kind === "generated" && e.from === fileQn(deResultsKey))).toBe(false);
    });

    test("an activity root spends one edge less — its direct files sit at the first file hop", () => {
        const walk = computeLineage(chainModel, [bQn], { direction: "backward", depth: 1 });
        expect(qns(walk).sort()).toEqual([bQn, fileQn(deResultsKey)].sort());
        expect(walk.edges).toHaveLength(1);
        expect(hasEdge(walk.edges, "used", bQn, fileQn(deResultsKey))).toBe(true);
    });

    test("a multi-root walk bounds each node by its minimum distance over all roots", () => {
        // heatmap alone at depth 1 stops at de_results; de_results as a second root reaches on.
        const walk = computeLineage(chainModel, [fileQn(heatmapKey), fileQn(deResultsKey)], { direction: "backward", depth: 1 });
        expect(qns(walk)).toContain(aQn);
        expect(qns(walk)).toContain(fileQn(countsKey));
    });

    test("a root the model does not contain adds nothing", () => {
        expect(computeLineage(chainModel, ["inflexa:file-nope"], { direction: "backward" })).toEqual({ nodes: [], edges: [], truncated: [] });
    });
});

describe("computeLineage — truncated", () => {
    test("the file cut by the bound is truncated; an unbounded walk reports none", () => {
        expect(computeLineage(chainModel, [fileQn(heatmapKey)], { direction: "backward", depth: 1 }).truncated).toEqual([fileQn(deResultsKey)]);
        expect(computeLineage(chainModel, [fileQn(heatmapKey)], { direction: "backward" }).truncated).toEqual([]);
    });

    test("a node at the bound with nothing beyond it stays unmarked", () => {
        // At depth 2 both counts and the script sit at the bound: the script's write_file producer
        // lies beyond, counts has no producer at all.
        const walk = computeLineage(chainModel, [fileQn(heatmapKey)], { direction: "backward", depth: 2 });
        expect(qns(walk)).toContain(fileQn(countsKey));
        expect(walk.truncated).toEqual([fileQn(scriptKey)]);
    });

    test("an activity root's bound cuts on its file, one edge earlier", () => {
        expect(computeLineage(chainModel, [bQn], { direction: "backward", depth: 1 }).truncated).toEqual([fileQn(deResultsKey)]);
    });

    test("a forward walk truncates on the file whose readers lie beyond", () => {
        const walk = computeLineage(chainModel, [fileQn(countsKey)], { direction: "forward", depth: 1 });
        expect(walk.truncated).toEqual([fileQn(deResultsKey)]);
        // The leaf sits at the same bound with no reader beyond it.
        expect(qns(walk)).toContain(fileQn(leafKey));
    });

    test("a second root inside the bound un-truncates what it re-expands", () => {
        const walk = computeLineage(chainModel, [fileQn(heatmapKey), fileQn(deResultsKey)], { direction: "backward", depth: 1 });
        expect(qns(walk)).toContain(fileQn(countsKey));
        expect(walk.truncated).toEqual([fileQn(scriptKey)]);
    });
});

describe("computeLineage — truncated is equivalent to the depth+1 diff derivation", () => {
    // The re-derivation a consumer would otherwise run: the same walk one file hop wider reveals
    // exactly the edges the bounded walk left unexpanded, and each such edge's walk-direction
    // source that sits inside the bounded scope is a truncation point.
    function diffTruncated(model: LineageModel, roots: readonly string[], direction: "forward" | "backward", depth: number): string[] {
        const bounded = computeLineage(model, roots, { direction, depth });
        const scoped = new Set(qns(bounded));
        const reached = new Set(bounded.edges.map((e) => e.id));
        const out = new Set<string>();
        for (const edge of computeLineage(model, roots, { direction, depth: depth + 1 }).edges) {
            if (reached.has(edge.id)) continue;
            const source = direction === "backward" ? edge.from : edge.to;
            if (scoped.has(source)) out.add(source);
        }
        return [...out].sort();
    }

    function selfReadModel(): LineageModel {
        const doc = provModel.freshDocument({ analysisId: "a1" });
        const selfKey = { path: "runs/run-001/step-de/output/self.csv", hash: "hashSelf01" };
        const selfRead: ProvCommandRef = { kind: "command", command: "bash gen.sh", exitCode: 0, outputs: [selfKey], inputs: [{ ...selfKey, source: "own" }] };
        applyProvEvent(provModel, doc, { type: "command_executed", analysisId: "a1", actor: system, step: stepRef, command: selfRead, model });
        applyProvEvent(provModel, doc, {
            type: "file_written",
            analysisId: "a1",
            actor: system,
            model,
            file: fileRefOf(selfKey),
            generation: "command",
        });
        return modelFrom(doc);
    }

    function crossRunModel(): LineageModel {
        const doc = chainDoc(provModel);
        const readerStep: ProvStepRef = { runId: "run-002", stepId: "step-model" };
        const modelKey = { path: "runs/run-002/step-model/output/model.bin", hash: "hashModel1" };
        const fit: ProvCommandRef = {
            kind: "command",
            command: "python fit.py",
            exitCode: 0,
            outputs: [modelKey],
            inputs: [{ ...deResultsKey, source: "artifact" }],
        };
        applyProvEvent(provModel, doc, {
            type: "step_completed",
            analysisId: "a1",
            actor: system,
            outcome: { runId: "run-002", stepId: "step-model", status: "completed", completedAtMs: 1_700_000_003_000 },
            model,
        });
        applyProvEvent(provModel, doc, { type: "command_executed", analysisId: "a1", actor: system, step: readerStep, command: fit, model });
        applyProvEvent(provModel, doc, {
            type: "file_written",
            analysisId: "a1",
            actor: system,
            model,
            file: fileRefOf(modelKey),
            generation: "command",
        });
        return modelFrom(doc);
    }

    const fixtures: [string, LineageModel][] = [
        ["chain", chainModel],
        ["golden", deriveLineageModel(goldenJson)._unsafeUnwrap()],
        ["self-read", selfReadModel()],
        ["cross-run", crossRunModel()],
    ];

    for (const [name, fixture] of fixtures) {
        test(`${name}: every root set, both directions, depths 0–4`, () => {
            const rootSets: string[][] = [...fixture.nodes.map((n) => [n.qn]), fixture.nodes.filter((n) => n.kind === "file").map((n) => n.qn)];
            const activityRoot = fixture.nodes.find((n) => n.kind === "activity")?.qn;
            const fileRoot = fixture.nodes.find((n) => n.kind === "file")?.qn;
            if (activityRoot !== undefined && fileRoot !== undefined) rootSets.push([activityRoot, fileRoot]);
            for (const roots of rootSets) {
                for (const direction of ["backward", "forward"] as const) {
                    for (let depth = 0; depth <= 4; depth++) {
                        const inWalk = [...computeLineage(fixture, roots, { direction, depth }).truncated].sort();
                        expect(inWalk).toEqual(diffTruncated(fixture, roots, direction, depth));
                    }
                }
            }
        });
    }
});

describe("computeReachable — golden document", () => {
    const golden = deriveLineageModel(goldenJson)._unsafeUnwrap();

    test("both directions from a consumed input reaches the full dataflow cone and nothing else", () => {
        const sub = computeReachable(golden, ["inflexa:file-2cl35k0tb4udj"], { direction: "both" });
        expect(qns(sub).sort()).toEqual([
            "inflexa:call-35vou98b3seid",
            "inflexa:cmd-r1-s1-302d2bs8ad5ko",
            "inflexa:cmd-r1-s1-3on7qauhakeey",
            "inflexa:file-18bvqsvo19q9p",
            "inflexa:file-2cl35k0tb4udj",
            "inflexa:file-2oo1fa1324nay",
            "inflexa:file-8cpsktnfc9if",
            "inflexa:file-c0kyjyc0bmim",
            "inflexa:file-monvuc8rxoat",
            "inflexa:step-r1-s1",
        ]);
    });

    test("a produced file reaches its agents via associated/attributed and the analysis via derived", () => {
        const sub = computeReachable(golden, ["inflexa:file-18bvqsvo19q9p"], { direction: "both" });
        const reached = new Set(qns(sub));
        expect(reached.has("inflexa:file-18bvqsvo19q9p")).toBe(true);
        expect(reached.has("inflexa:cmd-r1-s1-302d2bs8ad5ko")).toBe(true);
        expect(reached.has("inflexa:step-r1-s1")).toBe(true);
        expect(reached.has("inflexa:run-r1")).toBe(true);
        expect(reached.has("inflexa:analysis-a-golden")).toBe(true);
        expect(reached.has("inflexa:agent-system")).toBe(true);
        // A sibling command's exclusive output is not in this file's cone.
        expect(reached.has("inflexa:file-c0kyjyc0bmim")).toBe(false);
    });

    test("edgeKinds narrows the closure", () => {
        // Generation/usage alone: no spine, no analysis, no agents.
        const dataflow = computeReachable(golden, ["inflexa:file-18bvqsvo19q9p"], { direction: "both", edgeKinds: ["generated", "used"] });
        expect(dataflow.nodes.some((n) => n.kind === "agent")).toBe(false);
        expect(qns(dataflow)).not.toContain("inflexa:analysis-a-golden");
        expect(qns(dataflow)).not.toContain("inflexa:run-r1");
        // Adding the informed spine reaches the run; the agents still need associated/attributed.
        const withSpine = computeReachable(golden, ["inflexa:file-18bvqsvo19q9p"], { direction: "both", edgeKinds: ["generated", "used", "informed"] });
        expect(qns(withSpine)).toContain("inflexa:run-r1");
        expect(withSpine.nodes.some((n) => n.kind === "agent")).toBe(false);
    });

    test("a root the model does not contain adds nothing", () => {
        expect(computeReachable(golden, ["inflexa:file-nope"], { direction: "both" })).toEqual({ nodes: [], edges: [] });
    });
});

describe("computeReachable — directions on the chain", () => {
    test("backward is the upstream closure only, forward the downstream only", () => {
        const backward = new Set(qns(computeReachable(chainModel, [fileQn(deResultsKey)], { direction: "backward" })));
        expect(backward.has(aQn)).toBe(true);
        expect(backward.has(fileQn(countsKey))).toBe(true);
        expect(backward.has(bQn)).toBe(false);
        expect(backward.has(fileQn(heatmapKey))).toBe(false);

        const forward = new Set(qns(computeReachable(chainModel, [fileQn(deResultsKey)], { direction: "forward" })));
        expect(forward.has(bQn)).toBe(true);
        expect(forward.has(fileQn(heatmapKey))).toBe(true);
        expect(forward.has(aQn)).toBe(false);
    });

    test("restricted to generation/usage it reaches exactly the unbounded lineage scope", () => {
        const walk = computeLineage(chainModel, [fileQn(heatmapKey)], { direction: "backward" });
        const sub = computeReachable(chainModel, [fileQn(heatmapKey)], { direction: "backward", edgeKinds: ["generated", "used"] });
        expect(sub).toEqual({ nodes: walk.nodes, edges: walk.edges });
    });
});

describe("deriveLineageModel — tolerance", () => {
    // The dialect records input removal as the anonymous, timed lifecycle relation
    // wasInvalidatedBy(input, action, time) — SPEC.md.
    const removalJson = JSON.stringify({
        prefix: { inflexa: "https://inflexa.ai/prov#" },
        entity: { "inflexa:input-gone": { "prov:type": "inflexa:Input", "inflexa:path": "data/inputs/old.csv" } },
        activity: { "inflexa:action-a1-3": { "prov:type": "inflexa:RemoveInput" } },
        wasInvalidatedBy: {
            "_:id1": {
                "prov:entity": "inflexa:input-gone",
                "prov:activity": "inflexa:action-a1-3",
                "prov:time": "2023-11-14T22:13:19.500000+00:00",
            },
        },
    });

    test("an anonymous lifecycle relation gets a value-derived fallback id", () => {
        const derived = deriveLineageModel(removalJson)._unsafeUnwrap();
        expect(derived.edges).toEqual([
            {
                id: "invalidated:inflexa:input-gone->inflexa:action-a1-3",
                kind: "invalidated",
                from: "inflexa:input-gone",
                to: "inflexa:action-a1-3",
            },
        ]);
    });

    test("an identified invalidation keys by its dialect id", () => {
        const doc = parseProvJson(removalJson);
        const invalidated = doc["wasInvalidatedBy"] ?? {};
        doc["wasInvalidatedBy"] = { "inflexa:inv-1": invalidated["_:id1"] };
        const derived = deriveLineageModel(JSON.stringify(doc))._unsafeUnwrap();
        expect(derived.edges).toEqual([{ id: "inflexa:inv-1", kind: "invalidated", from: "inflexa:input-gone", to: "inflexa:action-a1-3" }]);
    });

    test("synthesizes minimal nodes for undeclared relation endpoints", () => {
        const doc = parseProvJson(removalJson);
        delete doc["entity"];
        delete doc["activity"];
        const derived = deriveLineageModel(JSON.stringify(doc))._unsafeUnwrap();
        expect(derived.nodes).toEqual([
            { kind: "input", qn: "inflexa:input-gone", label: "input-gone" },
            { kind: "activity", qn: "inflexa:action-a1-3", activity: "action", label: "action-a1-3" },
        ]);
    });

    test("an untyped report QName takes its kind from the prefix, the version prefix first", () => {
        // `report-` is a prefix of `report-version-`, thus the wider test must run second.
        const untyped = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            entity: { "inflexa:report-abc": {}, "inflexa:report-version-abc": {} },
        });
        const derived = deriveLineageModel(untyped)._unsafeUnwrap();
        const [reportNode, versionNode] = derived.nodes;
        expect(reportNode).toStrictEqual({ kind: "report", qn: "inflexa:report-abc", label: "report-abc" });
        expect(Object.keys(reportNode)).toEqual(["kind", "qn", "label"]);
        expect(versionNode).toStrictEqual({ kind: "report_version", qn: "inflexa:report-version-abc", label: "report-version-abc" });
        expect(Object.keys(versionNode)).toEqual(["kind", "qn", "label"]);
    });

    test("a label and a role with a language give their text", () => {
        const json = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            agent: { "inflexa:agent-1": { "prov:label": { $: "Ana", lang: "en" } } },
            used: { "inflexa:used-1": { "prov:activity": "inflexa:cmd-1", "prov:entity": "inflexa:file-1", "prov:role": { $: "script", lang: "en" } } },
        });
        const model = deriveLineageModel(json)._unsafeUnwrap();
        expect(nodeOf(model, "inflexa:agent-1")?.label).toBe("Ana");
        expect(edgeOf(model, "inflexa:used-1")?.role).toBe("script");
    });

    test("a statement kind outside the seven is skipped, not an error", () => {
        const doc = parseProvJson(removalJson);
        doc["agent"] = { "inflexa:agent-system": {}, "inflexa:agent-model-x": {} };
        doc["actedOnBehalfOf"] = {
            "inflexa:delegation-x-y": { "prov:delegate": "inflexa:agent-model-x", "prov:responsible": "inflexa:agent-system" },
        };
        const derived = deriveLineageModel(JSON.stringify(doc))._unsafeUnwrap();
        // The agents derive as nodes; the delegation contributes no edge.
        expect(derived.nodes.filter((n) => n.kind === "agent")).toHaveLength(2);
        expect(derived.edges.map((e) => e.kind)).toEqual(["invalidated"]);
    });
});

describe("findFileEntity", () => {
    const golden = deriveLineageModel(goldenJson)._unsafeUnwrap();

    test("matches a file entity by path + content hash", () => {
        expect(findFileEntity(golden, { path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb" })?.qn).toBe("inflexa:file-18bvqsvo19q9p");
        // A read input in the shared (path, hash) space matches too.
        expect(findFileEntity(golden, { path: "data/inputs/counts.csv", hash: "sha256:aaa" })?.qn).toBe("inflexa:file-2cl35k0tb4udj");
    });

    test("misses when the hash differs", () => {
        expect(findFileEntity(golden, { path: "runs/r1/s1/output/result.csv", hash: "sha256:other" })).toBeUndefined();
    });

    test("never matches a report or a version entity", () => {
        expect(golden.nodes.filter((n) => n.kind === "file").map((n) => n.qn)).not.toContain(reportQn);
        // A degenerate document, where the report entity also carries a `(path, hash)` pair: the node
        // kind, not the attribute set, is what holds a report out of the file identity space.
        const withFileAttributes = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            entity: {
                "inflexa:report-x": {
                    "prov:type": "inflexa:Report",
                    "inflexa:threadId": "t-1",
                    "inflexa:path": "reports/t-1/index.html",
                    "inflexa:hash": "sha256:aaa",
                },
            },
        });
        const derived = deriveLineageModel(withFileAttributes)._unsafeUnwrap();
        expect(findFileEntity(derived, { path: "reports/t-1/index.html", hash: "sha256:aaa" })).toBeUndefined();
    });
});

describe("deriveLineageModel — a thread-scoped file-tool call", () => {
    const noteKey = { path: "notes/summary.md", hash: "sha256:note1" };
    const callQn = `inflexa:call-${defaultProvDigest("t-chat|inv-note")}`;

    function callWriteDoc(m: ProvDocumentModel): ProvDocument {
        const doc = m.freshDocument({ analysisId: "a1" });
        applyProvEvent(m, doc, {
            type: "file_written",
            analysisId: "a1",
            actor: system,
            model,
            file: { ...noteKey, size: 20, producer: "file_tool" },
            generation: "call",
            call: { invocationId: "inv-note", tool: "write_file", threadId: "t-chat" },
        });
        return doc;
    }

    const derived = modelFrom(callWriteDoc(createProvDocumentModel()));

    test("the write derives a file node generated by a file_tool call activity", () => {
        expect(nodeOf(derived, fileQn(noteKey))).toMatchObject({ kind: "file", path: noteKey.path, hash: noteKey.hash, producer: "file_tool" });
        expect(nodeOf(derived, callQn)).toMatchObject({ kind: "activity", activity: "file_tool", tool: "write_file", invocationId: "inv-note" });
        const gen = derived.edges.find((e) => e.kind === "generated" && e.from === fileQn(noteKey));
        expect(gen?.to).toBe(callQn);
    });

    test("a legacy session-write action still classifies as a file_tool activity", () => {
        // The retired `session_file_written` arm minted `inflexa:action-…` activities typed
        // `inflexa:FileToolWrite` — stored documents keep them, and the type match still wins.
        const legacyJson = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            activity: { "inflexa:action-chat-1": { "prov:type": "inflexa:FileToolWrite", "inflexa:tool": "write_file" } },
            entity: { "inflexa:file-legacy": { "prov:type": "inflexa:File", "inflexa:path": "notes/old.md", "inflexa:hash": "sha256:old" } },
            wasGeneratedBy: { "inflexa:gen-legacy": { "prov:entity": "inflexa:file-legacy", "prov:activity": "inflexa:action-chat-1" } },
        });
        const legacy = deriveLineageModel(legacyJson)._unsafeUnwrap();
        expect(nodeOf(legacy, "inflexa:action-chat-1")).toMatchObject({ kind: "activity", activity: "file_tool", tool: "write_file" });
    });

    test("findFileEntity resolves the written file by path + hash", () => {
        expect(findFileEntity(derived, noteKey)?.qn).toBe(fileQn(noteKey));
    });
});

describe("computeLineage — a script run", () => {
    const deKey = { path: "runs/run-001/step-de/output/de.csv", hash: "sha256:de" };
    const derivedKey = { path: "conversation-sessions/t-1/derived/top.csv", hash: "sha256:top" };
    const doc = provModel.freshDocument({ analysisId: "a1" });
    applyProvEvent(provModel, doc, {
        type: "script_run",
        analysisId: "a1",
        actor: system,
        model,
        script: {
            invocationId: "toolu_9",
            threadId: "t-1",
            reads: [deKey],
            writes: [{ ...derivedKey, size: 5 }],
            tools: ["read_table", "write_derived"],
            ok: true,
        },
    });
    const walk = computeLineage(modelFrom(doc), [fileQn(derivedKey)], { direction: "backward" });
    const scriptQn = `inflexa:script-${defaultProvDigest("t-1|toolu_9")}`;

    test("walks a derived file back through its script to the table that the script read", () => {
        expect(qns(walk).sort()).toEqual([fileQn(derivedKey), scriptQn, fileQn(deKey)].sort());
        expect(hasEdge(walk.edges, "generated", fileQn(derivedKey), scriptQn)).toBe(true);
        expect(hasEdge(walk.edges, "used", scriptQn, fileQn(deKey))).toBe(true);
        expect(walk.nodes.find((node) => node.qn === scriptQn)).toMatchObject({ kind: "activity", activity: "script" });
    });
});

describe("computeLineage — a download", () => {
    const keyOf = (name: string): { path: string; hash: string } => ({ path: `/project/s1/downloads/GSE1/${name}`, hash: `sha256:${name}` });
    const sourceOf = (name: string): ProvDownloadSource => ({ kind: "geo", accession: "GSE1", url: `https://example.org/GSE1/${name}` });
    const labels = (walk: LineageModel): string[] => walk.nodes.map((n) => n.label);

    test("a walk from one file reaches the download and its own source, not the source of a sibling", () => {
        const doc = provModel.freshDocument({ analysisId: "a1" });
        applyProvEvent(provModel, doc, {
            type: "files_downloaded",
            analysisId: "a1",
            actor: system,
            model,
            download: {
                invocationId: "toolu_c",
                threadId: "t-1",
                files: ["a.txt", "b.txt"].map((name) => ({ ...keyOf(name), size: 1, source: sourceOf(name) })),
            },
        });
        const walk = computeLineage(modelFrom(doc), [fileQn(keyOf("a.txt"))], { direction: "backward" });

        expect(hasEdge(walk.edges, "generated", fileQn(keyOf("a.txt")), `inflexa:download-${defaultProvDigest("t-1|toolu_c")}`)).toBe(true);
        expect(labels(walk)).toContain("https://example.org/GSE1/a.txt");
        expect(labels(walk)).not.toContain("https://example.org/GSE1/b.txt");
        expect(qns(walk)).not.toContain("inflexa:analysis-a1");
    });

    test("a walk from a step reaches the source of a file that another analysis downloaded", () => {
        const doc = provModel.freshDocument({ analysisId: "a1" });
        applyProvEvent(provModel, doc, {
            type: "input_used",
            analysisId: "a1",
            actor: system,
            step: stepRef,
            input: { ...keyOf("a.txt"), source: "project", download: sourceOf("a.txt") },
        });
        const walk = computeLineage(modelFrom(doc), [`inflexa:step-${stepRef.runId}-${stepRef.stepId}`], { direction: "backward" });

        expect(labels(walk)).toContain("https://example.org/GSE1/a.txt");
    });
});

describe("the render of a template on a call activity", () => {
    const render = {
        template: "tpl-qc-eda@1.4.0",
        label: "QC",
        method: { id: "M-0001", label: "VST and PCA" },
        settings: [{ name: "alpha", value: 0.05, source: "plan", lines: [12, 40] }],
        overrides: [{ slot: "alpha", reason: "an exploratory screen" }],
        environmentMatch: "exact",
    };
    const renderCall: ProvCallRef = { invocationId: "call-render", tool: "run_template" };

    function renderedModel(template: ProvCallRef["template"]): LineageModel {
        const doc = provModel.freshDocument({ analysisId: "a1" });
        applyProvEvent(provModel, doc, {
            type: "file_written",
            analysisId: "a1",
            actor: system,
            model,
            file: fileRefOf({ path: "runs/run-001/step-de/work/qc.R", hash: "sha256:render" }, "file_tool"),
            generation: "call",
            call: { ...renderCall, template },
            step: stepRef,
        });
        return modelFrom(doc);
    }

    const callQn = `inflexa:call-${defaultProvDigest(`${stepRef.runId}|${stepRef.stepId}|${renderCall.invocationId}`)}`;

    test("gives the template, the settings with their lines, and the overrides of the render, with no snapshot for a source that has none", () => {
        const node = nodeOf(renderedModel(render), callQn);

        expect(node).toMatchObject({ kind: "activity", activity: "file_tool", tool: "run_template", template: render });
        expect(node).not.toHaveProperty(["template", "snapshot"]);
    });

    test("keeps the snapshot of a source that has releases", () => {
        expect(nodeOf(renderedModel({ ...render, snapshot: "sha256:71ac" }), callQn)).toHaveProperty(["template", "snapshot"], "sha256:71ac");
    });

    /** The nodes of the entry of a render, on a host that leaves these keys out. */
    function entryNodes(template: ProvCallRef["template"], leftOut: readonly TextKey[]): LineageModel["nodes"] {
        const event: ProvEvent = {
            type: "file_written",
            analysisId: "a1",
            actor: { kind: "system", label: "host", version: "1.0.0" },
            model: "vendor/model",
            generation: "call",
            call: { ...renderCall, template },
            file: { path: "a.R", hash: "sha256:01", size: 1, producer: "file_tool" },
        };
        const rules = Object.fromEntries(leftOut.map((key) => [key, () => "leave-out" as const]));
        const delta = applyProvEventDelta(provModel, event, { version: "1", decide: { ...keepAllTexts.decide, ...rules } })._unsafeUnwrap();
        return deriveLineageModel(JSON.stringify(delta))._unsafeUnwrap().nodes;
    }

    test("a filter that leaves the settings out is not a template with no settings", () => {
        expect(entryNodes(render, ["inflexa:templateSettings"]).find(({ kind }) => kind === "activity")).toMatchObject({
            template: { settings: [], overrides: render.overrides },
            leftOut: ["inflexa:templateSettings"],
        });
        for (const node of entryNodes(render, [])) expect(node).not.toHaveProperty("leftOut");
    });

    test("a filter that leaves the label out keeps the id of the template and each fact of the render", () => {
        const custom = { ...render, template: "custom/my-de@1", label: "DE of patient Maria", snapshot: "sha256:71ac" };
        const [node] = entryNodes(custom, ["inflexa:templateLabel"]).filter(({ kind }) => kind === "activity");

        const { label: _, ...others } = custom;
        expect(node).toHaveProperty("leftOut", ["inflexa:templateLabel"]);
        expect(node).toHaveProperty("template", others);
        expect(node).not.toHaveProperty(["template", "label"]);
    });

    test("the node of an analysis and of a source say which texts are left out", () => {
        const event: ProvEvent = {
            type: "input_used",
            analysisId: "a1",
            actor: { kind: "system", label: "host", version: "1.0.0" },
            step: { runId: "r1", stepId: "s1" },
            input: {
                path: "/project/p1/a.gz",
                identity: { version: "version:1" },
                source: "project",
                download: { kind: "url", url: "https://example.org/a.gz" },
            },
        };
        const leaveOut = (): "leave-out" => "leave-out";
        const decide = { ...keepAllTexts.decide, "inflexa:slug": leaveOut, "inflexa:url": leaveOut, "prov:label": leaveOut };
        const delta = applyProvEventDelta(provModel, event, { version: "1", decide }, { name: "Trial", slug: "trial" })._unsafeUnwrap();
        const leftOut = deriveLineageModel(JSON.stringify(delta))
            ._unsafeUnwrap()
            .nodes.flatMap((node) => ("leftOut" in node ? [[node.kind, node.label.replace(/-id-.*/, ""), node.leftOut]] : []));
        expect(leftOut).toEqual([
            ["analysis", "Trial", ["inflexa:slug"]],
            ["file", "source", ["inflexa:url", "prov:label"]],
        ]);
    });

    test("gives no template on a call that rendered nothing", () => {
        expect(nodeOf(renderedModel(undefined), callQn)).not.toHaveProperty("template");
    });

    test("keeps a custom template render with no method, snapshot, or environmentMatch", () => {
        const customRender: NonNullable<ProvCallRef["template"]> = {
            template: "custom/my-de@1",
            label: "My DE",
            settings: [{ name: "alpha", value: 0.05, source: "caller", lines: [3] }],
            overrides: [],
        };
        const node = nodeOf(renderedModel(customRender), callQn);

        expect(node).toMatchObject({ kind: "activity", activity: "file_tool", tool: "run_template", template: customRender });
        expect(node).not.toHaveProperty(["template", "method"]);
        expect(node).not.toHaveProperty(["template", "snapshot"]);
        expect(node).not.toHaveProperty(["template", "environmentMatch"]);
    });
});

describe("a file with an identity", () => {
    const identity = { analysisId: "a1", runId: "r1" };
    const path = "runs/r1/s1/output/x.csv";
    const earlier = {
        path,
        hash: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
        identity: { ...identity, version: "sha256:0000000000000000000000000000000000000000000000000000000000000001" },
    } as const;
    const last = { path, hash: "sha256:0000000000000000000000000000000000000000000000000000000000000002", identity };
    const reference = { path: "/project/p1/genes.gtf", identity: { version: "version:7" } } as const;
    const by = { analysisId: "a1", actor: system };
    const doc = provModel.freshDocument({ analysisId: "a1" });
    for (const file of [earlier, last]) {
        applyProvEvent(provModel, doc, {
            type: "file_written",
            ...by,
            model,
            generation: "step",
            step: stepRef,
            file: { ...file, size: 1, producer: "command" },
        });
    }
    applyProvEvent(provModel, doc, {
        type: "file_read",
        ...by,
        model,
        call: { invocationId: "call-read", tool: "read_file", threadId: "t1" },
        input: { ...reference, source: "project" },
    });
    const lineage = modelFrom(doc);

    test("a key finds its file by the identity, and a key with a hash finds it by the hash", () => {
        const qnOf = (key: Parameters<typeof findFileEntity>[1]): string | undefined => findFileEntity(lineage, key)?.qn;

        // The first entity of the path is the earlier version, thus the path alone does not select the file.
        expect(qnOf({ path, identity })).toBe(provModel.fileQName(last));
        expect(qnOf({ path, identity: earlier.identity })).toBe(provModel.fileQName(earlier));
        expect(qnOf(reference)).toBe(provModel.fileQName(reference));
        expect(qnOf({ path, hash: "sha256:0000000000000000000000000000000000000000000000000000000000000002" })).toBe(provModel.fileQName(last));
        expect(qnOf({ path, identity: { analysisId: "a2" } })).toBeUndefined();
        expect(qnOf({ path: "runs/r1/s1/output/y.csv", identity })).toBeUndefined();
        expect(qnOf({ path: reference.path, identity: { version: "version:8" } })).toBeUndefined();
    });

    test("the node has the members of the identity", () => {
        expect(findFileEntity(lineage, earlier)).toMatchObject({
            identity: earlier.identity,
            hash: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
        });
        expect(findFileEntity(lineage, reference)).toStrictEqual({
            kind: "file",
            qn: provModel.fileQName(reference),
            label: reference.path,
            path: reference.path,
            source: "project",
            identity: reference.identity,
        });
    });

    test("an identity finds no file that a hash names, and a source of a download has no identity", () => {
        const mixed = provModel.freshDocument({ analysisId: "a1" });
        const stored = { path, hash: "version:1", analysisId: "a1", source: "artifact" } as const;
        applyProvEvent(provModel, mixed, {
            type: "input_used",
            ...by,
            step: stepRef,
            input: { ...stored, download: { kind: "dataset", name: "genes", version: "2026-01", url: "https://example.org/x" } },
        });
        const stale = modelFrom(mixed);

        expect(findFileEntity(stale, { path, identity: { analysisId: "a1" } })).toBeUndefined();
        expect(findFileEntity(stale, { path, hash: "version:1" })?.qn).toBe(provModel.fileQName({ path, hash: "version:1" }));
        for (const node of stale.nodes) expect(node).not.toHaveProperty("identity");
    });

    test("a call that read a file is a file-tool activity, and a walk goes from the file to the call", () => {
        const callQn = `inflexa:call-${defaultProvDigest("t1|call-read")}`;
        expect(nodeOf(lineage, callQn)).toMatchObject({ activity: "file_tool", tool: "read_file" });
        expect(qns(computeLineage(lineage, [provModel.fileQName(reference)], { direction: "forward" }))).toContain(callQn);
    });

    test("the edge to the script of a command and of a script run has the role, and each other edge has none", () => {
        const [script, data] = ["scripts/de.R", "output/x.csv"].map((name) => ({ path: `runs/r1/s1/${name}`, hash: last.hash, identity, size: 1 }) as const);
        const ran = provModel.freshDocument({ analysisId: "a1" });
        const reads = [script, data].map((file) => ({ ...file, source: "artifact" }) as const);
        applyProvEvent(provModel, ran, {
            type: "command_executed",
            ...by,
            model,
            step: stepRef,
            command: {
                kind: "command",
                callKey: "1".repeat(64),
                command: "Rscript de.R",
                exitCode: 0,
                scriptPath: script.path,
                outputs: [last],
                inputs: reads,
            },
        });
        applyProvEvent(provModel, ran, {
            type: "script_run",
            ...by,
            model,
            script: { callKey: "2".repeat(64), invocationId: "c1", script, reads: [reads[1]], writes: [], tools: [], ok: true },
        });
        const { edges } = modelFrom(ran);
        const roles = edges.filter(({ role }) => role !== undefined).map(({ kind, to, role }) => [kind, to, role]);

        const toScript = ["used", provModel.fileQName(script), "script"];
        expect(roles).toEqual([toScript, toScript]);
        expect(edges.filter(({ to }) => to === provModel.fileQName(data)).map((edge) => Object.keys(edge))).toEqual([
            ["id", "kind", "from", "to"],
            ["id", "kind", "from", "to"],
        ]);
    });

    test.each<[string, ProvCommandRef["programs"], LineageActivityNode["programs"]]>([
        ["a pipe", ["sh", "samtools", "samtools"], ["samtools", "sh"]],
        ["one program", ["Rscript"], ["Rscript"]],
        ["two programs with the names of the two statuses", ["unknown", "none"], ["none", "unknown"]],
        ["a program with the name `unknown`, beside another one", ["unknown", "sh"], ["sh", "unknown"]],
        ["no program", [], []],
        ["a host that did not see them", "unknown", "unknown"],
        ["a recorder that does not ask", undefined, undefined],
    ])("the programs of a command: %s", (_name, programs, expected) => {
        const ran = provModel.freshDocument({ analysisId: "a1" });
        applyProvEvent(provModel, ran, {
            type: "command_executed",
            ...by,
            model,
            step: stepRef,
            command: { kind: "command", command: "x", exitCode: 0, programs, outputs: [last], inputs: [] },
        });
        const commands = modelFrom(ran).nodes.filter((node) => node.kind === "activity" && node.activity === "command");
        const node: LineageActivityNode = {
            kind: "activity",
            qn: provModel.commandQName(stepRef, [last]),
            activity: "command",
            label: "x",
            command: "x",
            exitCode: 0,
        };
        expect(commands).toStrictEqual([expected === undefined ? node : { ...node, programs: expected }]);
    });

    test("a walk from a file that two calls wrote reaches the two calls", () => {
        const two = provModel.freshDocument({ analysisId: "a1" });
        for (const callKey of ["1".repeat(64), "2".repeat(64)]) {
            applyProvEvent(provModel, two, {
                type: "file_written",
                ...by,
                model,
                generation: "call",
                call: { callKey, invocationId: "call-1", tool: "write_file", threadId: "t1" },
                file: { ...last, size: 1, producer: "file_tool" },
            });
        }
        const reached = qns(computeLineage(modelFrom(two), [provModel.fileQName(last)], { direction: "backward" }));
        expect(reached.filter((qn) => qn.startsWith("inflexa:call-"))).toHaveLength(2);
    });
});
