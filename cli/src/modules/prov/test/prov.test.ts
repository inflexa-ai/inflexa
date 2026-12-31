import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUIDv7 } from "bun";
import { ProvDocument } from "@inflexa-ai/tsprov";
import { z } from "zod";

import { env } from "../../../lib/env.ts";

import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { db } from "../../../db/primary.ts";
import { insertAnchor } from "../../../db/primary_mutation.ts";
import { getAnalysisProvenance } from "../../../db/primary_query.ts";
import { Bus } from "../../../lib/bus.ts";
import { unknownRecordSchema } from "../../../lib/json_record.ts";
import { asStr256 } from "../../../lib/types.ts";
import type { Analysis } from "../../../types/analysis.ts";
import type {
    ProvActor,
    ProvModelId,
    ProvRunRef,
    ProvRunOutcome,
    ProvStepRef,
    ProvStepOutcome,
    ProvUsedInputRef,
    ProvFileRef,
    ProvFileKey,
    ProvCallRef,
    ProvCommandRef,
} from "../../../types/prov.ts";
import {
    attestationSchema,
    auditProvPhi,
    computeChainHash,
    computePayloadDigest,
    verifyHexDigest,
    verifyProvenance,
    verifyPayload,
} from "@inflexa-ai/prov-kernel";
import { createProvenanceSeam } from "../../harness/prov_bridge.ts";
import { provModel, serializeProvenance } from "../document.ts";
import { updateAnalysisProvenance } from "../../../db/primary_mutation.ts";
import { createAnalysis } from "../../analysis/analysis.ts";
import { exportAnalysisProvenance } from "../export.ts";
import {
    currentUserActor,
    initProvenanceRecording,
    flushProvenanceAsync,
    isProvenanceStored,
    resetProvenanceRecorderForTests,
    resolveAnalysisForProv,
} from "../prov.ts";
import { getAnalysisIntegrity } from "../../../db/primary_query.ts";
import { resetSigningForTests, loadOrGenerateKeypair } from "../signing.ts";
import { verifyAnalysisIntegrity } from "../verify.ts";
import { present } from "../../../lib/present.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { captureLog } from "../../../test_support/log_capture.ts";
import { countOccurrences, literalWithHoles, WORD, WORD_DASH } from "../../../test_support/text_shapes.ts";
import {
    appendCommandExecuted,
    appendCreation,
    appendFileWritten,
    appendInputUsed,
    appendRunCompleted,
    appendRunStarted,
    appendStepCompleted,
    freshDocument,
} from "../../../test_support/prov_events.ts";

/** The parts of a serialized PROV-JSON document that these tests read. A read of any other part is a type error. */
const provJsonSchema = z.object({
    activity: z
        .record(
            z.string(),
            z.looseObject({ "prov:startTime": z.string().optional(), "prov:endTime": z.string().optional(), "inflexa:status": z.string().optional() }),
        )
        .optional(),
    entity: z.record(z.string(), unknownRecordSchema).optional(),
});

const { fileQName, commandQName, modelAgentQName } = provModel;

const analysis: Analysis = {
    id: "a1",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    name: asStr256("My Analysis"),
    slug: "my-analysis",
    anchorId: "anchor1",
    projectId: "p1",
};

// A user as an earlier version recorded one: the email, with `_` for each character that a QName cannot have, is the key.
const user: ProvActor = { kind: "user", id: "alice_example_org" };
const system: ProvActor = { kind: "system", label: "inflexa cli", version: "0.0.1", commit: "abc1234" };
const anon: ProvActor = { kind: "anonymous" };
// The model that drove every model-driven fixture below — the vendor-qualified {provider}/{model}
// name the emitters compose from the boot-resolved id.
const model: ProvModelId = "anthropic/claude-sonnet-4-5";

// Execution-level fixtures: one run, one step within it, one file written by that step. The step
// QName is `inflexa:step-run-001-step-de`; the file QName is a `(path, hash)` content hash. The ms
// timestamps are chosen so `new Date(ms).toISOString()` is asserted verbatim below — proving the
// builders convert the PAYLOAD ms, never a wall clock.
const runRef: ProvRunRef = { runId: "run-001", planSummary: "Profile the dataset", startedAtMs: 1_700_000_000_000 };
const runOutcome: ProvRunOutcome = { runId: "run-001", status: "partial", completedAtMs: 1_700_000_004_200, durationMs: 4200 };
const stepRef: ProvStepRef = { runId: "run-001", stepId: "step-de" };
const stepOutcome: ProvStepOutcome = { runId: "run-001", stepId: "step-de", status: "completed", completedAtMs: 1_700_000_001_500, durationMs: 1500 };
// A prior-run read of run-001/step-de's output — SAME (path, hash) as fileRef, so it keys onto the
// exact file QName that file's `appendFileWritten` generates (the cross-run derivation chain).
const priorInput: ProvUsedInputRef = { path: "runs/run-001/step-de/output/results.csv", hash: "abcdef1234567890", source: "artifact", fileId: "file-42" };
const fileRef: ProvFileRef = { path: "runs/run-001/step-de/output/results.csv", hash: "abcdef1234567890", size: 1024, producer: "command" };

// Command-execution fixtures, all within step-de of run-001. Command A (`Rscript scripts/de.R`) writes
// `de_results.csv`; command B (`python plot.py`) reads that SAME (path, hash) at command scope with
// `source: "own"` and writes `heatmap.png` — the intra-step derivation chain. The file-tool
// group writes `scripts/de.R`. A's `scriptPath` deliberately resolves to NEITHER its outputs nor its
// inputs (so its script edge is skipped — the unkeyable-entity guard).
const deResultsKey: ProvFileKey = { path: "runs/run-001/step-de/output/de_results.csv", hash: "hashDe0001" };
const heatmapKey: ProvFileKey = { path: "runs/run-001/step-de/figures/heatmap.png", hash: "hashHeat01" };
const cmdRunDe: ProvCommandRef = {
    kind: "command",
    command: "Rscript scripts/de.R",
    args: ["--fdr", "0.05"],
    exitCode: 0,
    durationMs: 1200,
    scriptPath: "scripts/de.R",
    outputs: [deResultsKey],
    inputs: [{ path: "data/inputs/counts.csv", hash: "hashCount1", source: "input", fileId: "file-1" }],
};
const cmdPlotHeatmap: ProvCommandRef = {
    kind: "command",
    command: "python plot.py",
    exitCode: 0,
    outputs: [heatmapKey],
    inputs: [{ path: deResultsKey.path, hash: deResultsKey.hash, source: "own" }],
};
const scriptKey: ProvFileKey = { path: "runs/run-001/step-de/scripts/de.R", hash: "hashScr001" };
// The file-tool call that wrote the script — the kernel mints the deterministic call activity from it.
const scriptWriteCall: ProvCallRef = { invocationId: "call-script", tool: "write_file" };
// The ProvFileRef forms the produced-file `prov.file_written` events carry (generation "command").
const deResultsFileRef: ProvFileRef = { ...deResultsKey, size: 2048, producer: "command" };
const heatmapFileRef: ProvFileRef = { ...heatmapKey, size: 4096, producer: "command" };
const scriptFileRef: ProvFileRef = { ...scriptKey, size: 512, producer: "file_tool" };
// A leaf file: no producer record upstream, so its `prov.file_written` carries generation "step".
const leafFileRef: ProvFileRef = { path: "runs/run-001/step-de/output/leaf.txt", hash: "hashLeaf01", size: 24, producer: "command" };

describe("PROV document building", () => {
    test("appends each action's PROV records", () => {
        const doc = freshDocument(analysis);
        appendCreation(doc, "a1", system);
        appendInputUsed(doc, "a1", user, stepRef, priorInput);
        appendInputUsed(doc, "a1", anon, stepRef, priorInput);
        const provn = doc.unified().serialize("provn");

        expect(provn).toContain("entity(inflexa:analysis-a1");
        expect(provn).toContain("agent(inflexa:agent-system");
        expect(provn).toContain("agent(inflexa:agent-user-alice_example_org");
        expect(provn).toContain("agent(inflexa:agent-anonymous");
        expect(provn).toContain("0.0.1"); // system agent's version
        expect(provn).toContain("abc1234"); // system agent's source commit (inflexa:commit)
        expect(provn).toContain("wasGeneratedBy(inflexa:analysis-a1, inflexa:action-");
    });

    test("unified() collapses an agent re-declared across actions (the B decision)", () => {
        const doc = freshDocument(analysis);
        appendCreation(doc, "a1", user);
        appendInputUsed(doc, "a1", user, stepRef, priorInput);
        const agents = doc
            .unified()
            .getRecords()
            .map((r) => r.identifier?.toString() ?? "")
            .filter((id) => id === "inflexa:agent-user-alice_example_org");
        expect(agents.length).toBe(1);
    });

    test("round-trips losslessly through PROV-JSON (deserialize is the reload path)", () => {
        const doc = freshDocument(analysis);
        appendCreation(doc, "a1", system);
        const unified = doc.unified();
        const parsed = ProvDocument.deserialize(unified.serialize("json"), "json");
        expect(unified.equals(parsed)).toBe(true);
    });
});

describe("PROV execution builders (appendRunStarted / appendRunCompleted / appendStepCompleted / appendFileWritten)", () => {
    test("appendRunStarted records a run activity associated with the agent and using the analysis", () => {
        const doc = freshDocument(analysis);
        appendRunStarted(doc, "a1", system, runRef);
        const provn = doc.unified().serialize("provn");

        expect(provn).toContain("activity(inflexa:run-run-001");
        expect(provn).toContain("inflexa:Run");
        expect(provn).toContain("Profile the dataset");
        // Relations now carry deterministic ids: PROV-N renders `keyword(id; endpoints…)`.
        expect(provn).toContain("wasAssociatedWith(inflexa:assoc-run-run-001-");
        expect(provn).toContain("used(inflexa:used-run-run-001; inflexa:run-run-001, inflexa:analysis-a1");
        // The run must NOT re-generate the analysis — appendCreation owns the single generation.
        expect(provn).not.toContain("wasGeneratedBy(inflexa:analysis-a1");
    });

    test("appendStepCompleted records a step activity informed by its run, carrying its settlement status", () => {
        const doc = freshDocument(analysis);
        appendRunStarted(doc, "a1", system, runRef);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        const provn = doc.unified().serialize("provn");

        expect(provn).toContain("activity(inflexa:step-run-001-step-de");
        expect(provn).toContain("inflexa:Step");
        // The step activity carries its terminal settlement status.
        expect(provn).toContain("inflexa:status");
        expect(provn).toContain("completed");
        expect(provn).toContain("wasInformedBy(inflexa:informed-run-001-step-de; inflexa:step-run-001-step-de, inflexa:run-run-001");
        expect(provn).toContain("wasAssociatedWith(inflexa:assoc-step-run-001-step-de-");
    });

    test("appendFileWritten records a file entity generated by its step and derived from the analysis", () => {
        const doc = freshDocument(analysis);
        appendRunStarted(doc, "a1", system, runRef);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendFileWritten(doc, "a1", system, model, fileRef, stepRef, "step");
        const provn = doc.unified().serialize("provn");

        expect(provn).toContain("inflexa:File");
        expect(provn).toContain("results.csv");
        expect(provn).toContain("abcdef1234567890");
        // The file is generated by the STEP ACTIVITY — valid only because the step is an activity, not
        // an entity. Each file relation is identified (`keyword(id; endpoints…)`), the id reusing the
        // file QName's `(path, hash)` digest so it stays tied to the entity it edges.
        expect(provn).toMatch(literalWithHoles`wasGeneratedBy(inflexa:gen-${WORD}; inflexa:file-${WORD}, inflexa:step-run-001-step-de`);
        // The attribution id carries the agent digest as a second hyphen-separated segment.
        expect(provn).toMatch(literalWithHoles`wasAttributedTo(inflexa:attr-${WORD_DASH}; inflexa:file-`);
        expect(provn).toMatch(literalWithHoles`wasDerivedFrom(inflexa:deriv-${WORD}; inflexa:file-${WORD}, inflexa:analysis-a1`);
    });

    // THE GATE: tsprov's unified() must merge the two split activity(runQn, …)
    // records — start-time and end-time — into ONE activity, never leaving a same-QName entity. If
    // this ever fails, appendRunCompleted's re-declaration strategy is invalid and the
    // fallback (record completion without re-declaring the run) is needed.
    test("run start + completion merge into exactly one run activity with both times and status", () => {
        const doc = freshDocument(analysis);
        appendRunStarted(doc, "a1", system, runRef);
        appendRunCompleted(doc, "a1", system, runOutcome);
        const unified = doc.unified();

        // PROV-N: the run QName is declared exactly once as an activity, and never as an entity.
        const provn = unified.serialize("provn");
        const runActivityCount = countOccurrences(provn, "activity(inflexa:run-run-001,") + countOccurrences(provn, "activity(inflexa:run-run-001)");
        expect(runActivityCount).toBe(1);
        expect(provn).not.toContain("entity(inflexa:run-run-001");

        // PROV-JSON structure: one entry under `activity` for the run QName, none under `entity`,
        // and the merged record carries the start time, end time, and outcome status together.
        const json = parsedJson(unified.serialize("json"), provJsonSchema);
        const runQn = "inflexa:run-run-001";
        expect(Object.keys(json.activity ?? {})).toContain(runQn);
        expect(Object.keys(json.entity ?? {})).not.toContain(runQn);
        const runActivity = json.activity?.[runQn];
        expect(runActivity?.["prov:startTime"]).toBeDefined();
        expect(runActivity?.["prov:endTime"]).toBeDefined();
        expect(runActivity?.["inflexa:status"]).toBe("partial");
    });

    // Formal times come ONLY from the payload ms, never the append-time wall clock. Asserting the
    // EXACT ISO strings is the proof — a wall-clock read would produce today's date, not these.
    test("run and step formal times equal the ISO of the payload ms — no wall-clock read", () => {
        const doc = freshDocument(analysis);
        appendRunStarted(doc, "a1", system, runRef);
        appendRunCompleted(doc, "a1", system, runOutcome);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        const json = parsedJson(doc.unified().serialize("json"), provJsonSchema);
        const run = json.activity?.["inflexa:run-run-001"];
        // tsprov normalizes the ISO offset (`+00:00` vs `Z`), so compare on the second-precision prefix
        // Date.parse round-trips identically — the point is the VALUE is the payload's, not `Date.now()`.
        expect(Date.parse(present(present(run)["prov:startTime"]))).toBe(runRef.startedAtMs);
        expect(Date.parse(present(present(run)["prov:endTime"]))).toBe(runOutcome.completedAtMs);
        const step = json.activity?.["inflexa:step-run-001-step-de"];
        expect(Date.parse(present(present(step)["prov:endTime"]))).toBe(stepOutcome.completedAtMs);
        expect(present(step)["inflexa:status"]).toBe("completed");
    });

    // A prior-run read keyed by `(path, hash)` resolves to the SAME entity the producing file
    // generated — so the cross-run derivation chain (producing step → file → reading step) falls out
    // of `unified()` with no extra modeling. This is the load-bearing merge the recorder rests on.
    test("a prior-run read chains to its producing step: one entity generated by run-001 and used by the reader", () => {
        const doc = freshDocument(analysis);
        // Run 1 produces the file.
        appendRunStarted(doc, "a1", system, runRef);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendFileWritten(doc, "a1", system, model, fileRef, stepRef, "step");
        // A later run's step reads it back with source "artifact" — same (path, hash) as fileRef.
        const readerStep: ProvStepRef = { runId: "run-002", stepId: "step-model" };
        appendStepCompleted(doc, "a1", system, { runId: "run-002", stepId: "step-model", status: "completed", completedAtMs: 1_700_000_050_000 }, model);
        appendInputUsed(doc, "a1", system, readerStep, priorInput);

        const unified = doc.unified();
        const fQn = fileQName(fileRef);
        // The input read's QName equals the produced file's QName — the merge key.
        expect(fileQName(priorInput)).toBe(fQn);
        // Exactly ONE entity under that shared QName after unify.
        const ids = unified.getRecords().map((r) => r.identifier?.toString() ?? "");
        expect(ids.filter((id) => id === fQn).length).toBe(1);

        // The one entity is generated by run-001's step AND used by run-002's step.
        const provn = unified.serialize("provn");
        expect(provn).toMatch(literalWithHoles`wasGeneratedBy(inflexa:gen-${WORD}; inflexa:file-${WORD}, inflexa:step-run-001-step-de`);
        expect(provn).toMatch(literalWithHoles`used(inflexa:used-input-run-002-step-model-${WORD}; inflexa:step-run-002-step-model, inflexa:file-`);
    });

    test("execution records round-trip losslessly through PROV-JSON", () => {
        const doc = freshDocument(analysis);
        appendCreation(doc, "a1", system);
        appendRunStarted(doc, "a1", system, runRef);
        appendRunCompleted(doc, "a1", system, runOutcome);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendFileWritten(doc, "a1", system, model, fileRef, stepRef, "step");
        appendInputUsed(doc, "a1", system, stepRef, priorInput);
        const unified = doc.unified();
        const parsed = ProvDocument.deserialize(unified.serialize("json"), "json");
        expect(unified.equals(parsed)).toBe(true);
    });

    // Replay idempotency: DBOS re-executes the workflow body on recovery, re-emitting identical
    // events. Deterministic QNames collapse ELEMENTS to one record per QName under unified(); the
    // relations' deterministic ids must likewise collapse to one record per id (an anonymous relation
    // would instead duplicate, since unified() dedups by identifier only).
    test("duplicate emission dedups activities and relations by deterministic identifier under unified()", () => {
        const doc = freshDocument(analysis);
        appendRunStarted(doc, "a1", system, runRef);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendFileWritten(doc, "a1", system, model, fileRef, stepRef, "step");
        // Re-apply the same events, as body re-execution on recovery would.
        appendRunStarted(doc, "a1", system, runRef);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendFileWritten(doc, "a1", system, model, fileRef, stepRef, "step");

        const unified = doc.unified();
        const ids = unified.getRecords().map((r) => r.identifier?.toString() ?? "");
        expect(ids.filter((id) => id === "inflexa:run-run-001").length).toBe(1);
        expect(ids.filter((id) => id === "inflexa:step-run-001-step-de").length).toBe(1);

        // Relations do not duplicate: each relation keyword appears exactly its single-emission count
        // (one apiece, except the three `wasAssociatedWith` edges — the run's and the step's agent,
        // plus the step's model agent).
        const provn = unified.serialize("provn");
        const occurrences = (needle: string): number => provn.split(needle).length - 1;
        expect(occurrences("used(")).toBe(1);
        expect(occurrences("wasInformedBy(")).toBe(1);
        expect(occurrences("wasGeneratedBy(")).toBe(1);
        expect(occurrences("wasAssociatedWith(")).toBe(3);
        expect(occurrences("actedOnBehalfOf(")).toBe(1);
        expect(occurrences("wasAttributedTo(")).toBe(1);
        expect(occurrences("wasDerivedFrom(")).toBe(1);
    });

    // The input `used` edge and its entity must dedup on re-emission exactly like the file relations —
    // the used-input relation id is deterministic over its endpoint tuple, so a replay merges it.
    test("duplicate emission of an input read dedups the input entity and its used edge", () => {
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendInputUsed(doc, "a1", system, stepRef, priorInput);
        // Re-apply, as body re-execution on recovery would.
        appendInputUsed(doc, "a1", system, stepRef, priorInput);

        const unified = doc.unified();
        const ids = unified.getRecords().map((r) => r.identifier?.toString() ?? "");
        // One entity under the input's file QName, and one used-input relation record.
        expect(ids.filter((id) => id === fileQName(priorInput)).length).toBe(1);
        expect(ids.filter((id) => id.startsWith("inflexa:used-input-")).length).toBe(1);
    });
});

describe("PROV command builders (appendCommandExecuted + generation move)", () => {
    test("the command variant records an inflexa:Command activity with its facts, informed by step, associated with agent", () => {
        const doc = freshDocument(analysis);
        appendRunStarted(doc, "a1", system, runRef);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendCommandExecuted(doc, "a1", system, stepRef, cmdRunDe, model);
        const provn = doc.unified().serialize("provn");

        expect(provn).toContain("activity(inflexa:cmd-run-001-step-de-");
        expect(provn).toContain("inflexa:Command");
        expect(provn).toContain("Rscript scripts/de.R"); // inflexa:command
        expect(provn).toContain("--fdr 0.05"); // inflexa:args, joined into one string
        expect(provn).toContain("inflexa:exitCode");
        expect(provn).toContain("inflexa:durationMs");
        // The command activity is informed by ITS STEP (not the run) and associated with the agent.
        expect(provn).toMatch(
            literalWithHoles`wasInformedBy(inflexa:informed-cmd-run-001-step-de-${WORD}; inflexa:cmd-run-001-step-de-${WORD}, inflexa:step-run-001-step-de`,
        );
        expect(provn).toContain("wasAssociatedWith(inflexa:assoc-cmd-run-001-step-de-");
        // Exactly one COMMAND-scoped used edge — the single data input. The unresolvable `scriptPath`
        // ("scripts/de.R" matches no output/input) draws NO edge, proving the unkeyable-entity guard
        // skips it. (Scoped to `used-cmd-` so the run→analysis `used` edge from appendRunStarted is excluded.)
        expect(countOccurrences(provn, "used(inflexa:used-cmd-")).toBe(1);
        expect(provn).toMatch(literalWithHoles`used(inflexa:used-cmd-run-001-step-de-${WORD_DASH}; inflexa:cmd-run-001-step-de-${WORD}, inflexa:file-`);
    });

    test("a call-generation write records an inflexa:FileToolWrite call activity with the tool and no inputs", () => {
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendFileWritten(doc, "a1", system, model, scriptFileRef, stepRef, "call", scriptWriteCall);
        const provn = doc.unified().serialize("provn");

        expect(provn).toContain("inflexa:FileToolWrite");
        expect(provn).toContain("write_file"); // inflexa:tool
        expect(provn).toContain("call-script"); // inflexa:invocationId
        expect(provn).not.toContain("inflexa:Command"); // no pseudo-command exists for a file-tool write
        // It generates its output but reads nothing — a file-tool write is agent-authored content.
        expect(provn).toMatch(literalWithHoles`wasGeneratedBy(inflexa:gen-${WORD}; inflexa:file-${WORD}, inflexa:call-`);
        expect(provn).not.toContain("used(");
        // A step-scoped call is informed by its step.
        expect(provn).toMatch(literalWithHoles`wasInformedBy(inflexa:informed-call-${WORD}; inflexa:call-${WORD}, inflexa:step-run-001-step-de`);
    });

    // The intra-step chain scenario: A writes de_results, B reads it (source "step") and writes
    // heatmap. After unify: ONE de_results entity, generated by A's activity, used by B's activity.
    test("intra-step chain: de_results is generated by command A and used by command B; heatmap by B", () => {
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendCommandExecuted(doc, "a1", system, stepRef, cmdRunDe, model);
        appendCommandExecuted(doc, "a1", system, stepRef, cmdPlotHeatmap, model);
        // The produced-file entities are declared by their file_written events (generation "command").
        appendFileWritten(doc, "a1", system, model, deResultsFileRef, undefined, "command");
        appendFileWritten(doc, "a1", system, model, heatmapFileRef, undefined, "command");

        const unified = doc.unified();
        const deQn = fileQName(deResultsKey);
        const aQn = commandQName(stepRef, cmdRunDe.outputs);
        const bQn = commandQName(stepRef, cmdPlotHeatmap.outputs);
        // The read's QName equals the produced file's QName — the shared entity the chain walks through.
        expect(fileQName(present(cmdPlotHeatmap.inputs[0]))).toBe(deQn);
        // Exactly ONE entity under that QName after unify.
        expect(unified.getRecords().filter((r) => (r.identifier?.toString() ?? "") === deQn).length).toBe(1);

        const provn = unified.serialize("provn");
        // de_results generated by A (wasGeneratedBy(id; entity, activity)) and used by B (used(id; activity, entity)).
        expect(provn).toContain(`${deQn}, ${aQn}`);
        expect(provn).toContain(`${bQn}, ${deQn}`);
        // heatmap is generated by B.
        expect(provn).toContain(`${fileQName(heatmapKey)}, ${bQn}`);
    });

    // Exactly one generation edge per file — a produced file's sole generation is its
    // command activity; a leaf file's sole generation is the step activity; no entity carries two.
    test("exactly one generation edge per file: produced → command, leaf → step, never both", () => {
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        // Produced file: its command owns the generation; the file event (generation "command") skips its edge.
        appendCommandExecuted(doc, "a1", system, stepRef, cmdRunDe, model);
        appendFileWritten(doc, "a1", system, model, deResultsFileRef, undefined, "command");
        // Leaf file: no command; the step-level generation is the fallback.
        appendFileWritten(doc, "a1", system, model, leafFileRef, stepRef, "step");

        const provn = doc.unified().serialize("provn");
        // Two generation edges total, one per file — no file accrued a second.
        expect(countOccurrences(provn, "wasGeneratedBy(")).toBe(2);
        // The produced file is generated by a command activity, NOT the step.
        const producedQn = fileQName(deResultsKey);
        expect(provn).toContain(`${producedQn}, inflexa:cmd-run-001-step-de-`);
        expect(provn).not.toContain(`${producedQn}, inflexa:step-run-001-step-de`);
        // The leaf file is generated by the step activity.
        expect(provn).toContain(`${fileQName(leafFileRef)}, inflexa:step-run-001-step-de`);
    });

    test("a scriptPath matching a command input resolves to that entity and its used edge dedups with the input", () => {
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        // The script IS one of the command's inputs (an intra-step read of a script a file-tool wrote).
        const scriptPath = "runs/run-001/step-de/scripts/de.R";
        const withScript: ProvCommandRef = {
            kind: "command",
            command: "Rscript scripts/de.R",
            exitCode: 0,
            scriptPath,
            outputs: [{ path: "runs/run-001/step-de/output/x.csv", hash: "hashX00001" }],
            inputs: [{ path: scriptPath, hash: "hashScr001", source: "own" }],
        };
        appendCommandExecuted(doc, "a1", system, stepRef, withScript, model);
        const provn = doc.unified().serialize("provn");
        // Both the input loop and the script resolution address the same entity with the same used id,
        // so after unify there is exactly ONE used edge — the command reads the script once.
        expect(countOccurrences(provn, "used(")).toBe(1);
        expect(provn).toContain(fileQName({ path: scriptPath, hash: "hashScr001" }));
    });

    test("an unresolvable scriptPath is recorded as inflexa:unresolvedScript, minting no entity and no used edge", () => {
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        // cmdRunDe's scriptPath "scripts/de.R" matches neither its output (de_results.csv) nor its
        // input (counts.csv) — the unkeyable-script case the recorder must now surface, not drop.
        appendCommandExecuted(doc, "a1", system, stepRef, cmdRunDe, model);
        const unified = doc.unified();
        const cmdQn = commandQName(stepRef, cmdRunDe.outputs);
        const json = parsedJson(unified.serialize("json"), provJsonSchema);

        // The lost attribution rides the command activity as a deterministic attribute.
        expect(json.activity?.[cmdQn]?.["inflexa:unresolvedScript"]).toBe("scripts/de.R");
        // No entity was minted for the unresolvable path (it has no (path, hash) key)...
        const entityPaths = Object.values(json.entity ?? {}).map((e) => e["inflexa:path"]);
        expect(entityPaths).not.toContain("scripts/de.R");
        // ...and no script used edge was drawn — only the single data input's used edge stands.
        const provn = unified.serialize("provn");
        expect(countOccurrences(provn, "used(inflexa:used-cmd-")).toBe(1);
    });

    test("a resolvable scriptPath draws its used edge and stamps NO unresolvedScript attribute", () => {
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        // The script IS one of the command's inputs, so it resolves to that entity — the unchanged path.
        const scriptPath = "runs/run-001/step-de/scripts/de.R";
        const withScript: ProvCommandRef = {
            kind: "command",
            command: "Rscript scripts/de.R",
            exitCode: 0,
            scriptPath,
            outputs: [{ path: "runs/run-001/step-de/output/x.csv", hash: "hashX00001" }],
            inputs: [{ path: scriptPath, hash: "hashScr001", source: "own" }],
        };
        appendCommandExecuted(doc, "a1", system, stepRef, withScript, model);
        const unified = doc.unified();
        const cmdQn = commandQName(stepRef, withScript.outputs);

        const provn = unified.serialize("provn");
        // The script resolves to its input entity — a used edge, exactly as before.
        expect(provn).toContain(fileQName({ path: scriptPath, hash: "hashScr001" }));
        // ...and no attribution gap is recorded (the resolved path is not a gap).
        expect(provn).not.toContain("inflexa:unresolvedScript");
        const json = parsedJson(unified.serialize("json"), provJsonSchema);
        expect(json.activity?.[cmdQn]?.["inflexa:unresolvedScript"]).toBeUndefined();
    });

    test("re-emitting the same unresolvable-script command dedups the attribute to one value on one activity", () => {
        const doc = freshDocument(analysis);
        appendCommandExecuted(doc, "a1", system, stepRef, cmdRunDe, model);
        appendCommandExecuted(doc, "a1", system, stepRef, cmdRunDe, model); // body re-execution on recovery
        const unified = doc.unified();
        const cmdQn = commandQName(stepRef, cmdRunDe.outputs);

        // One activity record under the command QName after unify.
        const ids = unified.getRecords().map((r) => r.identifier?.toString() ?? "");
        expect(ids.filter((id) => id === cmdQn).length).toBe(1);
        // The attribute carries exactly one value — serialized as a bare string, never a two-element
        // array (value dedup under unified() collapses the byte-identical re-emission).
        const json = parsedJson(unified.serialize("json"), provJsonSchema);
        expect(json.activity?.[cmdQn]?.["inflexa:unresolvedScript"]).toBe("scripts/de.R");
    });

    // Replay idempotency: DBOS re-executes the body, re-emitting the same command group. Deterministic
    // output-set QNames + relation ids collapse the re-emission to one record set under unified().
    test("duplicate command emission dedups the activity and every relation by the output-set QName", () => {
        // No step activity here so every relation counted below belongs to the command group alone —
        // the command's `wasInformedBy(cmd, step)` is a forward reference the dedup count tolerates.
        const doc = freshDocument(analysis);
        appendCommandExecuted(doc, "a1", system, stepRef, cmdRunDe, model);
        appendCommandExecuted(doc, "a1", system, stepRef, cmdRunDe, model); // body re-execution on recovery

        const unified = doc.unified();
        const cmdQn = commandQName(stepRef, cmdRunDe.outputs);
        const ids = unified.getRecords().map((r) => r.identifier?.toString() ?? "");
        expect(ids.filter((id) => id === cmdQn).length).toBe(1);

        const provn = unified.serialize("provn");
        const occurrences = (needle: string): number => provn.split(needle).length - 1;
        expect(occurrences("wasInformedBy(")).toBe(1);
        expect(occurrences("wasAssociatedWith(")).toBe(2); // the actor's agent + the model agent
        expect(occurrences("actedOnBehalfOf(")).toBe(1);
        expect(occurrences("wasGeneratedBy(")).toBe(1); // one output
        expect(occurrences("used(")).toBe(1); // one input (unresolvable script skipped)
    });

    test("command and call records round-trip losslessly through PROV-JSON", () => {
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendCommandExecuted(doc, "a1", system, stepRef, cmdRunDe, model);
        appendFileWritten(doc, "a1", system, model, scriptFileRef, stepRef, "call", scriptWriteCall);
        const unified = doc.unified();
        const parsed = ProvDocument.deserialize(unified.serialize("json"), "json");
        expect(unified.equals(parsed)).toBe(true);
    });
});

describe("PROV model agent (the LLM behind model-driven activities)", () => {
    // Counts the model-agent ASSOCIATION edges: in PROV-N an association renders the agent as a
    // second argument (`wasAssociatedWith(id; activity, agent…)`), so `, {agentQn}` matches exactly
    // those — the delegation's delegate follows `; ` and the agent declaration follows `agent(`.
    const modelAssociations = (provn: string, agentQn: string): number => provn.split(`, ${agentQn}`).length - 1;

    test("a step is associated with both the cli agent and the model agent, which delegates for the cli", () => {
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        const provn = doc.unified().serialize("provn");

        // The model agent is declared with its identity: both types, the label, and the
        // vendor-qualified {provider}/{model} name — its ONLY identity attribute (the provider
        // lives inside the name, never as a separate closed attribute).
        const modelQn = modelAgentQName(model);
        expect(provn).toContain(`agent(${modelQn}`);
        expect(provn).toContain("prov:SoftwareAgent");
        expect(provn).toContain("inflexa:Model");
        expect(provn).toContain("inflexa:model");
        expect(provn).toContain("anthropic/claude-sonnet-4-5");
        expect(provn).not.toContain("inflexa:provider");
        expect(provn).not.toContain("inflexa:endpoint");

        // The step activity carries TWO associations — the cli agent's and the model agent's — and
        // the model delegates for the cli agent (the agent the user directed).
        expect(countOccurrences(provn, "wasAssociatedWith(inflexa:assoc-step-run-001-step-de-")).toBe(2);
        expect(modelAssociations(provn, modelQn)).toBe(1);
        expect(provn).toMatch(literalWithHoles`actedOnBehalfOf(inflexa:delegation-${WORD_DASH}; inflexa:agent-model-${WORD}, inflexa:agent-system`);
    });

    test("one agent per distinct model across steps and commands: one declaration, one delegation, three associations", () => {
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendStepCompleted(doc, "a1", system, { runId: "run-001", stepId: "step-plot", status: "completed", completedAtMs: 1_700_000_002_000 }, model);
        appendCommandExecuted(doc, "a1", system, stepRef, cmdRunDe, model);

        const unified = doc.unified();
        const modelQn = modelAgentQName(model);
        const ids = unified.getRecords().map((r) => r.identifier?.toString() ?? "");
        expect(ids.filter((id) => id === modelQn).length).toBe(1);

        const provn = unified.serialize("provn");
        expect(countOccurrences(provn, "actedOnBehalfOf(")).toBe(1);
        expect(modelAssociations(provn, modelQn)).toBe(3); // two steps + one command
    });

    test("distinct model names yield distinct agents, and each full name is recorded", () => {
        const local: ProvModelId = "qwen/qwen3";
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendStepCompleted(doc, "a1", system, { runId: "run-001", stepId: "step-local", status: "completed", completedAtMs: 1_700_000_003_000 }, local);
        const provn = doc.unified().serialize("provn");

        // Two distinct agents — the qualified name is the whole identity, and the same bare model
        // id under two providers would likewise split (the provider is part of the name).
        expect(modelAgentQName(local)).not.toBe(modelAgentQName(model));
        expect(provn).toContain(`agent(${modelAgentQName(model)}`);
        expect(provn).toContain(`agent(${modelAgentQName(local)}`);
        expect(provn).toContain("anthropic/claude-sonnet-4-5");
        expect(provn).toContain("qwen/qwen3");
    });

    test("duplicate step emission dedups the model agent, its delegation, and its association", () => {
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendStepCompleted(doc, "a1", system, stepOutcome, model); // body re-execution on recovery

        const unified = doc.unified();
        const modelQn = modelAgentQName(model);
        const ids = unified.getRecords().map((r) => r.identifier?.toString() ?? "");
        expect(ids.filter((id) => id === modelQn).length).toBe(1);

        const provn = unified.serialize("provn");
        expect(countOccurrences(provn, "actedOnBehalfOf(")).toBe(1);
        expect(modelAssociations(provn, modelQn)).toBe(1);
    });

    test("model-agent records round-trip losslessly through PROV-JSON", () => {
        const doc = freshDocument(analysis);
        appendStepCompleted(doc, "a1", system, stepOutcome, model);
        appendStepCompleted(doc, "a1", system, { runId: "run-001", stepId: "step-local", status: "completed", completedAtMs: 1_700_000_003_000 }, "qwen/qwen3");
        const unified = doc.unified();
        const parsed = ProvDocument.deserialize(unified.serialize("json"), "json");
        expect(unified.equals(parsed)).toBe(true);
    });
});

describe("provenance recorder (bus → in-memory doc → column)", () => {
    beforeEach(() => {
        freshDb();
        resetProvenanceRecorderForTests();
        resetSigningForTests(null);
        initProvenanceRecording(); // idempotent: subscribes once across the whole test run
    });

    test("emitted events accumulate in memory and flush to the analyses.provenance column", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-accum-test-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        expect(getAnalysisProvenance("a1")._unsafeUnwrap()).toBeNull();

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        Bus.emit("inflexa", {
            type: "prov.input_used",
            analysisId: "a1",
            actor: user,
            step: { runId: "r1", stepId: "s1" },
            input: { path: "/project/s1/data.csv", hash: "sha256:data", source: "project" },
        });
        await flushProvenanceAsync();

        const stored = getAnalysisProvenance("a1")._unsafeUnwrap();
        expect(stored).not.toBeNull();
        const doc = ProvDocument.deserialize(present(stored), "json");
        const provn = doc.serialize("provn");
        expect(provn).toContain("entity(inflexa:analysis-a1");
        expect(provn).toContain("agent(inflexa:agent-system");
        expect(provn).toContain("agent(inflexa:agent-user-alice_example_org");

        const exported = serializeProvenance(analysis, "provn")._unsafeUnwrap();
        expect(exported).toContain("inflexa:step-r1-s1, inflexa:file-");

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("reopening deserializes the stored doc and appends onto it", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-reopen-test-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();

        // Simulate a new process: drop in-memory state so the next event rebuilds from the column.
        resetProvenanceRecorderForTests();

        Bus.emit("inflexa", {
            type: "prov.input_used",
            analysisId: "a1",
            actor: user,
            step: { runId: "r1", stepId: "s1" },
            input: { path: "/project/s1/later.csv", hash: "sha256:later", source: "project" },
        });
        await flushProvenanceAsync();

        const provn = serializeProvenance(analysis, "provn")._unsafeUnwrap();
        expect(provn).toContain("inflexa:CreateAnalysis");
        expect(provn).toContain("later.csv");

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("a flush that the database refuses keeps the record, and the log has the reason", async () => {
        const dir = mkdtempSync(join(tmpdir(), "prov-refused-flush-"));
        resetSigningForTests(join(dir, "prov_key.json"));
        const conn = freshDb();
        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);
        conn.run("CREATE TRIGGER full BEFORE UPDATE ON analyses BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
        const captured = captureLog();

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();

        expect(isProvenanceStored("a1")).toBe(false);
        await captured.stop();
        expect(captured.lines.find((line) => line.includes("failed to persist provenance"))).toContain("database or disk is full");
        resetSigningForTests(null);
        rmSync(dir, { recursive: true, force: true });
    });

    test("scenario: A stored history that does not read stays", async () => {
        const dir = mkdtempSync(join(tmpdir(), "prov-failed-read-"));
        resetSigningForTests(join(dir, "prov_key.json"));
        const conn = freshDb();
        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);
        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();
        const stored = getAnalysisIntegrity("a1")._unsafeUnwrap();
        expect(stored?.provenance).toContain("CreateAnalysis");
        const captured = captureLog();

        resetProvenanceRecorderForTests();
        conn.run("ALTER TABLE analyses RENAME COLUMN provenance_signature TO aside");
        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        conn.run("ALTER TABLE analyses RENAME COLUMN aside TO provenance_signature");
        await flushProvenanceAsync();

        expect(getAnalysisIntegrity("a1")._unsafeUnwrap()).toEqual(stored);

        for (const text of ["noise", ""]) {
            resetProvenanceRecorderForTests();
            updateAnalysisProvenance("a1", text, "chain", "signature")._unsafeUnwrap();
            const damaged = getAnalysisIntegrity("a1")._unsafeUnwrap();
            for (let events = 0; events < 2; events++) Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
            await flushProvenanceAsync();

            expect(getAnalysisIntegrity("a1")._unsafeUnwrap()).toEqual(damaged);
        }
        await captured.stop();
        expect(captured.lines.filter((line) => line.includes("failed to read the stored provenance"))).toHaveLength(1);
        expect(captured.lines.filter((line) => line.includes("stored provenance is corrupt"))).toHaveLength(2);
        resetSigningForTests(null);
        rmSync(dir, { recursive: true, force: true });
    });

    test("a damaged key file writes nothing, and its repair in the same process saves the full history", async () => {
        const dir = mkdtempSync(join(tmpdir(), "prov-damaged-key-"));
        const key = join(dir, "prov_key.json");
        resetSigningForTests(key);
        (await loadOrGenerateKeypair())._unsafeUnwrap();
        const good = readFileSync(key, "utf8");
        resetSigningForTests(key);
        writeFileSync(key, good.slice(0, 100));
        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();

        expect(getAnalysisIntegrity("a1")._unsafeUnwrap()).toMatchObject({ provenance: null, chainHash: null, signature: null });
        expect(readFileSync(key, "utf8")).toBe(good.slice(0, 100));

        writeFileSync(key, good);
        await flushProvenanceAsync();

        expect(present(getAnalysisProvenance("a1")._unsafeUnwrap())).toContain("CreateAnalysis");
        expect(await verifyAnalysisIntegrity("a1")).toEqual({ status: "valid", chainHash: present(getAnalysisIntegrity("a1")._unsafeUnwrap()?.chainHash) });
        expect(readFileSync(key, "utf8")).toBe(good);

        resetSigningForTests(null);
        rmSync(dir, { recursive: true, force: true });
    });

    test("async flush signs provenance and the signature verifies against the chain hash", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        // Use a temp dir for the signing keypair so this test doesn't touch the real config.
        const tmpDir = join(tmpdir(), `prov-int-test-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();

        const integrity = getAnalysisIntegrity("a1")._unsafeUnwrap();
        expect(integrity).not.toBeNull();
        expect(present(integrity).provenance).not.toBeNull();
        expect(present(integrity).chainHash).not.toBeNull();
        expect(present(integrity).signature).not.toBeNull();

        // First flush: prevChainHash is null, so recompute seeds from SHA-256("").
        expect(present(integrity).prevChainHash).toBeNull();
        const recomputed = (await computeChainHash(null, present(present(integrity).provenance)))._unsafeUnwrap();
        // Non-null assertions safe: the three `.not.toBeNull()` checks above guard them.
        expect(recomputed).toBe(present(present(integrity).chainHash));

        // Verify the Ed25519 signature.
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const sigOk = (await verifyHexDigest(kp.publicKey, present(present(integrity).signature), present(present(integrity).chainHash)))._unsafeUnwrap();
        expect(sigOk).toBe(true);

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("second signed flush chains from the first flush's chain hash", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-chain-test-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        // First flush: creation event.
        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();
        const first = getAnalysisIntegrity("a1")._unsafeUnwrap();
        expect(present(first).chainHash).not.toBeNull();

        // Second flush: a read of a project file appends to the same document.
        Bus.emit("inflexa", {
            type: "prov.input_used",
            analysisId: "a1",
            actor: user,
            step: { runId: "r1", stepId: "s1" },
            input: { path: "/project/s1/extra.csv", hash: "sha256:extra", source: "project" },
        });
        await flushProvenanceAsync();
        const second = getAnalysisIntegrity("a1")._unsafeUnwrap();
        expect(present(second).chainHash).not.toBeNull();

        // The second chain hash must differ from the first (the PROV-JSON grew).
        expect(present(second).chainHash).not.toBe(present(first).chainHash);
        // The stored prevChainHash must be the first flush's chain hash.
        expect(present(second).prevChainHash).toBe(present(first).chainHash);

        // The second chain hash must chain from the first: H2 = SHA-256(H1 || json2).
        const recomputed = (await computeChainHash(present(present(first).chainHash), present(present(second).provenance)))._unsafeUnwrap();
        expect(recomputed).toBe(present(present(second).chainHash));

        // The signature still verifies against the new chain hash.
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const sigOk = (await verifyHexDigest(kp.publicKey, present(present(second).signature), present(present(second).chainHash)))._unsafeUnwrap();
        expect(sigOk).toBe(true);

        // verifyProvenance must report "valid" after multi-flush — this was the #CRT-1 bug:
        // the verifier needs prevChainHash to recompute the rolling hash correctly.
        const result = await verifyProvenance(
            present(second).provenance,
            present(second).prevChainHash,
            present(second).chainHash,
            present(second).signature,
            kp.publicKey,
        );
        expect(result.status).toBe("valid");

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });
});

describe("export attestation (writeAttestation via the full export path)", () => {
    test("signed provenance produces a .sig.json attestation with the correct shape", async () => {
        const { mkdirSync, rmSync, existsSync, readFileSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        freshDb();
        resetProvenanceRecorderForTests();
        initProvenanceRecording();

        const tmpDir = join(tmpdir(), `prov-attestation-test-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();

        // Write provenance file, then call the attestation writer via the export module.
        const provDest = join(tmpDir, "provenance.json");
        const provJson = serializeProvenance(analysis, "json")._unsafeUnwrap();
        const { writeFileSync: wf } = await import("node:fs");
        wf(provDest, provJson);

        // The flush should have written integrity columns.
        const integrity = getAnalysisIntegrity("a1")._unsafeUnwrap();
        expect(present(integrity).chainHash).not.toBeNull();
        expect(present(integrity).signature).not.toBeNull();

        // Build the attestation via the shared builder (mirrors the export path).
        const { buildAttestation } = await import("../verify.ts");
        const attestationResult = await buildAttestation(provJson);
        expect(attestationResult.isOk()).toBe(true);
        const attestation = attestationResult._unsafeUnwrap();

        const sigDest = `${provDest}.sig.json`;
        wf(sigDest, JSON.stringify(attestation, null, 2));

        expect(existsSync(sigDest)).toBe(true);
        const parsed = parsedJson(readFileSync(sigDest, "utf-8"), attestationSchema);
        // Self-describing envelope fields.
        expect(parsed.payloadType).toBe("application/json; profile=prov-json");
        expect(parsed.payloadDigestAlgorithm).toBe("SHA-256");
        expect(parsed.payloadDigestMethod).toBe("verbatim");
        expect(parsed.signatureAlgorithm).toBe("Ed25519");
        expect(parsed.publicKey).toHaveProperty("kty", "OKP");
        expect(parsed.publicKey).toHaveProperty("crv", "Ed25519");

        // The attestation's payloadDigest is a simple SHA-256(provJson), not the chain hash.
        const contentDigest = (await computePayloadDigest(provJson))._unsafeUnwrap();
        expect(parsed.payloadDigest).toBe(contentDigest);
        expect(parsed.payloadDigest).not.toBe(present(integrity).chainHash);

        // Third-party verification: recompute digest from the file, verify the signature.
        const importedPub = await crypto.subtle.importKey("jwk", parsed.publicKey, "Ed25519", true, ["verify"]);
        const result = await verifyPayload(provJson, parsed.payloadDigest, parsed.signature, importedPub);
        expect(result.status).toBe("valid");

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });
});

describe("verifyProvenance end-to-end (bus → flush → verify)", () => {
    test("signed provenance round-trips through verifyProvenance as valid", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        freshDb();
        resetProvenanceRecorderForTests();
        initProvenanceRecording();

        const tmpDir = join(tmpdir(), `prov-e2e-verify-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();

        const integrity = getAnalysisIntegrity("a1")._unsafeUnwrap();
        const { loadPublicKey } = await import("../signing.ts");
        const pubKey = (await loadPublicKey())._unsafeUnwrap();
        const result = await verifyProvenance(
            present(integrity).provenance,
            present(integrity).prevChainHash,
            present(integrity).chainHash,
            present(integrity).signature,
            pubKey,
        );
        expect(result.status).toBe("valid");

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });
});

describe("provenance recorder handles execution events (bus → flush → signed column)", () => {
    beforeEach(() => {
        freshDb();
        resetProvenanceRecorderForTests();
        resetSigningForTests(null);
        initProvenanceRecording();
    });

    test("run/step/file events flush to the analyses.provenance column with chain hash + signature", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-exec-e2e-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
        Bus.emit("inflexa", { type: "prov.step_completed", analysisId: "a1", actor: system, outcome: stepOutcome, model: [model], askedModel: [] });
        Bus.emit("inflexa", { type: "prov.file_written", analysisId: "a1", actor: system, model, file: fileRef, generation: "step", step: stepRef });
        Bus.emit("inflexa", {
            type: "prov.input_used",
            analysisId: "a1",
            actor: system,
            step: stepRef,
            input: { path: "data/inputs/raw.csv", hash: "deadbeef", source: "input", fileId: "file-7" },
        });
        Bus.emit("inflexa", { type: "prov.run_completed", analysisId: "a1", actor: system, outcome: runOutcome });
        await flushProvenanceAsync();

        const stored = getAnalysisProvenance("a1")._unsafeUnwrap();
        expect(stored).not.toBeNull();
        const provn = ProvDocument.deserialize(present(stored), "json").serialize("provn");
        expect(provn).toContain("inflexa:Run");
        expect(provn).toContain("inflexa:Step");
        expect(provn).toContain("inflexa:File");
        expect(provn).toContain("run-001");
        expect(provn).toContain("step-de");
        expect(provn).toContain("results.csv");
        // The used-input entity landed too — with its source and analysis-relative path.
        expect(provn).toContain("data/inputs/raw.csv");
        expect(provn).toMatch(literalWithHoles`used(inflexa:used-input-run-001-step-de-${WORD};`);
        // The run activity carries both times and the terminal status (start + completion merged).
        expect(provn).toContain("inflexa:status");
        // The step's model agent landed in the signed document, delegating for the cli agent.
        expect(provn).toContain(`agent(${modelAgentQName(model)}`);
        expect(provn).toContain("claude-sonnet-4-5");
        expect(provn).toMatch(literalWithHoles`actedOnBehalfOf(inflexa:delegation-${WORD_DASH}; inflexa:agent-model-${WORD}, inflexa:agent-system`);

        const integrity = getAnalysisIntegrity("a1")._unsafeUnwrap();
        expect(present(integrity).chainHash).not.toBeNull();
        expect(present(integrity).signature).not.toBeNull();

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("an approval lands before the start of its run, whatever order the bus delivers them in", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");
        const { z } = await import("zod");

        const tmpDir = join(tmpdir(), `prov-approval-e2e-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        // The run start reaches the recorder first, which is the order that a model clock would get wrong:
        // the approval is applied later, yet its payload time is before the start of the run.
        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
        Bus.emit("inflexa", {
            type: "prov.plan_approved",
            analysisId: "a1",
            actor: user,
            approval: { threadId: "thread-1", planId: "pln-0000000a", runId: runRef.runId, approvedAtMs: runRef.startedAtMs - 1_000 },
        });
        await flushProvenanceAsync();

        const stored = getAnalysisProvenance("a1")._unsafeUnwrap();
        expect(stored).not.toBeNull();
        const section = z.record(z.string(), z.record(z.string(), z.json())).optional();
        const records = parsedJson(present(stored), z.object({ activity: section, wasAssociatedWith: section, wasInformedBy: section }));
        const approvalEntry = Object.entries(records.activity ?? {}).find(([, activity]) => activity["prov:type"] === "inflexa:ApprovePlan");
        expect(approvalEntry).toBeDefined();
        const [approvalQn, approval] = present(approvalEntry);
        expect(approval).toMatchObject({ "inflexa:threadId": "thread-1", "inflexa:planId": "pln-0000000a", "inflexa:runId": runRef.runId });
        const approvedAt = Date.parse(z.string().parse(approval["prov:startTime"]));
        const startedAt = Date.parse(z.string().parse(records.activity?.["inflexa:run-run-001"]?.["prov:startTime"]));
        expect(approvedAt).toBe(runRef.startedAtMs - 1_000);
        expect(approvedAt).toBeLessThan(startedAt);
        expect(Object.values(records.wasAssociatedWith ?? {})).toContainEqual({
            "prov:activity": approvalQn,
            "prov:agent": "inflexa:agent-user-alice_example_org",
        });
        expect(records.wasInformedBy?.["inflexa:informed-approval-run-001"]).toEqual({ "prov:informed": "inflexa:run-run-001", "prov:informant": approvalQn });

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    // Capstone: a realistic MIXED registration through the bus — 2 command groups (one the
    // intra-step chain A→B), 1 file-tool group, their produced-file events, 1 leaf file, and the
    // step-level input_used — flushes to the signed column with the command activities and per-command
    // used/generation edges intact, and rotates the integrity columns. No live E2E: the bus→builder→
    // flush→sign pipeline is proven end-to-end elsewhere; this adds one event kind through
    // that same machinery, so recorder-level coverage is the deliberate ceiling.
    test("a mixed command registration flushes to the signed column with command activities and per-command edges", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-cmd-e2e-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
        Bus.emit("inflexa", { type: "prov.step_completed", analysisId: "a1", actor: system, outcome: stepOutcome, model: [model], askedModel: [] });
        // Command group A + its produced file (the chain's head).
        Bus.emit("inflexa", { type: "prov.command_executed", analysisId: "a1", actor: system, step: stepRef, command: cmdRunDe, model });
        Bus.emit("inflexa", {
            type: "prov.file_written",
            analysisId: "a1",
            actor: system,
            model,
            file: deResultsFileRef,
            generation: "command",
            step: stepRef,
        });
        // Command group B reads A's output (source "step") and produces the heatmap (the chain's tail).
        Bus.emit("inflexa", { type: "prov.command_executed", analysisId: "a1", actor: system, step: stepRef, command: cmdPlotHeatmap, model });
        Bus.emit("inflexa", { type: "prov.file_written", analysisId: "a1", actor: system, model, file: heatmapFileRef, generation: "command", step: stepRef });
        // The file-tool write rides ONE flattened call-generation file event — no pseudo-command.
        Bus.emit("inflexa", {
            type: "prov.file_written",
            analysisId: "a1",
            actor: system,
            model,
            file: scriptFileRef,
            generation: "call",
            call: scriptWriteCall,
            step: stepRef,
        });
        // A leaf file (no producer record) keeps the step-level generation.
        Bus.emit("inflexa", { type: "prov.file_written", analysisId: "a1", actor: system, model, file: leafFileRef, generation: "step", step: stepRef });
        // Step-level input_used registry is untouched by the command edges (deliberate redundancy).
        Bus.emit("inflexa", {
            type: "prov.input_used",
            analysisId: "a1",
            actor: system,
            step: stepRef,
            input: { path: "data/inputs/counts.csv", hash: "hashCount1", source: "input", fileId: "file-1" },
        });
        Bus.emit("inflexa", { type: "prov.run_completed", analysisId: "a1", actor: system, outcome: runOutcome });
        await flushProvenanceAsync();

        const stored = getAnalysisProvenance("a1")._unsafeUnwrap();
        expect(stored).not.toBeNull();
        const provn = ProvDocument.deserialize(present(stored), "json").serialize("provn");

        // Both activity kinds are present, with their identifying facts.
        expect(provn).toContain("inflexa:Command");
        expect(provn).toContain("inflexa:FileToolWrite");
        expect(provn).toContain("Rscript scripts/de.R");
        expect(provn).toContain("python plot.py");
        expect(provn).toContain("write_file");

        // Per-command generation + used edges: de_results generated by A, used by B; heatmap by B; leaf by step.
        const deQn = fileQName(deResultsKey);
        const aQn = commandQName(stepRef, cmdRunDe.outputs);
        const bQn = commandQName(stepRef, cmdPlotHeatmap.outputs);
        expect(provn).toContain(`${deQn}, ${aQn}`); // wasGeneratedBy(de_results, A)
        expect(provn).toContain(`${bQn}, ${deQn}`); // used(B, de_results) — the intra-step chain
        expect(provn).toContain(`${fileQName(heatmapKey)}, ${bQn}`); // wasGeneratedBy(heatmap, B)
        expect(provn).toContain(`${fileQName(leafFileRef)}, inflexa:step-run-001-step-de`); // leaf → step
        expect(provn).toMatch(literalWithHoles`wasGeneratedBy(inflexa:gen-${WORD}; inflexa:file-${WORD}, inflexa:call-`); // script → its call
        // The produced files never take a step-level generation.
        expect(provn).not.toContain(`${deQn}, inflexa:step-run-001-step-de`);

        // The integrity columns rotated — the flush actually signed and persisted.
        const integrity = getAnalysisIntegrity("a1")._unsafeUnwrap();
        expect(present(integrity).chainHash).not.toBeNull();
        expect(present(integrity).signature).not.toBeNull();

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("an execution event for an unknown analysis is dropped — no document created", async () => {
        // No analysis row for "ghost": liveDocForAnalysis returns null, the event is skipped, and the
        // flush has nothing dirty. getAnalysisProvenance on a missing row is a normal null, not an error.
        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "ghost", actor: system, run: { runId: "run-x", startedAtMs: 1 } });
        await flushProvenanceAsync();
        expect(getAnalysisProvenance("ghost")._unsafeUnwrap()).toBeNull();
    });

    // The flush-poison retirement. A same-QName formal-time conflict (a defect upstream of the
    // builders' determinism) must NOT throw out of the flush and leave the analysis permanently
    // unpersistable — the last-write-wins policy (PROV_UNIFY_OPTIONS) degrades it to keep-last,
    // the same merge that lets a resumed run's newer terminal outcome supersede the earlier one.
    test("a formal-time conflict at flush keeps the last value and still persists — not a throw", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-conflict-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        // Seed the stored column with a document a defect would produce: two same-QName run activities
        // whose start times DIFFER. Serialize RAW (no unify) so BOTH records survive into the bytes —
        // this is the poisoned state the keep-last policy must tolerate. Under the default "throw" the
        // next flush would throw on every retry, leaving the analysis forever dirty.
        const poisoned = freshDocument(analysis);
        poisoned.activity("inflexa:run-run-001", "2023-11-14T22:13:20.000Z", undefined, { "prov:type": "inflexa:Run" });
        poisoned.activity("inflexa:run-run-001", "2000-01-01T00:00:00.000Z", undefined, { "prov:type": "inflexa:Run" });
        updateAnalysisProvenance("a1", poisoned.serialize("json"), "seedhash", "seedsig")._unsafeUnwrap();

        // A later event loads that stored doc as the live doc and triggers a flush through the recorder.
        Bus.emit("inflexa", { type: "prov.run_completed", analysisId: "a1", actor: system, outcome: runOutcome });
        await flushProvenanceAsync();

        const stored = getAnalysisProvenance("a1")._unsafeUnwrap();
        expect(stored).not.toBeNull();
        const json = parsedJson(present(stored), provJsonSchema);
        // The last-recorded start time survives the merge (parsed to epoch-ms to normalize the offset).
        expect(Date.parse(present(present(present(json.activity)["inflexa:run-run-001"])["prov:startTime"]))).toBe(Date.parse("2000-01-01T00:00:00.000Z"));
        // The flush actually persisted — the integrity chain rotated off the seed, so it did not skip.
        const integrity = getAnalysisIntegrity("a1")._unsafeUnwrap();
        expect(present(integrity).chainHash).not.toBe("seedhash");
        expect(present(integrity).signature).not.toBe("seedsig");

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("scenario: Nobody recorded the model of a reply", async () => {
        const keyFolder = mkdtempSync(join(tmpdir(), "prov-models-"));
        resetSigningForTests(join(keyFolder, "prov_key.json"));
        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        const { emitRunEvent, emitSessionEvent } = createProvenanceSeam();
        const step = { type: "step_completed", analysisId: "a1", runId: "r1", status: "completed", atMs: 1 } as const;
        const moved = { provider: "anthropic", model: "claude-small", askedModel: "claude-test" };
        emitRunEvent({ ...step, stepId: "moved", models: [{ provider: "anthropic", model: "claude-test" }, moved] });
        emitRunEvent({ ...step, stepId: "waited", models: [{ model: null }] });
        emitSessionEvent({ type: "preview", analysisId: "a1", threadId: "t1", documentHash: "h", by: { model: null } });
        emitSessionEvent({ type: "create-session", analysisId: "a1", threadId: "t1", sessionKind: "conversation" });
        await flushProvenanceAsync();

        const provn = ProvDocument.deserialize(present(getAnalysisProvenance("a1")._unsafeUnwrap()), "json").serialize("provn");
        const linesOf = (kind: string, text: string): string[] => provn.split("\n").filter((line) => line.includes(`${kind}(`) && line.includes(text));
        const asked: ProvModelId = "anthropic/claude-test";
        const other: ProvModelId = "anthropic/claude-small";
        const modelsOf = (text: string): ProvModelId[] =>
            [asked, other].filter((id) => linesOf("wasAssociatedWith", text).some((line) => line.includes(modelAgentQName(id))));
        const activity = (text: string): string => present(linesOf("activity", text)[0]);

        expect(modelsOf("step-r1-moved")).toEqual([asked, other]);
        expect(activity("step-r1-moved")).toContain(`inflexa:askedModel="${asked}"`);
        expect(activity("step-r1-moved")).not.toContain("modelRecorded");
        expect(modelsOf("step-r1-waited")).toEqual([]);
        expect(activity("step-r1-waited")).toContain('inflexa:modelRecorded="false"');
        // The step that waited and the preview have no model on record. The session of a person needs none.
        expect(linesOf("activity", "inflexa:modelRecorded")).toHaveLength(2);

        resetSigningForTests(null);
        rmSync(keyFolder, { recursive: true, force: true });
    });

    describe("a change of the connection while work goes on", () => {
        let keyFolder: string;

        beforeEach(() => {
            keyFolder = mkdtempSync(join(tmpdir(), "prov-switch-"));
            resetSigningForTests(join(keyFolder, "prov_key.json"));
            insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
            insertTestAnalysis(analysis);
        });

        afterEach(() => {
            resetSigningForTests(null);
            rmSync(keyFolder, { recursive: true, force: true });
        });

        const byAnthropic = { provider: "anthropic", model: "m" } as const;
        const byOpenai = { provider: "openai", model: "m" } as const;
        const legacyBy = { model: "m" } as const;
        const processOf = () => createProvenanceSeam();
        const endProcess = async (): Promise<void> => {
            await flushProvenanceAsync();
            resetProvenanceRecorderForTests();
        };
        const statementsOf = async (): Promise<{ modelsOf: (text: string) => string[]; isUnrecorded: (text: string) => boolean; provn: string }> => {
            await flushProvenanceAsync();
            const provn = ProvDocument.deserialize(present(getAnalysisProvenance("a1")._unsafeUnwrap()), "json").serialize("provn");
            const lines = provn.split("\n");
            return {
                provn,
                modelsOf: (text) =>
                    (["anthropic/m", "openai/m", "unknown/m"] as const).filter((id) =>
                        lines.some((line) => line.includes("wasAssociatedWith(") && line.includes(text) && line.includes(modelAgentQName(id))),
                    ),
                isUnrecorded: (text) => lines.some((line) => line.includes("activity(") && line.includes(text) && line.includes("modelRecorded")),
            };
        };
        const started = { type: "run_started", analysisId: "a1", runId: "r1", planSummary: "p", stepCount: 2, atMs: 10 } as const;
        const step = { type: "step_completed", analysisId: "a1", runId: "r1", status: "completed", models: [byAnthropic] } as const;

        test("a run that no restart touched names its model, also after a long wait for a person", async () => {
            const only = processOf();
            only.emitRunEvent(started);
            only.emitRunEvent({ ...step, stepId: "s1", atMs: 20 });
            only.emitRunEvent({ ...step, stepId: "s2", atMs: 7 * 24 * 3_600_000 });

            const { modelsOf, provn } = await statementsOf();
            expect(modelsOf("step-r1-s1")).toEqual(["anthropic/m"]);
            expect(modelsOf("step-r1-s2")).toEqual(["anthropic/m"]);
            expect(provn).not.toContain("modelRecorded");
        });

        test("a run that goes on over another provider keeps each reply's recorded provider and model", async () => {
            const first = processOf();
            first.emitRunEvent(started);
            first.emitRunEvent({ ...step, stepId: "s1", atMs: 20 });
            await endProcess();

            const second = processOf();
            second.emitRunEvent(started);
            second.emitRunEvent({ ...step, stepId: "s1", atMs: 20, models: [legacyBy] });
            second.emitRunEvent({ ...step, stepId: "s2", atMs: 2_000, models: [byOpenai] });
            second.emitRunEvent({ ...started, runId: "r2", atMs: 3_000 });
            second.emitRunEvent({ ...step, runId: "r2", stepId: "s1", atMs: 4_000, models: [byOpenai] });

            const { modelsOf, isUnrecorded } = await statementsOf();
            expect(modelsOf("step-r1-s1")).toEqual(["anthropic/m"]);
            expect(isUnrecorded("step-r1-s1")).toBe(false);
            expect(modelsOf("step-r1-s2")).toEqual(["openai/m"]);
            expect(isUnrecorded("step-r1-s2")).toBe(false);
            expect(modelsOf("step-r2-s1")).toEqual(["openai/m"]);
        });

        test("a resumed step that ends again at another time records its new end", async () => {
            const first = processOf();
            first.emitRunEvent(started);
            first.emitRunEvent({ ...step, stepId: "s1", status: "canceled", atMs: 20 });
            await endProcess();

            const second = processOf();
            second.emitRunEvent(started);
            second.emitRunEvent({ ...step, stepId: "s1", atMs: 2_000, models: [{ model: null }] });

            const { provn, isUnrecorded } = await statementsOf();
            expect(isUnrecorded("step-r1-s1")).toBe(true);
            expect(provn).toContain('inflexa:status="completed"');
            expect(provn).not.toContain('inflexa:status="canceled"');
        });

        test("a chat turn keeps each recorded provider and model across restart, and uses unknown/m only without a provider", async () => {
            const write = (invocationId: string, by: { readonly provider?: string; readonly model: string | null }, path = `${invocationId}.md`) =>
                ({ type: "write-file", analysisId: "a1", by, threadId: "t1", path, hash: `hash-${path}`, size: 1, tool: "write_file", invocationId }) as const;
            const first = processOf();
            first.emitSessionEvent(write("before", byAnthropic));
            await endProcess();

            const second = processOf();
            second.emitSessionEvent(write("before", legacyBy));
            second.emitSessionEvent(write("after", byOpenai));
            second.emitSessionEvent(write("next", byOpenai));
            second.emitSessionEvent(write("late", legacyBy));
            second.emitSessionEvent(write("unrecorded", { model: null }));

            const { provn, modelsOf, isUnrecorded } = await statementsOf();
            const callOf = (invocationId: string): string => {
                const line = present(provn.split("\n").find((text) => text.includes(`invocationId="${invocationId}"`)));
                return line.slice(line.indexOf("(") + 1, line.indexOf(","));
            };
            expect(modelsOf(callOf("before"))).toEqual(["anthropic/m"]);
            expect(isUnrecorded(callOf("before"))).toBe(false);
            expect(modelsOf(callOf("after"))).toEqual(["openai/m"]);
            expect(modelsOf(callOf("next"))).toEqual(["openai/m"]);
            expect(modelsOf(callOf("late"))).toEqual(["unknown/m"]);
            expect(isUnrecorded(callOf("late"))).toBe(false);
            expect(modelsOf(callOf("unrecorded"))).toEqual([]);
            expect(isUnrecorded(callOf("unrecorded"))).toBe(true);
        });

        test("the late cancel of a run with no recorded model names no model, and with an invalid provider uses unknown/m", async () => {
            const second = processOf();
            second.emitRunEvent({ ...step, stepId: "s1", status: "canceled", atMs: 2_000, models: [{ model: null }] });
            second.emitRunEvent({ ...step, stepId: "s2", status: "canceled", atMs: 2_000, models: [{ provider: "Bad Provider", model: "m" }] });

            const { modelsOf, isUnrecorded } = await statementsOf();
            expect(modelsOf("step-r1-s1")).toEqual([]);
            expect(isUnrecorded("step-r1-s1")).toBe(true);
            expect(modelsOf("step-r1-s2")).toEqual(["unknown/m"]);
            expect(isUnrecorded("step-r1-s2")).toBe(false);
        });

        test("an old step that started before the update and ends again after it can add unknown/m beside the earlier provider/model", async () => {
            const first = processOf();
            first.emitRunEvent(started);
            first.emitRunEvent({ ...step, stepId: "s1", status: "canceled", atMs: 20, models: [byAnthropic] });
            await endProcess();

            const second = processOf();
            second.emitRunEvent({
                ...step,
                stepId: "s1",
                status: "completed",
                atMs: 2_000,
                durationMs: 1_990,
                models: [legacyBy, { provider: "openai", model: "m2" }],
            });

            const { provn, modelsOf } = await statementsOf();
            expect(provn).toContain('inflexa:status="completed"');
            expect(provn).not.toContain('inflexa:status="canceled"');
            expect(modelsOf("step-r1-s1")).toEqual(["anthropic/m", "unknown/m"]);
            expect(
                provn
                    .split("\n")
                    .some((line) => line.includes("wasAssociatedWith(") && line.includes("step-r1-s1") && line.includes(modelAgentQName("openai/m2"))),
            ).toBe(true);
        });

        test("a repeat of a held step with one unknown and one known model adds the known model and skips unknown/m", async () => {
            const first = processOf();
            first.emitRunEvent(started);
            first.emitRunEvent({ ...step, stepId: "s1", status: "completed", atMs: 20, models: [byAnthropic] });
            await endProcess();

            const second = processOf();
            second.emitRunEvent({
                ...step,
                stepId: "s1",
                status: "completed",
                atMs: 20,
                models: [legacyBy, { provider: "openai", model: "m2" }],
            });

            const { provn, modelsOf, isUnrecorded } = await statementsOf();
            const lines = provn.split("\n");
            const knownQn = modelAgentQName("openai/m2");
            const unknownQn = modelAgentQName("unknown/m");
            expect(modelsOf("step-r1-s1")).toEqual(["anthropic/m"]);
            expect(isUnrecorded("step-r1-s1")).toBe(false);
            expect(lines.some((line) => line.includes("wasAssociatedWith(") && line.includes("step-r1-s1") && line.includes(knownQn))).toBe(true);
            expect(lines.some((line) => line.includes("actedOnBehalfOf(") && line.includes(knownQn))).toBe(true);
            expect(lines.some((line) => line.includes(unknownQn))).toBe(false);
        });

        test("a repeat of a command adds its new input, and keeps the model on record", async () => {
            const output: ProvFileRef = { path: "runs/r1/s1/output/a.csv", hash: "h-out", size: 1, producer: "command" };
            const input = (name: string) => ({ path: `data/${name}.csv`, hash: `h-${name}`, source: "input" as const });
            const ranCommand = (named: ProvModelId | null, inputs: readonly string[]) =>
                Bus.emit("inflexa", {
                    type: "prov.command_executed",
                    analysisId: "a1",
                    actor: system,
                    step: { runId: "r1", stepId: "s1" },
                    model: named,
                    command: { kind: "command", command: "python a.py", exitCode: 0, outputs: [output], inputs: inputs.map(input) },
                });
            // The document holds the file of the second input already, thus only its edge to the command is new.
            Bus.emit("inflexa", { type: "prov.input_used", analysisId: "a1", actor: system, step: { runId: "r0", stepId: "s0" }, input: input("second") });
            ranCommand("anthropic/m", ["first"]);
            await endProcess();
            ranCommand("unknown/m", ["first", "second"]);

            const { provn, modelsOf } = await statementsOf();
            const commandQn = commandQName({ runId: "r1", stepId: "s1" }, [output]);
            const reads = provn.split("\n").filter((line) => line.includes("used(") && line.includes(commandQn));
            expect(reads.map((line) => ["first", "second"].find((name) => line.includes(fileQName(input(name))))).sort()).toEqual(["first", "second"]);
            expect(modelsOf(commandQn)).toEqual(["anthropic/m"]);
            expect(provn).not.toContain("modelRecorded");
        });

        test("a repeated write of a file that a step read already keeps its size and its producer", async () => {
            const write = (path: string) =>
                ({
                    type: "write-file",
                    analysisId: "a1",
                    by: byAnthropic,
                    threadId: "t1",
                    path,
                    hash: `hash-${path}`,
                    size: 7,
                    tool: "run_template",
                    invocationId: "c1",
                }) as const;
            const resumed = processOf();
            resumed.emitSessionEvent(write("volcano.py"));
            const read = { path: "helpers.py", hash: "hash-helpers.py", source: "artifact" as const };
            Bus.emit("inflexa", { type: "prov.input_used", analysisId: "a1", actor: system, step: { runId: "r0", stepId: "s0" }, input: read });
            resumed.emitSessionEvent(write("helpers.py"));

            const { provn } = await statementsOf();
            const entity = present(provn.split("\n").find((line) => line.includes(`entity(${fileQName(read)}`)));
            expect(entity).toContain("inflexa:size");
            expect(entity).toContain("inflexa:producer");
        });

        test("a repeat after an upgrade adds a new file, and does not name the new build as the actor of the act", async () => {
            const wrote = (build: string, model: ProvModelId | null, name: string) =>
                Bus.emit("inflexa", {
                    type: "prov.file_written",
                    analysisId: "a1",
                    actor: { kind: "system", label: "inflexa cli", version: `${build}-version`, commit: `${build}-commit` },
                    generation: "call",
                    model,
                    file: { path: name, hash: `hash-${name}`, size: 1, producer: "file_tool" },
                    call: { tool: "run_template", invocationId: "c1", threadId: "t1" },
                });
            wrote("old", "anthropic/m", "volcano.py");
            await endProcess();
            wrote("new", null, "volcano.py");
            wrote("new", null, "helpers.py");

            const { provn } = await statementsOf();
            const actor = present(provn.split("\n").find((line) => line.includes("agent(inflexa:agent-system")));
            expect(actor).toContain('inflexa:version="old-version"');
            expect(actor).toContain('inflexa:commit="old-commit"');
            expect(actor).not.toContain("new-version");
            expect(actor).not.toContain("new-commit");
            expect(provn).toContain('inflexa:path="helpers.py"');
        });

        test("a repeat with a known model after an upgrade adds a new file, and keeps the first build on the system agent", async () => {
            const wrote = (build: string, model: ProvModelId, name: string) =>
                Bus.emit("inflexa", {
                    type: "prov.file_written",
                    analysisId: "a1",
                    actor: { kind: "system", label: "inflexa cli", version: `${build}-version`, commit: `${build}-commit` },
                    generation: "call",
                    model,
                    file: { path: name, hash: `hash-${name}`, size: 1, producer: "file_tool" },
                    call: { tool: "run_template", invocationId: "c1", threadId: "t1" },
                });
            wrote("old", "anthropic/m", "volcano.py");
            await endProcess();
            wrote("new", "anthropic/m", "volcano.py");
            wrote("new", "anthropic/m", "helpers.py");

            const { provn } = await statementsOf();
            const actor = present(provn.split("\n").find((line) => line.includes("agent(inflexa:agent-system")));
            expect(actor).toContain('inflexa:version="old-version"');
            expect(actor).toContain('inflexa:commit="old-commit"');
            expect(actor).not.toContain("new-version");
            expect(actor).not.toContain("new-commit");
            expect(provn).toContain('inflexa:path="helpers.py"');
        });

        test("each file of one call of a resumed turn is recorded, and an act with no recorded provider uses unknown/m", async () => {
            const write = (path: string) =>
                ({
                    type: "write-file",
                    analysisId: "a1",
                    by: legacyBy,
                    threadId: "t1",
                    path,
                    hash: `hash-${path}`,
                    size: 1,
                    tool: "run_template",
                    invocationId: "c1",
                }) as const;
            const resumed = processOf();
            resumed.emitSessionEvent(write("volcano.py"));
            resumed.emitSessionEvent(write("helpers.py"));
            resumed.emitSessionEvent({ ...write("other.py"), invocationId: "c2" });

            const { provn, modelsOf } = await statementsOf();
            for (const path of ["volcano.py", "helpers.py", "other.py"]) expect(provn).toContain(`inflexa:path="${path}"`);
            expect(modelsOf("inflexa:call-")).toEqual(["unknown/m"]);
        });
    });

    test("a second run start with a different time keeps the first start time", async () => {
        const tmpDir = join(tmpdir(), `prov-first-start-${randomUUIDv7()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
        await flushProvenanceAsync();
        const first = present(getAnalysisIntegrity("a1")._unsafeUnwrap());
        // As after a restart of the process: the second start reads the stored document.
        resetProvenanceRecorderForTests();
        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: { ...runRef, startedAtMs: runRef.startedAtMs + 98_000 } });
        await flushProvenanceAsync();

        // The second flush landed, thus the document below is not the first one.
        expect(present(getAnalysisIntegrity("a1")._unsafeUnwrap()).prevChainHash).toBe(first.chainHash);

        const json = parsedJson(present(getAnalysisProvenance("a1")._unsafeUnwrap()), provJsonSchema);
        expect(Date.parse(present(present(present(json.activity)["inflexa:run-run-001"])["prov:startTime"]))).toBe(runRef.startedAtMs);

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    // #5: a budget-pause that later RESUMES to completion re-emits `run_completed` with a genuinely
    // newer terminal outcome. The signed run activity must carry ONLY the latest status/duration/endTime
    // (last-write-wins via PROV_UNIFY_OPTIONS' `singleValued`), never a contradictory multi-value like
    // `["canceled","completed"]` — the failure mode before the merge policy was extended to custom attrs.
    test("a resumed run's newer terminal outcome supersedes the earlier one — single-valued, not multi", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-resume-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
        // First terminal outcome: budget-canceled.
        Bus.emit("inflexa", {
            type: "prov.run_completed",
            analysisId: "a1",
            actor: system,
            outcome: { runId: "run-001", status: "canceled", completedAtMs: 1_700_000_002_000, durationMs: 2000 },
        });
        await flushProvenanceAsync();

        // Topup + resume re-runs the body → a newer terminal outcome for the SAME run activity.
        Bus.emit("inflexa", {
            type: "prov.run_completed",
            analysisId: "a1",
            actor: system,
            outcome: { runId: "run-001", status: "completed", completedAtMs: 1_700_000_009_000, durationMs: 9000 },
        });
        await flushProvenanceAsync();

        const stored = getAnalysisProvenance("a1")._unsafeUnwrap();
        expect(stored).not.toBeNull();
        const provn = ProvDocument.deserialize(present(stored), "json").serialize("provn");
        // The latest outcome wins and the earlier one is GONE — no multi-valued status/duration.
        expect(provn).toContain("completed");
        expect(provn).not.toContain("canceled");
        expect(provn).toContain("9000");
        expect(provn).not.toContain("2000");
        // The end time is superseded too (last-write-wins on the formal attribute).
        const json = parsedJson(present(stored), provJsonSchema);
        expect(Date.parse(present(present(present(json.activity)["inflexa:run-run-001"])["prov:endTime"]))).toBe(1_700_000_009_000);

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });
});

describe("resolveAnalysisForProv (ambiguity-aware analysis resolution)", () => {
    beforeEach(() => {
        freshDb();
        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    });

    function mkAnalysis(id: string, name: string, slug: string, createdAt: number): Analysis {
        return { id, createdAt, updatedAt: createdAt, name: asStr256(name), slug, anchorId: "anchor1", projectId: "p1" };
    }

    test("three same-named analyses fail as ambiguous, carrying every candidate newest-first", () => {
        insertTestAnalysis(mkAnalysis("id-1", "dup", "dup-1", 100));
        insertTestAnalysis(mkAnalysis("id-2", "dup", "dup-2", 200));
        insertTestAnalysis(mkAnalysis("id-3", "dup", "dup-3", 300));

        const err = resolveAnalysisForProv("dup")._unsafeUnwrapErr();
        expect(err.type).toBe("ambiguous");
        if (err.type === "ambiguous") {
            expect(err.candidates.map((c) => c.id)).toEqual(["id-3", "id-2", "id-1"]);
            expect(err.candidates[0]).toEqual({ id: "id-3", name: "dup", createdAt: 300, anchorPath: "/tmp/x" });
        }
    });

    test("a candidate whose anchor row is gone still lists, with a null path", () => {
        insertAnchor({ id: "anchor2", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/y", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(mkAnalysis("id-a", "dup", "dup-a", 100));
        insertTestAnalysis({ ...mkAnalysis("id-b", "dup", "dup-b", 200), anchorId: "anchor2" });

        // The user owns both the DB file and the folders, so a dangling anchor reference is a
        // legitimate state (e.g. an out-of-band restore); the FK pragma cannot see it happen, so
        // the desync is constructed directly on the test connection.
        const conn = db()._unsafeUnwrap();
        conn.run("PRAGMA foreign_keys = OFF");
        conn.run("DELETE FROM anchors WHERE id = 'anchor2'");
        conn.run("PRAGMA foreign_keys = ON");

        const err = resolveAnalysisForProv("dup")._unsafeUnwrapErr();
        expect(err.type).toBe("ambiguous");
        if (err.type === "ambiguous") {
            expect(err.candidates).toEqual([
                { id: "id-b", name: "dup", createdAt: 200, anchorPath: null },
                { id: "id-a", name: "dup", createdAt: 100, anchorPath: "/tmp/x" },
            ]);
        }
    });

    test("an exact id resolves even when the ref is also another analysis's name", () => {
        insertTestAnalysis(mkAnalysis("shared", "Base", "base", 100));
        insertTestAnalysis(mkAnalysis("id-9", "shared", "shared-name", 200));

        // Two rows match ("shared" hits one id and one name) — the id row sorts first and wins.
        expect(resolveAnalysisForProv("shared")._unsafeUnwrap().id).toBe("shared");
    });

    test("a unique name resolves with no ambiguity failure", () => {
        insertTestAnalysis(mkAnalysis("id-solo", "solo", "solo", 100));
        expect(resolveAnalysisForProv("solo")._unsafeUnwrap().id).toBe("id-solo");
    });
});

describe("currentUserActor", () => {
    // The sandbox of the preload gives an empty XDG config dir, thus a case controls the whole
    // identity read by writing (or not writing) this one file.
    function writeStoredSession(claims: Record<string, unknown>): void {
        const idToken = `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
        mkdirSync(dirname(env.authPath), { recursive: true });
        writeFileSync(
            env.authPath,
            JSON.stringify({
                accessToken: "access",
                refreshToken: "refresh",
                idToken,
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            }),
        );
    }

    beforeEach(() => {
        freshDb();
        resetProvenanceRecorderForTests();
        initProvenanceRecording();
    });

    // The suite shares one process, thus a file that survives a failing case would make a later
    // read of the identity see a session that the later case never asked for.
    afterEach(() => rmSync(env.authPath, { force: true }));

    test("a stored session gives an opaque id that stays when the email changes", () => {
        writeStoredSession({ sub: "auth0|1", email: "ada@example.com", name: "Ada" });
        expect(currentUserActor()).toEqual({ kind: "user", id: "u-b03e5d4509cd3747" });
        writeStoredSession({ sub: "auth0|1", email: "ada@new.example", name: "Ada" });
        expect(currentUserActor()).toEqual({ kind: "user", id: "u-b03e5d4509cd3747" });
    });

    test("a document of a user whose subject holds an email passes the PHI audit", () => {
        writeStoredSession({ sub: "samlp|okta|ada@example.com", email: "ada@example.com", name: "Ada" });
        const doc = freshDocument(analysis);
        appendCreation(doc, "a1", currentUserActor());
        const json = doc.unified().serialize("json");
        expect(parsedJson(json, z.object({ agent: z.json() })).agent).toEqual({
            "inflexa:agent-user-u-8dbe84b242137eec": { "prov:type": "prov:Person" },
        });
        expect(json).not.toContain("ada@example.com");
        expect(auditProvPhi(json)._unsafeUnwrap().findings).toEqual([]);
    });

    test("a stored document keeps the user agent that an email keys, and the next action adds the opaque one", async () => {
        const tmpDir = join(tmpdir(), `prov-user-agents-${randomUUIDv7()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);
        const read = () => {
            const doc = parsedJson(
                present(getAnalysisProvenance("a1")._unsafeUnwrap()),
                z.object({ agent: z.record(z.string(), unknownRecordSchema), wasAssociatedWith: z.record(z.string(), unknownRecordSchema) }),
            );
            return { agents: doc.agent, associations: Object.values(doc.wasAssociatedWith) };
        };
        const earlierAgent = "inflexa:agent-user-alice_example_org";
        const opaqueAgent = "inflexa:agent-user-u-b03e5d4509cd3747";

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: user });
        await flushProvenanceAsync();
        const earlier = read();
        expect(Object.keys(earlier.agents)).toEqual([earlierAgent]);
        expect(earlier.associations.map((a) => a["prov:agent"])).toEqual([earlierAgent]);

        resetProvenanceRecorderForTests();
        writeStoredSession({ sub: "auth0|1", email: "alice@example.org", name: "Alice" });
        Bus.emit("inflexa", {
            type: "prov.plan_approved",
            analysisId: "a1",
            actor: currentUserActor(),
            approval: { threadId: "t1", planId: "pln-1", runId: runRef.runId, approvedAtMs: runRef.startedAtMs },
        });
        await flushProvenanceAsync();

        const later = read();
        expect(Object.keys(later.agents).sort()).toEqual([earlierAgent, opaqueAgent]);
        expect(later.agents[earlierAgent]).toEqual(earlier.agents[earlierAgent]);
        expect(later.associations.filter((a) => a["prov:agent"] === earlierAgent)).toEqual(earlier.associations);
        expect(later.associations.filter((a) => a["prov:agent"] === opaqueAgent)).toHaveLength(1);

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("the export of an analysis that a signed-in user creates names the opaque agent and holds no email", async () => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), "prov-user-export-")));
        resetSigningForTests(join(dir, "prov_key.json"));
        writeStoredSession({ sub: "auth0|1", email: "ada@example.com", name: "Ada" });

        const created = (await createAnalysis({ cwd: dir, name: asStr256("Study") }))._unsafeUnwrap();
        await flushProvenanceAsync();
        const exported = (await exportAnalysisProvenance(created.analysis, "json", join(dir, "provenance.json")))._unsafeUnwrap();

        const json = readFileSync(exported.path, "utf8");
        expect(parsedJson(json, z.object({ agent: z.json() })).agent).toEqual({
            "inflexa:agent-user-u-b03e5d4509cd3747": { "prov:type": "prov:Person" },
        });
        expect(json).not.toContain("ada@example.com");
        expect(json).not.toContain("inflexa:email");

        resetSigningForTests(null);
        rmSync(dir, { recursive: true, force: true });
    });

    test("a session with no subject gives the anonymous actor, also when it has an email", () => {
        writeStoredSession({ email: "ada@example.com", name: "Ada" });
        expect(currentUserActor()).toEqual({ kind: "anonymous" });
    });

    test("no stored session gives the anonymous actor", () => {
        expect(currentUserActor()).toEqual({ kind: "anonymous" });
    });
});
