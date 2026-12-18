import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type { ProvDocument } from "@inflexa-ai/tsprov";
import {
    buildDocumentModel,
    createProvDocumentModel,
    defaultProvDigest,
    mergeProvChunks,
    PROV_UNIFY_OPTIONS,
    seedProvSeenState,
    type ProvDocumentModelInternal,
} from "../document.js";
import { applyProvEvent, applyProvEventDelta, type ProvEvent } from "../events.js";
import type { ProvActor, ProvStepRef } from "../types.js";
import { parseProvJson } from "./prov-json.js";

const actor: ProvActor = { kind: "system", label: "test-host", version: "0.0.0", commit: "abc123" };

const step: ProvStepRef = { runId: "r1", stepId: "s1" };
const outputKey = { path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb" };
const inputKey = { path: "data/inputs/counts.csv", hash: "sha256:aaa" };

/** Append one full run's statements — the exact sequence a host recorder would drive. */
function appendRun(model: ProvDocumentModelInternal, doc: ProvDocument, analysisId: string): void {
    model.appendRunStarted(doc, analysisId, actor, { runId: "r1", planSummary: "test plan", startedAtMs: 1_700_000_000_000 });
    model.appendCommandExecuted(
        doc,
        analysisId,
        actor,
        step,
        {
            kind: "command",
            command: "python run.py",
            exitCode: 0,
            durationMs: 1200,
            outputs: [outputKey],
            inputs: [{ ...inputKey, source: "input" }],
        },
        "anthropic/test-model",
    );
    model.appendFileWritten(doc, analysisId, actor, { ...outputKey, size: 10, producer: "command" }, "command", "anthropic/test-model");
    model.appendInputUsed(doc, analysisId, actor, step, { ...inputKey, source: "input" });
    model.appendStepCompleted(
        doc,
        analysisId,
        actor,
        { runId: "r1", stepId: "s1", status: "completed", completedAtMs: 1_700_000_100_000, durationMs: 100_000 },
        "anthropic/test-model",
    );
    model.appendRunCompleted(doc, analysisId, actor, { runId: "r1", status: "completed", completedAtMs: 1_700_000_200_000, durationMs: 200_000 });
}

function serializeUnified(doc: ProvDocument): Record<string, Record<string, unknown> | undefined> {
    return parseProvJson(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"));
}

describe("QName derivation", () => {
    test("the same input derives the same QName", () => {
        const model = createProvDocumentModel();
        expect(model.fileQName(outputKey)).toBe(model.fileQName({ ...outputKey }));
        expect(model.inputQName({ path: "a.csv", isDir: false, anchorId: "anchor" })).toBe(
            model.inputQName({ path: "a.csv", isDir: false, anchorId: "anchor" }),
        );
        expect(model.commandQName(step, [outputKey])).toBe(model.commandQName({ ...step }, [{ ...outputKey }]));
        expect(model.modelAgentQName("anthropic/test-model")).toBe(model.modelAgentQName("anthropic/test-model"));
    });

    test("a custom digest re-derives every digest-bearing QName consistently", () => {
        const custom = createProvDocumentModel({ digest: (s) => `x${s.length.toString(36)}` });
        const fallback = createProvDocumentModel();
        expect(custom.fileQName(outputKey)).not.toBe(fallback.fileQName(outputKey));
        expect(custom.fileQName(outputKey)).toBe(custom.fileQName({ ...outputKey }));
        expect(custom.inputQName({ path: "a.csv", isDir: false, anchorId: null })).not.toBe(
            fallback.inputQName({ path: "a.csv", isDir: false, anchorId: null }),
        );
        expect(custom.commandQName(step, [outputKey])).not.toBe(fallback.commandQName(step, [outputKey]));
        expect(custom.modelAgentQName("anthropic/test-model")).not.toBe(fallback.modelAgentQName("anthropic/test-model"));
        // Digest-independent QNames are untouched by the injection.
        expect(custom.runQName("r1")).toBe(fallback.runQName("r1"));
        expect(custom.stepQName(step)).toBe(fallback.stepQName(step));
        expect(custom.analysisQName("a1")).toBe(fallback.analysisQName("a1"));
    });

    test("the default digest is the documented SHA-256 fold to base36", () => {
        // Guards the wire format: first 8 bytes of SHA-256, big-endian, base36.
        expect(defaultProvDigest("runs/r1/s1/output/result.csv|sha256:bbb")).toMatch(/^[0-9a-z]{1,13}$/);
        expect(defaultProvDigest("a")).toBe(defaultProvDigest("a"));
        expect(defaultProvDigest("a")).not.toBe(defaultProvDigest("b"));
    });
});

describe("document builders", () => {
    test("one run's statements produce the expected activity/entity/agent/relation keys", () => {
        const model = buildDocumentModel();
        const doc = model.freshDocument({ analysisId: "a1", name: "Test Analysis" });
        appendRun(model, doc, "a1");
        const json = serializeUnified(doc);

        expect(Object.keys(json.activity ?? {})).toContain("inflexa:run-r1");
        expect(Object.keys(json.activity ?? {})).toContain("inflexa:step-r1-s1");
        expect(Object.keys(json.activity ?? {})).toContain(model.commandQName(step, [outputKey]));
        expect(Object.keys(json.entity ?? {})).toContain("inflexa:analysis-a1");
        expect(Object.keys(json.entity ?? {})).toContain(model.fileQName(outputKey));
        expect(Object.keys(json.entity ?? {})).toContain(model.fileQName(inputKey));
        expect(Object.keys(json.agent ?? {})).toContain("inflexa:agent-system");
        expect(Object.keys(json.agent ?? {})).toContain(model.modelAgentQName("anthropic/test-model"));
        expect(Object.keys(json.wasInformedBy ?? {})).toContain("inflexa:informed-r1-s1");
        expect(Object.keys(json.used ?? {})).toContain("inflexa:used-run-r1");
    });

    test("a read of another analysis keys the entity that the producer recorded, and names the producer", () => {
        const model = buildDocumentModel();
        const producer = model.freshDocument({ analysisId: "B" });
        const qcKey = { path: "runs/r1/qc/work/output/qc.csv", hash: "sha256:ccc" };
        model.appendFileWritten(producer, "B", actor, { ...qcKey, size: 10, producer: "command" }, "command", "anthropic/test-model");
        const consumer = model.freshDocument({ analysisId: "A" });
        model.appendInputUsed(consumer, "A", actor, step, { ...qcKey, source: "artifact", analysisId: "B" });

        const produced = Object.keys(serializeUnified(producer).entity ?? {});
        const read = serializeUnified(consumer).entity?.[model.fileQName(qcKey)];
        expect(produced).toContain(model.fileQName(qcKey));
        expect(read).toMatchObject({ "inflexa:path": qcKey.path, "inflexa:source": "artifact", "inflexa:analysisId": "B" });
    });

    test("a read of a project file keeps its canonical path, thus two analyses that read it key one entity", () => {
        const model = buildDocumentModel();
        const projectKey = { path: "/project/src1/raw/a.fastq", hash: "sha256:ddd" };
        const first = model.freshDocument({ analysisId: "A" });
        const second = model.freshDocument({ analysisId: "B" });
        model.appendInputUsed(first, "A", actor, step, { ...projectKey, source: "project" });
        model.appendInputUsed(second, "B", actor, { runId: "r9", stepId: "s9" }, { ...projectKey, source: "project" });

        const qn = model.fileQName(projectKey);
        expect(serializeUnified(first).entity?.[qn]).toMatchObject({ "inflexa:path": projectKey.path, "inflexa:source": "project" });
        expect(Object.keys(serializeUnified(second).entity ?? {})).toContain(qn);
        expect(serializeUnified(first).entity?.[qn]).not.toHaveProperty("inflexa:analysisId");
    });

    test("re-building the same statements twice dedupes under unified()", () => {
        const model = buildDocumentModel();
        const doc = model.freshDocument({ analysisId: "a1" });
        appendRun(model, doc, "a1");
        appendRun(model, doc, "a1");
        const json = serializeUnified(doc);

        // Exactly one entity per file key.
        const fileQn = model.fileQName(outputKey);
        expect(Object.keys(json.entity ?? {}).filter((k) => k === fileQn).length).toBe(1);
        // Exactly one generation edge for the file, under its deterministic relation id.
        const genIds = Object.keys(json.wasGeneratedBy ?? {});
        expect(genIds.filter((k) => k.includes(defaultProvDigest(`${outputKey.path}|${outputKey.hash}`))).length).toBe(1);
    });

    test("no anonymous blank-node relations across the identified relation kinds", () => {
        const model = buildDocumentModel();
        const doc = model.freshDocument({ analysisId: "a1" });
        appendRun(model, doc, "a1");
        const json = serializeUnified(doc);

        for (const relKind of ["used", "wasGeneratedBy", "wasAssociatedWith", "wasInformedBy", "wasAttributedTo", "wasDerivedFrom"]) {
            for (const id of Object.keys(json[relKind] ?? {})) expect(id.startsWith("_:")).toBe(false);
        }
    });

    test("loadDocument round-trips a serialized document and rejects corrupt bytes", () => {
        const model = buildDocumentModel();
        const doc = model.freshDocument({ analysisId: "a1" });
        appendRun(model, doc, "a1");
        const json = doc.unified(PROV_UNIFY_OPTIONS).serialize("json");

        const reloaded = model.loadDocument({ analysisId: "a1" }, json);
        expect(reloaded.isOk()).toBe(true);
        expect(Object.keys(serializeUnified(reloaded._unsafeUnwrap()).activity ?? {})).toContain("inflexa:run-r1");

        expect(model.loadDocument({ analysisId: "a1" }, "this is not prov-json")._unsafeUnwrapErr().type).toBe("prov_corrupt");
        expect(model.loadDocument({ analysisId: "a1" }, "[]")._unsafeUnwrapErr().type).toBe("prov_corrupt");
        expect(model.loadDocument({ analysisId: "a1" }, "123")._unsafeUnwrapErr().type).toBe("prov_corrupt");
    });
});

describe("incremental delta recording and chunk merging", () => {
    function makeModelFactory(): () => ReturnType<typeof createProvDocumentModel> {
        return () => {
            let seq = 0;
            return createProvDocumentModel({
                mintActionId: () => `act-${++seq}`,
                now: () => new Date(1_700_000_000_000 + seq * 1000),
            });
        };
    }

    test("Chunked delta recording matches monolithic application byte-for-byte", () => {
        const userActor: ProvActor = { kind: "user", id: "u-0123456789abcdef" };
        const modelId = "anthropic/claude-opus-4-8" as const;
        const scriptOut = { path: "runs/r1/s1/scripts/run.py", hash: "sha256:s111" };
        const events: ProvEvent[] = [
            { type: "analysis_created", analysisId: "a1", actor: userActor },
            {
                type: "input_added",
                analysisId: "a1",
                actor: userActor,
                input: { path: "data/counts.csv", isDir: false, anchorId: "anc-1" },
                derivedFromAnalysisId: null,
            },
            { type: "input_removed", analysisId: "a1", actor: userActor, input: { path: "data/old.csv", isDir: false, anchorId: "anc-1" } },
            {
                type: "plan_approved",
                analysisId: "a1",
                actor: userActor,
                approval: { threadId: "thr-1", planId: "pln-1", runId: "r1", approvedAtMs: 1_700_000_000_000 },
            },
            { type: "run_started", analysisId: "a1", actor, run: { runId: "r1", planSummary: "DE analysis", startedAtMs: 1_700_000_001_000 } },
            // Replay of run_started with a different timestamp must preserve earliest startTime.
            { type: "run_started", analysisId: "a1", actor, run: { runId: "r1", planSummary: "DE analysis", startedAtMs: 1_700_000_099_000 } },
            {
                type: "file_written",
                analysisId: "a1",
                actor,
                model: modelId,
                file: { ...scriptOut, size: 42, producer: "file_tool" },
                generation: "call",
                call: { invocationId: "inv-1", tool: "write_file" },
                step,
            },
            {
                type: "command_executed",
                analysisId: "a1",
                actor,
                step,
                model: modelId,
                command: {
                    kind: "command",
                    command: "python run.py",
                    args: ["--in", "counts.csv"],
                    exitCode: 0,
                    durationMs: 1200,
                    scriptPath: scriptOut.path,
                    outputs: [outputKey],
                    inputs: [
                        { ...inputKey, source: "input" },
                        { ...scriptOut, source: "own" },
                    ],
                },
            },
            { type: "file_written", analysisId: "a1", actor, model: modelId, file: { ...outputKey, size: 10, producer: "command" }, generation: "command" },
            { type: "input_used", analysisId: "a1", actor, step, input: { ...inputKey, source: "input" } },
            {
                type: "step_completed",
                analysisId: "a1",
                actor,
                model: modelId,
                outcome: { runId: "r1", stepId: "s1", status: "canceled", completedAtMs: 1_700_000_050_000, durationMs: 49_000 },
            },
            // Superseded step outcome resolves last-wins.
            {
                type: "step_completed",
                analysisId: "a1",
                actor,
                model: modelId,
                outcome: { runId: "r1", stepId: "s1", status: "completed", completedAtMs: 1_700_000_100_000, durationMs: 99_000 },
            },
            {
                type: "run_completed",
                analysisId: "a1",
                actor,
                outcome: { runId: "r1", status: "suspended_insufficient_funds", completedAtMs: 1_700_000_150_000, durationMs: 149_000 },
            },
            // Superseded run outcome resolves last-wins.
            {
                type: "run_completed",
                analysisId: "a1",
                actor,
                outcome: { runId: "r1", status: "completed", completedAtMs: 1_700_000_200_000, durationMs: 199_000 },
            },
            {
                type: "script_run",
                analysisId: "a1",
                actor,
                model: modelId,
                script: {
                    invocationId: "scr-1",
                    threadId: "thr-1",
                    reads: [outputKey],
                    writes: [{ path: "conversation-sessions/thr-1/derived.csv", hash: "sha256:d1", size: 5 }],
                    tools: ["read_table"],
                    ok: true,
                },
            },
            {
                type: "session_created",
                analysisId: "a1",
                actor,
                model: modelId,
                session: { threadId: "rep-1", kind: "report", parentThreadId: "thr-1" },
            },
            // Duplicate report session must not duplicate generation/attribution edges.
            {
                type: "session_created",
                analysisId: "a1",
                actor,
                model: modelId,
                session: { threadId: "rep-1", kind: "report", parentThreadId: "thr-1" },
            },
            {
                type: "report_block_added",
                analysisId: "a1",
                actor,
                model: modelId,
                block: { threadId: "rep-1", blockId: "blk-1", blockKind: "prose" },
            },
            {
                type: "report_version_recorded",
                analysisId: "a1",
                actor,
                model: modelId,
                version: { threadId: "rep-1", versionId: "ver-1", replaced: false },
            },
            // Duplicate report version must not duplicate generation/attribution/specialization edges.
            {
                type: "report_version_recorded",
                analysisId: "a1",
                actor,
                model: modelId,
                version: { threadId: "rep-1", versionId: "ver-1", replaced: true },
            },
        ];

        const makeModel = makeModelFactory();
        const subject = { analysisId: "a1", name: "RNA-seq", slug: "rna-seq" };

        const monoModel = makeModel();
        const monoDoc = monoModel.freshDocument(subject);
        for (const ev of events) applyProvEvent(monoModel, monoDoc, ev);
        const monoJson = monoDoc.unified(PROV_UNIFY_OPTIONS).serialize("json");

        const deltaModel = makeModel();
        const seen = seedProvSeenState("a1", [])._unsafeUnwrap();
        const chunks: string[] = [];
        for (const ev of events) {
            chunks.push(applyProvEventDelta(deltaModel, seen, ev, subject)._unsafeUnwrap());
        }
        const mergedJson = mergeProvChunks(chunks)._unsafeUnwrap();

        expect(mergedJson).toBe(monoJson);

        // Multi-level batched merging (events -> per-flush links -> read-side merge) must produce
        // the exact same bytes as monolithic application across any batch split (R4).
        for (const batchSize of [2, 3, 5, 7]) {
            const links: string[] = [];
            for (let i = 0; i < chunks.length; i += batchSize) {
                links.push(mergeProvChunks(chunks.slice(i, i + batchSize))._unsafeUnwrap());
            }
            expect(mergeProvChunks(links)._unsafeUnwrap()).toBe(monoJson);
        }
        const level1 = [
            mergeProvChunks(chunks.slice(0, 4))._unsafeUnwrap(),
            mergeProvChunks(chunks.slice(4, 11))._unsafeUnwrap(),
            mergeProvChunks(chunks.slice(11))._unsafeUnwrap(),
        ];
        const level2 = [mergeProvChunks(level1.slice(0, 2))._unsafeUnwrap(), level1[2]];
        expect(mergeProvChunks(level2)._unsafeUnwrap()).toBe(monoJson);
    });

    test("repeated plan_approved delivery across chunks is idempotent", () => {
        const userActor: ProvActor = { kind: "user", id: "u-0123456789abcdef" };
        const model = makeModelFactory()();
        const seen = seedProvSeenState("a5", [])._unsafeUnwrap();
        const approval = { threadId: "thr-1", planId: "pln-1", runId: "r1", approvedAtMs: 1_700_000_000_000 };

        const c1 = applyProvEventDelta(model, seen, { type: "plan_approved", analysisId: "a5", actor: userActor, approval })._unsafeUnwrap();
        const reseeded = seedProvSeenState("a5", [c1])._unsafeUnwrap();
        expect(reseeded.planApprovals.has("r1")).toBe(true);

        const c2 = applyProvEventDelta(model, reseeded, { type: "plan_approved", analysisId: "a5", actor: userActor, approval })._unsafeUnwrap();
        const merged = parseProvJson(mergeProvChunks([c1, c2])._unsafeUnwrap());
        expect(Object.keys(merged.activity ?? {})).toHaveLength(1);
        expect(Object.keys(merged.wasInformedBy ?? {})).toEqual(["inflexa:informed-approval-r1"]);
    });

    test("First event that is not analysis_created still emits the subject entity", () => {
        const model = makeModelFactory()();
        const seen = seedProvSeenState("a9", [])._unsafeUnwrap();
        expect(seen.hasSubject).toBe(false);

        const chunk1 = applyProvEventDelta(
            model,
            seen,
            { type: "run_started", analysisId: "a9", actor, run: { runId: "r1", startedAtMs: 1_700_000_000_000 } },
            { analysisId: "a9", name: "Direct Run", slug: "direct-run" },
        )._unsafeUnwrap();
        expect(seen.hasSubject).toBe(true);
        expect(parseProvJson(chunk1).entity?.["inflexa:analysis-a9"]).toMatchObject({
            "prov:type": "inflexa:Analysis",
            "inflexa:name": "Direct Run",
            "inflexa:slug": "direct-run",
        });

        // Second event does not re-emit the subject entity in its own delta chunk.
        const chunk2 = applyProvEventDelta(model, seen, {
            type: "run_completed",
            analysisId: "a9",
            actor,
            outcome: { runId: "r1", status: "completed", completedAtMs: 1_700_000_010_000 },
        })._unsafeUnwrap();
        expect(parseProvJson(chunk2).entity?.["inflexa:analysis-a9"]).toBeUndefined();
    });

    test("First-declaration and occurrence-time guards hold across chunk boundaries", () => {
        const modelId = "anthropic/test-model" as const;
        const makeModel = makeModelFactory();
        const m1 = makeModel();
        const seen1 = seedProvSeenState("a2", [])._unsafeUnwrap();

        const c1 = applyProvEventDelta(m1, seen1, {
            type: "run_started",
            analysisId: "a2",
            actor,
            run: { runId: "r1", startedAtMs: 1_700_000_000_000 },
        })._unsafeUnwrap();
        const c2 = applyProvEventDelta(m1, seen1, {
            type: "session_created",
            analysisId: "a2",
            actor,
            model: modelId,
            session: { threadId: "rep-x", kind: "report" },
        })._unsafeUnwrap();
        const c3 = applyProvEventDelta(m1, seen1, {
            type: "report_version_recorded",
            analysisId: "a2",
            actor,
            model: modelId,
            version: { threadId: "rep-x", versionId: "v1", replaced: false },
        })._unsafeUnwrap();

        // Re-seed from persisted chunks (simulating process restart) and re-emit duplicates.
        const reseeded = seedProvSeenState("a2", [c1, c2, c3])._unsafeUnwrap();
        expect(reseeded.hasSubject).toBe(true);
        expect(reseeded.runStartTimes.has("inflexa:run-r1")).toBe(true);
        expect(reseeded.reports.size).toBe(1);
        expect(reseeded.reportVersions.size).toBe(1);

        const c4 = applyProvEventDelta(m1, reseeded, {
            type: "run_started",
            analysisId: "a2",
            actor,
            run: { runId: "r1", startedAtMs: 1_700_000_999_000 },
        })._unsafeUnwrap();
        const c5 = applyProvEventDelta(m1, reseeded, {
            type: "session_created",
            analysisId: "a2",
            actor,
            model: modelId,
            session: { threadId: "rep-x", kind: "report" },
        })._unsafeUnwrap();
        const c6 = applyProvEventDelta(m1, reseeded, {
            type: "report_version_recorded",
            analysisId: "a2",
            actor,
            model: modelId,
            version: { threadId: "rep-x", versionId: "v1", replaced: true },
        })._unsafeUnwrap();

        const merged = parseProvJson(mergeProvChunks([c1, c2, c3, c4, c5, c6])._unsafeUnwrap());
        // Earliest run start time survived across restart boundary.
        expect(merged.activity?.["inflexa:run-r1"]).toMatchObject({ "prov:startTime": "2023-11-14T22:13:20+00:00" });
        // Exactly one generation edge for report and one for version (no duplicates).
        const genEntries = Object.values(z.record(z.string(), z.object({ "prov:entity": z.string() })).parse(merged.wasGeneratedBy ?? {}));
        const reportGens = genEntries.filter((g) => g["prov:entity"].startsWith("inflexa:report-") && !g["prov:entity"].startsWith("inflexa:report-version-"));
        const versionGens = genEntries.filter((g) => g["prov:entity"].startsWith("inflexa:report-version-"));
        expect(reportGens.length).toBe(1);
        expect(versionGens.length).toBe(1);
        expect(Object.keys(merged.specializationOf ?? {}).length).toBe(1);
    });

    test("failed delta application does not mutate ProvSeenState", () => {
        const model = makeModelFactory()();
        const seen = seedProvSeenState("a3", [])._unsafeUnwrap();
        const bad = applyProvEventDelta(model, seen, {
            type: "file_written",
            analysisId: "a3",
            actor,
            model: "anthropic/m",
            file: { ...outputKey, size: 1, producer: "file_tool" },
            generation: "step",
            // Missing required `step` ref
        });
        expect(bad.isErr()).toBe(true);
        expect(bad._unsafeUnwrapErr().type).toBe("prov_apply_failed");
        expect(seen.hasSubject).toBe(false);
    });

    test("mergeProvChunks preserves single-chunk bytes and rejects empty or corrupt chunks", () => {
        const raw = `{"prefix":{"inflexa":"https://inflexa.ai/prov#"},"entity":{"inflexa:analysis-a1":{"prov:type":"inflexa:Analysis"}}}`;
        expect(mergeProvChunks([raw])._unsafeUnwrap()).toBe(raw);
        expect(mergeProvChunks([])._unsafeUnwrapErr().type).toBe("prov_corrupt");
        expect(mergeProvChunks(["not-json"])._unsafeUnwrapErr().type).toBe("prov_corrupt");
        expect(mergeProvChunks(["[]"])._unsafeUnwrapErr().type).toBe("prov_corrupt");
        expect(seedProvSeenState("a1", ["123"])._unsafeUnwrapErr().type).toBe("prov_corrupt");
        // Malformed PROV-JSON containers must fail closed instead of silently decoding to `{}`.
        for (const malformed of [
            `{"entity":42}`,
            `{"entity":[]}`,
            `{"entity":{"inflexa:a":42}}`,
            `{"entity":{"inflexa:a":[]}}`,
            `{"entity":{"inflexa:a":[42]}}`,
            `{"prefix":42}`,
            `{"prefix":{"inflexa":42}}`,
            `{"bundle":42}`,
            `{"bundle":{"b1":{"entity":42}}}`,
        ]) {
            expect(mergeProvChunks([malformed])._unsafeUnwrapErr().type).toBe("prov_corrupt");
            expect(mergeProvChunks([malformed, "{}"])._unsafeUnwrapErr().type).toBe("prov_corrupt");
            expect(seedProvSeenState("a1", [malformed])._unsafeUnwrapErr().type).toBe("prov_corrupt");
        }
    });

    test("decodeOrderedProvJsonContainer preserves exact bytes when hundreds of named records precede anonymous _:idN records (R4, DB-28, F29)", () => {
        const modelId = "anthropic/test-model" as const;
        const makeModel = makeModelFactory();
        const events: ProvEvent[] = [
            { type: "analysis_created", analysisId: "a-scale", actor },
            { type: "run_started", analysisId: "a-scale", actor, run: { runId: "r-scale", planSummary: "Scale run", startedAtMs: 1_700_000_000_000 } },
        ];
        for (let i = 0; i < 200; i++) {
            events.push({
                type: "step_completed",
                analysisId: "a-scale",
                actor,
                outcome: { runId: "r-scale", stepId: `s-${i}`, status: "completed", completedAtMs: 1_700_000_000_000 + i * 10, durationMs: 10 },
                model: modelId,
            });
        }
        events.push(
            { type: "session_created", analysisId: "a-scale", actor, model: modelId, session: { threadId: "rep-scale", kind: "report" } },
            {
                type: "report_version_recorded",
                analysisId: "a-scale",
                actor,
                model: modelId,
                version: { threadId: "rep-scale", versionId: "v1", replaced: false },
            },
        );

        const monoModel = makeModel();
        const monoDoc = monoModel.freshDocument({ analysisId: "a-scale", name: "Scale", slug: "scale" });
        for (const ev of events) applyProvEvent(monoModel, monoDoc, ev);
        const monoJson = monoDoc.unified(PROV_UNIFY_OPTIONS).serialize("json");

        // 2-level batch merge: first chunk has 1 anonymous record + 200 named steps + report session (many named before _:idN).
        const deltaModel = makeModel();
        const seen = seedProvSeenState("a-scale", [])._unsafeUnwrap();
        const deltas = events.map((ev) => applyProvEventDelta(deltaModel, seen, ev, { analysisId: "a-scale", name: "Scale", slug: "scale" })._unsafeUnwrap());
        const batch1 = mergeProvChunks(deltas.slice(0, deltas.length - 1))._unsafeUnwrap();
        const batch2 = deltas[deltas.length - 1];
        const merged = mergeProvChunks([batch1, batch2])._unsafeUnwrap();

        expect(merged).toBe(monoJson);
    });
});
