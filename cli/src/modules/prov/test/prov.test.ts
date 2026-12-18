import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ProvDocument } from "@inflexa-ai/tsprov";
import { z } from "zod";

import { env } from "../../../lib/env.ts";

import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { db } from "../../../db/primary.ts";
import { deleteAnalysis, insertAnchor } from "../../../db/primary_mutation.ts";
import { Bus } from "../../../lib/bus.ts";
import { unknownRecordSchema } from "../../../lib/json_record.ts";
import { asStr256 } from "../../../lib/types.ts";
import type { Analysis } from "../../../types/analysis.ts";
import type {
    ProvActor,
    ProvInputRef,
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
    applyProvEvent,
    applyProvEventDelta,
    attestationSchema,
    auditProvPhi,
    computeChainHash,
    computePayloadDigest,
    createProvDocumentModel,
    mergeProvChunks,
    PROV_UNIFY_OPTIONS,
    seedProvSeenState,
    signHexDigest,
    verifyHexDigest,
    verifyPayload,
    verifyProvenance,
    verifyProvenanceChain,
    type ProvEvent,
} from "@inflexa-ai/prov-kernel";
import { getAnalysisIntegrity, getAnalysisProvenance, provModel, serializeProvenance } from "../document.ts";
import { appendPendingProvenanceEvent, commitProvenanceChainLink } from "../../../db/primary_mutation.ts";
import { currentUserActor } from "../actor.ts";
import {
    evictAnalysisProvenanceState,
    flushProvenanceAsync,
    initProvenanceRecording,
    recoverPendingProvenance,
    resetProvenanceRecorderForTests,
    resolveAnalysisForProv,
    setBeforeChainCommitHookForTests,
} from "../prov.ts";
import { countPendingProvenanceEvents, getAnalysisVerificationSnapshot, type ProvenanceChainRow } from "../../../db/primary_query.ts";
import { readChainHeadAnchor, resetChainHeadsForTests } from "../head_anchor.ts";
import { isAnalysisQuarantined } from "../quarantine.ts";
import { withTokenFileLock } from "../../../lib/lock.ts";
import { resetSigningForTests, loadOrGenerateKeypair } from "../signing.ts";
import { verifyAnalysisIntegrity } from "../verify.ts";
import { present } from "../../../lib/present.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { countOccurrences, isLowerHex, literalWithHoles, WORD, WORD_DASH } from "../../../test_support/text_shapes.ts";
import {
    appendCommandExecuted,
    appendCreation,
    appendFileWritten,
    appendInputAdded,
    appendInputRemoved,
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

function chainLinksOf(analysisId: string): readonly ProvenanceChainRow[] {
    return getAnalysisVerificationSnapshot(analysisId)._unsafeUnwrap()?.links ?? [];
}

function dropRowsOf(analysisId: string): Array<{ eventType: string; errorMessage: string }> {
    return db()
        ._unsafeUnwrap()
        .query<{ event_type: string; error_message: string }, [string]>(
            "SELECT event_type, error_message FROM provenance_drops WHERE analysis_id = ? ORDER BY created_at ASC, id ASC",
        )
        .all(analysisId)
        .map((r) => ({ eventType: r.event_type, errorMessage: r.error_message }));
}

const analysis: Analysis = {
    id: "a1",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    name: asStr256("My Analysis"),
    slug: "my-analysis",
    anchorId: "anchor1",
    projectId: "p1",
};

// `id` = the email the cli keys user agents by (the kernel derives the QName from `id`).
const user: ProvActor = { kind: "user", id: "alice@example.org", email: "alice@example.org" };
const system: ProvActor = { kind: "system", label: "inflexa cli", version: "0.0.1", commit: "abc1234" };
const anon: ProvActor = { kind: "anonymous" };
// The model that drove every model-driven fixture below — the vendor-qualified {provider}/{model}
// name the emitters compose from the boot-resolved id.
const model: ProvModelId = "anthropic/claude-sonnet-4-5";

function inputRef(path: string): ProvInputRef {
    return { path, isDir: false, anchorId: "anchor1" };
}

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

// A test that fails before its own cleanup must not give its key path, its anchor path, or its commit hook to the next
// test, in this file or in a file that `bun test` runs after it in the same process.
afterEach(() => {
    resetChainHeadsForTests(null);
    resetSigningForTests(null);
    setBeforeChainCommitHookForTests(null);
});

describe("PROV document building (appendCreation / appendInputAdded / appendInputRemoved)", () => {
    test("appends each action's PROV records", () => {
        const doc = freshDocument(analysis);
        appendCreation(doc, "a1", system);
        appendInputAdded(doc, "a1", user, inputRef("data.csv"), null);
        appendInputRemoved(doc, "a1", anon, inputRef("data.csv"));
        const provn = doc.unified().serialize("provn");

        expect(provn).toContain("entity(inflexa:analysis-a1");
        expect(provn).toContain("agent(inflexa:agent-system");
        // qnameSafe replaces every non-[A-Za-z0-9_-] char — so both `@` and `.` become `_`.
        expect(provn).toContain("agent(inflexa:agent-user-alice_example_org");
        expect(provn).toContain("agent(inflexa:agent-anonymous");
        expect(provn).toContain("0.0.1"); // system agent's version
        expect(provn).toContain("abc1234"); // system agent's source commit (inflexa:commit)
        expect(provn).toContain("used(inflexa:action-"); // add → used
        expect(provn).toContain("wasInvalidatedBy(inflexa:input-"); // remove → wasInvalidatedBy
    });

    test("the same input is one entity across add and remove", () => {
        const doc = freshDocument(analysis);
        appendInputAdded(doc, "a1", user, inputRef("data.csv"), null);
        appendInputRemoved(doc, "a1", user, inputRef("data.csv"));
        const ids = doc
            .unified()
            .getRecords()
            .map((r) => r.identifier?.toString() ?? "")
            .filter((id) => id.startsWith("inflexa:input-"));
        expect(new Set(ids).size).toBe(1);
    });

    test("unified() collapses an agent re-declared across actions (the B decision)", () => {
        const doc = freshDocument(analysis);
        appendInputAdded(doc, "a1", user, inputRef("a.csv"), null);
        appendInputAdded(doc, "a1", user, inputRef("b.csv"), null);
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
        expect(fileQName({ path: present(cmdPlotHeatmap.inputs[0]).path, hash: present(cmdPlotHeatmap.inputs[0]).hash })).toBe(deQn);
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

        // Second flush: a read of a project file seals a second delta link in `provenance_chain`.
        Bus.emit("inflexa", {
            type: "prov.input_used",
            analysisId: "a1",
            actor: user,
            step: { runId: "r1", stepId: "s1" },
            input: { path: "/project/s1/extra.csv", hash: "sha256:extra", source: "project" },
        });
        await flushProvenanceAsync();

        const links = chainLinksOf("a1");
        expect(links).toHaveLength(2);
        const link1 = present(links[0]);
        const link2 = present(links[1]);
        expect(link1.seq).toBe(1);
        expect(link1.prevChainHash).toBeNull();
        expect(link2.seq).toBe(2);
        expect(link2.prevChainHash).toBe(link1.chainHash);
        expect(link2.chainHash).not.toBe(link1.chainHash);
        expect(link2.chainHash).toBe(present(present(getAnalysisIntegrity("a1")._unsafeUnwrap()).chainHash));

        // Link 2's chain hash covers ONLY link 2's delta payload (O(|batch|)), chaining from H1.
        const recomputed = (await computeChainHash(link1.chainHash, link2.payloadJson))._unsafeUnwrap();
        expect(recomputed).toBe(link2.chainHash);

        // Full genesis-to-tip verification succeeds on the 2-link chain and materialized PROV holds both events.
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const sigOk = (await verifyHexDigest(kp.publicKey, link2.signature, link2.chainHash))._unsafeUnwrap();
        expect(sigOk).toBe(true);
        expect(await verifyProvenanceChain(links, kp.publicKey)).toEqual({ status: "valid" });
        expect(await verifyAnalysisIntegrity("a1")).toEqual({ status: "valid" });
        const materialized = present(getAnalysisProvenance("a1")._unsafeUnwrap());
        expect(materialized).toContain("inflexa:CreateAnalysis");
        expect(materialized).toContain("extra.csv");

        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("WAL spool survives a simulated SIGKILL before flush and seals cleanly on next init/flush (R4)", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-spool-crash-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(join(tmpDir, "prov_chain_heads.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });

        // Synchronously spooled BEFORE async flush runs.
        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(2);
        expect(chainLinksOf("a1")).toHaveLength(0);

        // Simulate SIGKILL before flush: drop all in-memory recorder state and timer.
        resetProvenanceRecorderForTests();
        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(2);

        // Next process boots and flushes -> spooled events seal into seq = 1.
        initProvenanceRecording();
        await flushProvenanceAsync();

        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(0);
        expect(chainLinksOf("a1")).toHaveLength(1);
        expect(await verifyAnalysisIntegrity("a1")).toEqual({ status: "valid" });
        const stored = present(getAnalysisProvenance("a1")._unsafeUnwrap());
        expect(stored).toContain("inflexa:CreateAnalysis");
        expect(stored).toContain("inflexa:run-run-001");

        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("events arriving mid-flush survive without loss and seal in the next link (R4, F20)", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-mid-flush-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(join(tmpDir, "prov_chain_heads.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        // Deterministic barrier: emit new events right before pass 1 commits seq = 1 (zero microtask timing luck).
        let injected = false;
        setBeforeChainCommitHookForTests((analysisId, nextSeq) => {
            if (analysisId === "a1" && nextSeq === 1 && !injected) {
                injected = true;
                Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
                Bus.emit("inflexa", { type: "prov.run_completed", analysisId: "a1", actor: system, outcome: runOutcome });
            }
        });

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();

        expect(injected).toBe(true);
        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(0);
        expect(chainLinksOf("a1")).toHaveLength(2);
        expect(await verifyAnalysisIntegrity("a1")).toEqual({ status: "valid" });
        const stored = present(getAnalysisProvenance("a1")._unsafeUnwrap());
        expect(stored).toContain("inflexa:CreateAnalysis");
        expect(stored).toContain("inflexa:run-run-001");
        expect(stored).toContain('"inflexa:status":"partial"');
        expect(stored).toContain("4200");

        setBeforeChainCommitHookForTests(null);
        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("unsigned legacy analyses.provenance upgrades losslessly to seq = 1 and clears legacy columns (R2)", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-legacy-upgrade-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(join(tmpDir, "prov_chain_heads.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        // Seed pre-signing unsigned legacy document directly in analyses.provenance.
        const legacyDoc = freshDocument(analysis);
        appendCreation(legacyDoc, "a1", system);
        db()._unsafeUnwrap().query("UPDATE analyses SET provenance = ? WHERE id = ?").run(legacyDoc.unified().serialize("json"), "a1");
        expect(await verifyAnalysisIntegrity("a1")).toEqual({ status: "unsigned" });

        // Emit a new event and flush -> upgrades atomically into seq = 1 and clears analyses.provenance.
        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
        await flushProvenanceAsync();

        expect(present(getAnalysisVerificationSnapshot("a1")._unsafeUnwrap()).legacyProvenance).toBeNull();
        const links = chainLinksOf("a1");
        expect(links).toHaveLength(1);
        expect(present(links[0]).payloadKind).toBe("delta");
        expect(present(links[0]).prevChainHash).toBeNull();
        expect(await verifyAnalysisIntegrity("a1")).toEqual({ status: "valid" });
        const stored = present(getAnalysisProvenance("a1")._unsafeUnwrap());
        expect(stored).toContain("inflexa:CreateAnalysis");
        expect(stored).toContain("inflexa:run-run-001");

        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("builder failure never crashes Bus.emit, leaves seen state clean, records provenance_drops, and marks verify incomplete (R6)", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-drop-ledger-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(join(tmpDir, "prov_chain_heads.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        // Emit an invalid file_written (generation "step" with no step ref) BEFORE any subject exists.
        expect(() => {
            Bus.emit("inflexa", {
                type: "prov.file_written",
                analysisId: "a1",
                actor: system,
                model,
                file: fileRef,
                generation: "step",
            });
        }).not.toThrow();

        const drops = dropRowsOf("a1");
        expect(drops).toHaveLength(1);
        expect(present(drops[0]).eventType).toBe("prov.file_written");
        expect(present(drops[0]).errorMessage).toContain('generation "step" requires a step ref');

        // A valid event right afterward still emits inflexa:analysis-a1 (proving seenState was NOT mutated on error).
        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
        await flushProvenanceAsync();

        const stored = present(getAnalysisProvenance("a1")._unsafeUnwrap());
        expect(stored).toContain("inflexa:analysis-a1");
        expect(stored).toContain("inflexa:run-run-001");

        const verified = await verifyAnalysisIntegrity("a1");
        expect(verified).toMatchObject({ status: "incomplete", droppedCount: 1 });

        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("corrupt stored chain or corrupt unsigned legacy row fails closed without overwriting and logs corrupt_chain drops (R7)", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-corrupt-quarantine-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(join(tmpDir, "prov_chain_heads.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);
        const analysis2: Analysis = { ...analysis, id: "a2", name: asStr256("Legacy Corrupt"), slug: "legacy-corrupt" };
        insertTestAnalysis(analysis2);

        // Case 1: corrupt payload_json inside provenance_chain (signed with valid sig over corrupt bytes).
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const corruptBytes = "{not valid prov json";
        const h1 = (await computeChainHash(null, corruptBytes))._unsafeUnwrap();
        const s1 = (await signHexDigest(kp.privateKey, h1))._unsafeUnwrap();
        commitProvenanceChainLink({
            seq: 1,
            payloadJson: corruptBytes,
            prevChainHash: null,
            chainHash: h1,
            signature: s1,
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrap();

        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
        await flushProvenanceAsync();

        // Corrupt link stays untouched, zero links appended, drop recorded, verify reports tampered.
        const links = chainLinksOf("a1");
        expect(links).toHaveLength(1);
        expect(present(links[0]).payloadJson).toBe(corruptBytes);
        expect(dropRowsOf("a1").map((d) => d.errorMessage)).toEqual(["corrupt_chain"]);
        expect(await verifyAnalysisIntegrity("a1")).toMatchObject({ status: "tampered" });

        // Case 2: corrupt unsigned legacy analyses.provenance is preserved untouched and fails closed.
        db()._unsafeUnwrap().query("UPDATE analyses SET provenance = ? WHERE id = ?").run("[]", "a2");
        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a2", actor: system, run: runRef });
        await flushProvenanceAsync();

        expect(present(getAnalysisVerificationSnapshot("a2")._unsafeUnwrap()).legacyProvenance).toBe("[]");
        expect(chainLinksOf("a2")).toHaveLength(0);
        expect(dropRowsOf("a2").map((d) => d.errorMessage)).toEqual(["corrupt_chain"]);
        expect(await verifyAnalysisIntegrity("a2")).toMatchObject({ status: "tampered" });

        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("rolled-back DB refuses to advance the external head anchor and quarantines the analysis (R3)", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-rollback-c1-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(join(tmpDir, "prov_chain_heads.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();
        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
        await flushProvenanceAsync();

        const anchorAt2 = present(readChainHeadAnchor("a1")._unsafeUnwrap());
        expect(anchorAt2.seq).toBe(2);

        // Simulate restoring an older backup of agent.db (at seq = 1) while prov_chain_heads.json remains at seq = 2.
        const conn = db()._unsafeUnwrap();
        conn.run("DROP TRIGGER trg_prov_chain_no_delete");
        conn.query("DELETE FROM provenance_chain WHERE analysis_id = ? AND seq = 2").run("a1");

        resetProvenanceRecorderForTests();
        initProvenanceRecording();

        // Attempting new events & flushes on the rolled-back DB MUST NOT advance or overwrite the anchor!
        Bus.emit("inflexa", { type: "prov.run_completed", analysisId: "a1", actor: system, outcome: runOutcome });
        await flushProvenanceAsync();
        Bus.emit("inflexa", {
            type: "prov.input_used",
            analysisId: "a1",
            actor: system,
            step: stepRef,
            input: { path: "data/x.csv", hash: "sha256:x", source: "input" },
        });
        await flushProvenanceAsync();

        expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toEqual(anchorAt2);
        expect(chainLinksOf("a1")).toHaveLength(1);
        // Cold-load ensureSeenState quarantined BEFORE spooling event 1 (F16): zero rows stranded in pending spool.
        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(0);
        expect(dropRowsOf("a1").map((d) => d.errorMessage)).toEqual(["corrupt_chain", "corrupt_chain"]);
        expect(await verifyAnalysisIntegrity("a1")).toMatchObject({ status: "tampered" });
        expect(getAnalysisProvenance("a1")._unsafeUnwrapErr()).toMatchObject({ type: "corrupt" });

        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("cross-process seq race enters retry loop, invalidates seenStates, and commits remaining spool at seq = 2 (R4, F2, F10)", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-race-f2-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(join(tmpDir, "prov_chain_heads.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const peerStartMs = 1_700_000_000_000;
        const peerSeen = seedProvSeenState("a1", [])._unsafeUnwrap();
        const peerDelta = applyProvEventDelta(
            provModel,
            peerSeen,
            { type: "run_started", analysisId: "a1", actor: system, run: { runId: "run-peer", planSummary: "Peer", startedAtMs: peerStartMs } },
            { analysisId: "a1", name: analysis.name, slug: analysis.slug },
        )._unsafeUnwrap();
        const peerHash = (await computeChainHash(null, peerDelta))._unsafeUnwrap();
        const peerSig = (await signHexDigest(kp.privateKey, peerHash))._unsafeUnwrap();

        // Inject a competing seq = 1 commit AFTER persistPendingBatch reads head = null and BEFORE
        // commitProvenanceChainLink runs, forcing the actual unique-conflict retry loop to fire.
        let attempts = 0;
        setBeforeChainCommitHookForTests((analysisId, nextSeq) => {
            if (analysisId !== "a1") return;
            attempts += 1;
            if (attempts === 1 && nextSeq === 1) {
                commitProvenanceChainLink({
                    seq: 1,
                    payloadJson: peerDelta,
                    prevChainHash: null,
                    chainHash: peerHash,
                    signature: peerSig,
                    analysisId: "a1",
                    maxPendingId: null,
                })._unsafeUnwrap();
            }
        });

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();
        setBeforeChainCommitHookForTests(null);

        // Attempt 1 hit unique conflict at seq = 1; attempt 2 reloaded head = seq 1 and committed seq = 2!
        expect(attempts).toBe(2);
        expect(chainLinksOf("a1")).toHaveLength(2);
        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(0);

        // Emit a seenStates-guarded `prov.run_started` for `run-peer` with a LATER timestamp:
        // because seenStates was invalidated on the seq conflict and rebuilt from SQLite, the
        // first-wins guard MUST preserve `peerStartMs` instead of overwriting it!
        Bus.emit("inflexa", {
            type: "prov.run_started",
            analysisId: "a1",
            actor: system,
            run: { runId: "run-peer", planSummary: "Peer", startedAtMs: peerStartMs + 99_000 },
        });
        await flushProvenanceAsync();

        expect(await verifyAnalysisIntegrity("a1")).toEqual({ status: "valid" });
        const stored = present(getAnalysisProvenance("a1")._unsafeUnwrap());
        const expectedPeerStart = new Date(peerStartMs).toISOString().replace(".000Z", "+00:00");
        const unexpectedLaterStart = new Date(peerStartMs + 99_000).toISOString().replace(".000Z", "+00:00");
        expect(stored).toContain(expectedPeerStart);
        expect(stored).not.toContain(unexpectedLaterStart);

        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("transient external head-anchor failure stays dirty and retries on next flush (R3, 05)", async () => {
        const { chmodSync, mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-anchor-retry-${uuid()}`);
        const lockedDir = join(tmpDir, "anchor-dir");
        mkdirSync(lockedDir, { recursive: true, mode: 0o700 });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(join(lockedDir, "prov_chain_heads.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        // Make anchor directory read-only so SQLite commit succeeds while recordChainHeadAnchor fails transiently.
        chmodSync(lockedDir, 0o500);
        try {
            Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
            await flushProvenanceAsync();
            expect(chainLinksOf("a1")).toHaveLength(1);
            expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toBeNull();
        } finally {
            chmodSync(lockedDir, 0o700);
        }

        // With zero new events, the next flush retries pendingAnchorSync and advances prov_chain_heads.json!
        await flushProvenanceAsync();
        const synced = readChainHeadAnchor("a1")._unsafeUnwrap();
        expect(synced?.seq).toBe(1);
        expect(synced?.chainHash).toBe(present(chainLinksOf("a1")[0]).chainHash);

        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("transient SQLite read error during onEvent preserves existing chain without quarantining (R7, F19)", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-transient-read-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(join(tmpDir, "prov_chain_heads.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();
        expect(chainLinksOf("a1")).toHaveLength(1);

        // Cold recorder + transient DB fault reading provenance_chain.
        resetProvenanceRecorderForTests();
        initProvenanceRecording();
        const conn = db()._unsafeUnwrap();
        conn.run("ALTER TABLE provenance_chain RENAME TO provenance_chain_unavailable");
        try {
            Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
        } finally {
            conn.run("ALTER TABLE provenance_chain_unavailable RENAME TO provenance_chain");
        }

        // The transient error recorded a drop, left seq = 1 intact, and did NOT quarantine the analysis.
        expect(dropRowsOf("a1").map((d) => d.errorMessage)).toEqual(["storage_read_failed: query_failed"]);
        Bus.emit("inflexa", { type: "prov.run_completed", analysisId: "a1", actor: system, outcome: runOutcome });
        await flushProvenanceAsync();

        expect(chainLinksOf("a1")).toHaveLength(2);
        expect(await verifyAnalysisIntegrity("a1")).toMatchObject({ status: "incomplete", droppedCount: 1 });

        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("O(|batch|) incremental flush keeps every chain link payload bounded across 100 flushes (R4, F20)", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-scale-test-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(join(tmpDir, "prov_chain_heads.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        for (let i = 0; i < 100; i++) {
            Bus.emit("inflexa", {
                type: "prov.step_completed",
                analysisId: "a1",
                actor: system,
                outcome: { runId: "run-scale", stepId: `step-${i}`, status: "completed", completedAtMs: 1_700_000_000_000 + i * 1000, durationMs: 500 },
                model,
            });
            await flushProvenanceAsync();
        }

        const links = chainLinksOf("a1");
        expect(links).toHaveLength(100);
        // Link 100 must remain a bounded single-step delta (< 4 KB), NOT an O(N) full-document snapshot (~50+ KB).
        const firstBytes = present(links[0]).payloadJson.length;
        const lastBytes = present(links[99]).payloadJson.length;
        expect(lastBytes).toBeLessThan(4096);
        expect(lastBytes).toBeLessThan(firstBytes * 2);
        expect(await verifyAnalysisIntegrity("a1")).toEqual({ status: "valid" });

        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("crash between SQLite commit and anchor write reconciles prov_chain_heads.json durably on restart without generating a keypair (24, R3)", async () => {
        const { existsSync: fileExists, mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-anchor-crash-24-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        const keyPath = join(tmpDir, "prov_key.json");
        const anchorPath = join(tmpDir, "prov_chain_heads.json");
        resetSigningForTests(keyPath);
        resetChainHeadsForTests(anchorPath);

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();
        const anchorAt1 = present(readChainHeadAnchor("a1")._unsafeUnwrap());
        expect(anchorAt1.seq).toBe(1);

        // Seal seq = 2 into SQLite, then roll prov_chain_heads.json back to seq = 1 (simulating SIGKILL between SQLite commit and anchor write).
        Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
        await flushProvenanceAsync();
        const link2 = present(chainLinksOf("a1")[1]);
        const { writeFileSync: wf } = await import("node:fs");
        wf(anchorPath, JSON.stringify({ version: 1, heads: { a1: anchorAt1 } }), { mode: 0o600 });

        // Simulate fresh process restart: wipe all in-memory recorder state AND remove prov_key.json to prove anchor-only sync generates no key.
        resetProvenanceRecorderForTests();
        rmSync(keyPath, { force: true });
        resetSigningForTests(keyPath);
        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(0);

        recoverPendingProvenance();
        await flushProvenanceAsync();

        // Stale anchor caught up durably to seq = 2 without creating prov_key.json!
        expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toEqual({ seq: 2, chainHash: link2.chainHash });
        expect(fileExists(keyPath)).toBe(false);

        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("concurrent onEvent spooled while awaiting pendingAnchorSync retry is not stranded when dirty clears (DB-22, R3, R4)", async () => {
        const { chmodSync, mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-anchor-dirty-db22-${uuid()}`);
        const anchorDir = join(tmpDir, "anchor-dir");
        mkdirSync(anchorDir, { recursive: true, mode: 0o700 });
        const anchorPath = join(anchorDir, "prov_chain_heads.json");
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(anchorPath);

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        // Fail anchor write transiently on seq = 1 so `a1` enters `pendingAnchorSync`.
        chmodSync(anchorDir, 0o500);
        try {
            Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
            await flushProvenanceAsync();
            expect(chainLinksOf("a1")).toHaveLength(1);
            expect(readChainHeadAnchor("a1")._unsafeUnwrap()).toBeNull();
        } finally {
            chmodSync(anchorDir, 0o700);
        }

        // Hold the anchor lock file while flush enters `await recordChainHeadAnchor`, emit a new
        // event during that await, then release the lock. The new event MUST seal into seq = 2!
        const { flushPromise } = (
            await withTokenFileLock(`${anchorPath}.lock`, { waitMs: 2_000, pollMs: 10, staleMs: 30_000, ensureParentDir: true }, async () => {
                const p = flushProvenanceAsync();
                // Yield so persistPendingBatch enters `recordChainHeadAnchor` and blocks on the lock.
                await Bun.sleep(40);
                Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
                return { flushPromise: p };
            })
        )._unsafeUnwrap();

        await flushPromise;

        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(0);
        expect(chainLinksOf("a1")).toHaveLength(2);
        expect(readChainHeadAnchor("a1")._unsafeUnwrap()?.seq).toBe(2);
        expect(await verifyAnalysisIntegrity("a1")).toEqual({ status: "valid" });

        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("global anchor_corrupt fails closed without inserting unknown analysis IDs into corruptAnalyses (F33, R7)", async () => {
        const { mkdirSync, rmSync, writeFileSync: wf } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-anchor-corrupt-f33-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        const anchorPath = join(tmpDir, "prov_chain_heads.json");
        wf(anchorPath, "{not valid json", { mode: 0o600 });
        resetChainHeadsForTests(anchorPath);

        expect(getAnalysisProvenance("ghost-1")._unsafeUnwrapErr().type).toBe("corrupt");
        expect(isAnalysisQuarantined("ghost-1")).toBe(false);

        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "ghost-2", actor: system });
        expect(isAnalysisQuarantined("ghost-2")).toBe(false);

        resetChainHeadsForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("concurrent deleteAnalysis on an already-anchored analysis during flush never triggers false rollback or leaks quarantine (DB-25, F32)", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-delete-race-f32-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        const anchorPath = join(tmpDir, "prov_chain_heads.json");
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(anchorPath);

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        // Anchor seq = 1 first so `existing !== undefined` when seq = 2 races with deletion.
        Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: "a1", actor: system });
        await flushProvenanceAsync();
        expect(readChainHeadAnchor("a1")._unsafeUnwrap()?.seq).toBe(1);

        // Hold the anchor lock while seq = 2 commits to SQLite and blocks entering `recordChainHeadAnchor`;
        // delete the analysis row in SQLite BEFORE releasing the lock (simulating delete before pruneChainHeadAnchor).
        const { flushPromise } = (
            await withTokenFileLock(`${anchorPath}.lock`, { waitMs: 2_000, pollMs: 10, staleMs: 30_000, ensureParentDir: true }, async () => {
                Bus.emit("inflexa", { type: "prov.run_started", analysisId: "a1", actor: system, run: runRef });
                const p = flushProvenanceAsync();
                // Wait deterministically for seq = 2 to commit in SQLite before deleting the parent analysis.
                const deadline = Date.now() + 2_000;
                while (chainLinksOf("a1").length < 2 && Date.now() < deadline) {
                    await Bun.sleep(5);
                }
                expect(chainLinksOf("a1")).toHaveLength(2);
                deleteAnalysis("a1")._unsafeUnwrap();
                return { flushPromise: p };
            })
        )._unsafeUnwrap();

        await flushPromise;

        // `recordChainHeadAnchor` saw `analysisExists: false` -> ok(undefined), zero false rollback, zero quarantine leak!
        expect(isAnalysisQuarantined("a1")).toBe(false);

        resetChainHeadsForTests(null);
        resetSigningForTests(null);
        rmSync(tmpDir, { recursive: true, force: true });
    });

    test("recordDrop normalizes empty error descriptions so provenance_drops CHECK constraint never drops the drop (F33, R6)", async () => {
        const { mkdirSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const { randomUUIDv7: uuid } = await import("bun");

        const tmpDir = join(tmpdir(), `prov-empty-drop-f33-${uuid()}`);
        mkdirSync(tmpDir, { recursive: true });
        resetSigningForTests(join(tmpDir, "prov_key.json"));
        resetChainHeadsForTests(join(tmpDir, "prov_chain_heads.json"));

        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);

        // The fault rides a property that no event type declares. A declared field that throws also throws in each
        // other bus subscriber that reads it, for example the bus log that the product always subscribes, and
        // `Bus.emit` then throws before the recorder runs. Only the envelope strip of the recorder copies each
        // property. `describeCause` describes the thrown `{ type: "" }` as `""`.
        const faultyEvent: { type: "prov.run_started"; analysisId: string; actor: ProvActor; run: ProvRunRef } = {
            type: "prov.run_started",
            analysisId: "a1",
            actor: system,
            run: runRef,
        };
        Object.defineProperty(faultyEvent, "fault", {
            enumerable: true,
            get(): never {
                const emptyTypedError: unknown = { type: "" };
                throw emptyTypedError;
            },
        });
        expect(() => Bus.emit("inflexa", faultyEvent)).not.toThrow();

        const drops = dropRowsOf("a1");
        expect(drops).toHaveLength(1);
        expect(present(drops[0]).errorMessage).toBe("unknown provenance error");

        resetChainHeadsForTests(null);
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
        Bus.emit("inflexa", { type: "prov.step_completed", analysisId: "a1", actor: system, outcome: stepOutcome, model });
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
        Bus.emit("inflexa", { type: "prov.step_completed", analysisId: "a1", actor: system, outcome: stepOutcome, model });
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
    // unpersistable — the last-write-wins policy (PROV_UNIFY_OPTIONS) degrades it to keep-last-plus-log,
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

        // Seed seq = 1 with a document a defect would produce: two same-QName run activities
        // whose start times DIFFER. Serialize RAW (no unify) so BOTH records survive into the bytes —
        // this is the poisoned state the keep-last policy must tolerate. Under the default "throw" the
        // merge would throw on every read/flush.
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const poisoned = freshDocument(analysis);
        poisoned.activity("inflexa:run-run-001", "2023-11-14T22:13:20.000Z", undefined, { "prov:type": "inflexa:Run" });
        poisoned.activity("inflexa:run-run-001", "2000-01-01T00:00:00.000Z", undefined, { "prov:type": "inflexa:Run" });
        const poisonedJson = poisoned.serialize("json");
        const seedHash = (await computeChainHash(null, poisonedJson))._unsafeUnwrap();
        const seedSig = (await signHexDigest(kp.privateKey, seedHash))._unsafeUnwrap();
        commitProvenanceChainLink({
            seq: 1,
            payloadJson: poisonedJson,
            prevChainHash: null,
            chainHash: seedHash,
            signature: seedSig,
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrap();

        // A later event seeds from that stored link and seals seq = 2 through the recorder.
        Bus.emit("inflexa", { type: "prov.run_completed", analysisId: "a1", actor: system, outcome: runOutcome });
        await flushProvenanceAsync();

        const stored = getAnalysisProvenance("a1")._unsafeUnwrap();
        expect(stored).not.toBeNull();
        const json = parsedJson(present(stored), provJsonSchema);
        // The last-recorded start time survives the merge (parsed to epoch-ms to normalize the offset).
        expect(Date.parse(present(present(present(json.activity)["inflexa:run-run-001"])["prov:startTime"]))).toBe(Date.parse("2000-01-01T00:00:00.000Z"));
        // The flush actually persisted — the integrity chain advanced to seq = 2 off the seed.
        const integrity = getAnalysisIntegrity("a1")._unsafeUnwrap();
        expect(present(integrity).chainHash).not.toBe(seedHash);
        expect(present(integrity).signature).not.toBe(seedSig);
        expect(await verifyAnalysisIntegrity("a1")).toEqual({ status: "valid" });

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

    // The suite shares one process, thus a file that survives a failing case would make a later
    // read of the identity see a session that the later case never asked for.
    afterEach(() => rmSync(env.authPath, { force: true }));

    test("a stored session derives an opaque hashed-sub user actor with zero email PII (R9)", () => {
        const expectedHex = new Bun.CryptoHasher("sha256").update("auth0|1").digest("hex").slice(0, 16);
        writeStoredSession({ sub: "auth0|1", email: "ada@example.com", name: "Ada" });
        const actor = currentUserActor();
        expect(actor).toEqual({ kind: "user", id: `u-${expectedHex}` });
        expect("email" in actor).toBe(false);

        // Changing the email for the same sub keeps the exact same opaque actor id.
        writeStoredSession({ sub: "auth0|1", email: "ada-new@hospital.org", name: "Ada" });
        expect(currentUserActor()).toEqual(actor);
    });

    test("an email-shaped enterprise SAML sub stays opaque and passes auditProvPhi natively without --deidentify (R9)", () => {
        writeStoredSession({ sub: "samlp|okta|alice@hospital.org", email: "alice@hospital.org" });
        const actor = currentUserActor();
        expect(actor.kind).toBe("user");
        if (actor.kind === "user") {
            expect(actor.id.startsWith("u-")).toBe(true);
            expect(isLowerHex(actor.id.slice(2), 16)).toBe(true);
            expect(actor.id).not.toContain("alice");
            expect(actor.id).not.toContain("@");
            expect(actor.email).toBeUndefined();
        }

        const doc = freshDocument(analysis);
        appendCreation(doc, "a1", actor);
        const json = doc.unified().serialize("json");
        expect(json).not.toContain("alice@hospital.org");
        expect(json).not.toContain("inflexa:email");
        const report = auditProvPhi(json)._unsafeUnwrap();
        expect(report.passed).toBe(true);
        expect(report.findings).toEqual([]);
    });

    test("a session missing sub falls back to anonymous even when email is present (R9)", () => {
        writeStoredSession({ email: "ada@example.com", name: "Ada" });
        expect(currentUserActor()).toEqual({ kind: "anonymous" });
    });

    test("no stored session gives the anonymous actor", () => {
        expect(currentUserActor()).toEqual({ kind: "anonymous" });
    });
});

describe("getAnalysisProvenance & getAnalysisIntegrity materialization (R4, R7)", () => {
    beforeEach(() => {
        freshDb();
        insertAnchor({ id: "anchor1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/x", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(analysis);
    });

    test("handles unknown ids, empty analyses, and unsigned legacy fallback", () => {
        expect(getAnalysisProvenance("ghost")._unsafeUnwrap()).toBeNull();
        expect(getAnalysisIntegrity("ghost")._unsafeUnwrap()).toBeNull();

        expect(getAnalysisProvenance("a1")._unsafeUnwrap()).toBeNull();
        expect(getAnalysisIntegrity("a1")._unsafeUnwrap()).toEqual({
            provenance: null,
            prevChainHash: null,
            chainHash: null,
            signature: null,
        });

        db()._unsafeUnwrap().run(`UPDATE analyses SET provenance = '{"prefix":{}}' WHERE id = 'a1'`);
        expect(getAnalysisProvenance("a1")._unsafeUnwrap()).toBe('{"prefix":{}}');
        expect(getAnalysisIntegrity("a1")._unsafeUnwrap()).toEqual({
            provenance: '{"prefix":{}}',
            prevChainHash: null,
            chainHash: null,
            signature: null,
        });
    });

    test("materializes multi-link delta chains byte-identically to monolithic recording", async () => {
        let actionCounter = 0;
        const fixedNow = (): Date => new Date("2026-12-18T10:00:00.000Z");
        const modelA = createProvDocumentModel({ mintActionId: () => `act-${++actionCounter}`, now: fixedNow });
        let monoCounter = 0;
        const modelB = createProvDocumentModel({ mintActionId: () => `act-${++monoCounter}`, now: fixedNow });

        const actor = { kind: "user" as const, id: "u-0123456789abcdef" };
        const subject = { analysisId: "a1", name: "a1", slug: "a1" };
        const events: ProvEvent[] = [
            { type: "analysis_created", analysisId: "a1", actor },
            { type: "run_started", analysisId: "a1", actor, run: { runId: "run-1", planSummary: "QC", startedAtMs: 1_700_000_000_000 } },
            {
                type: "step_completed",
                analysisId: "a1",
                actor,
                model: "anthropic/claude-opus-4-8",
                outcome: { runId: "run-1", stepId: "s1", status: "completed", completedAtMs: 1_700_000_005_000, durationMs: 5000 },
            },
            {
                type: "run_completed",
                analysisId: "a1",
                actor,
                outcome: { runId: "run-1", status: "completed", completedAtMs: 1_700_000_010_000, durationMs: 10000 },
            },
        ];

        const monoDoc = modelB.freshDocument(subject);
        for (const ev of events) applyProvEvent(modelB, monoDoc, ev);
        const expectedJson = monoDoc.unified(PROV_UNIFY_OPTIONS).serialize("json");

        const seen = seedProvSeenState("a1", [])._unsafeUnwrap();
        const deltas = events.map((ev) => applyProvEventDelta(modelA, seen, ev, subject)._unsafeUnwrap());
        const batch1 = mergeProvChunks(deltas.slice(0, 2))._unsafeUnwrap();
        const h1 = (await computeChainHash(null, batch1))._unsafeUnwrap();
        commitProvenanceChainLink({
            seq: 1,
            createdAt: 100,
            payloadJson: batch1,
            prevChainHash: null,
            chainHash: h1,
            signature: "sig-1",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrap();

        const batch2 = mergeProvChunks(deltas.slice(2, 4))._unsafeUnwrap();
        const h2 = (await computeChainHash(h1, batch2))._unsafeUnwrap();
        commitProvenanceChainLink({
            seq: 2,
            createdAt: 200,
            payloadJson: batch2,
            prevChainHash: h1,
            chainHash: h2,
            signature: "sig-2",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrap();

        expect(getAnalysisProvenance("a1")._unsafeUnwrap()).toBe(expectedJson);
        expect(getAnalysisIntegrity("a1")._unsafeUnwrap()).toEqual({
            provenance: expectedJson,
            prevChainHash: h1,
            chainHash: h2,
            signature: "sig-2",
        });
    });

    test("corrupt chunk, corrupt legacy row, unsealed spool, and eviction fail closed with distinct errors (R4, R6, R7)", () => {
        // Corrupt unsigned legacy row fails closed.
        db()._unsafeUnwrap().run(`UPDATE analyses SET provenance = '[]' WHERE id = 'a1'`);
        expect(getAnalysisProvenance("a1")._unsafeUnwrapErr()).toMatchObject({ type: "corrupt" });
        evictAnalysisProvenanceState("a1");

        // Clean unsigned legacy row + unsealed pending spool fails closed with `unsealed`.
        db()._unsafeUnwrap().run(`UPDATE analyses SET provenance = '{"prefix":{}}' WHERE id = 'a1'`);
        appendPendingProvenanceEvent("a1", '{"prefix":{}}')._unsafeUnwrap();
        expect(getAnalysisProvenance("a1")._unsafeUnwrapErr()).toMatchObject({ type: "unsealed", pendingCount: 1 });
        db()._unsafeUnwrap().run(`DELETE FROM provenance_pending_events WHERE analysis_id = 'a1'`);
        db()._unsafeUnwrap().run(`UPDATE analyses SET provenance = NULL WHERE id = 'a1'`);

        // Corrupt chunk in provenance_chain fails closed with `corrupt`.
        commitProvenanceChainLink({
            seq: 1,
            payloadJson: "{not-valid-json",
            prevChainHash: null,
            chainHash: "h1",
            signature: "s1",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrap();

        expect(getAnalysisProvenance("a1")._unsafeUnwrapErr()).toMatchObject({ type: "corrupt" });
        expect(getAnalysisIntegrity("a1")._unsafeUnwrapErr()).toMatchObject({ type: "corrupt" });
    });
});
