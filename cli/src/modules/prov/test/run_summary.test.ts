import { describe, expect, test } from "bun:test";
import { applyProvEvent, deriveLineageModel, PROV_UNIFY_OPTIONS } from "@inflexa-ai/prov-kernel";

import type { ProvActor, ProvModelId } from "../../../types/prov.ts";
import { provModel } from "../document.ts";
import { buildRunSummary, formatRunSummaryDot, formatRunSummaryMermaid, formatRunSummaryTree, listRunsInModel, resolveRunRef } from "../run_summary.ts";

const systemActor: ProvActor = { kind: "system", label: "inflexa cli", version: "0.29.7", commit: "abc1234" };
const userActor: ProvActor = { kind: "user", id: "u-0123456789abcdef" };
const modelId: ProvModelId = "anthropic/claude-opus-4-8";

function buildMultiRunModel() {
    const doc = provModel.freshDocument({ analysisId: "a1", name: "Multi-run Study", slug: "multi-run-study" });

    // Run 1: reads raw.csv, writes script.py via write_file, runs python script.py -> out1.csv + leaf.txt, plus unresolved script gap.
    const rawIn = { path: "data/inputs/raw.csv", hash: "sha256:raw001" };
    const scriptFile = { path: "runs/abcd1111/s1/scripts/run.py", hash: "sha256:scr001" };
    const out1 = { path: "runs/abcd1111/s1/output/out1.csv", hash: "sha256:out001" };
    const leaf1 = { path: "runs/abcd1111/s1/output/leaf.txt", hash: "sha256:leaf001" };

    applyProvEvent(provModel, doc, {
        type: "plan_approved",
        analysisId: "a1",
        actor: userActor,
        approval: { threadId: "thr-1", planId: "pln-1", runId: "abcd1111", approvedAtMs: 1_700_000_000_000 },
    });
    applyProvEvent(provModel, doc, {
        type: "run_started",
        analysisId: "a1",
        actor: systemActor,
        run: { runId: "abcd1111", planSummary: "First pass DE", startedAtMs: 1_700_000_001_000 },
    });
    applyProvEvent(provModel, doc, {
        type: "file_written",
        analysisId: "a1",
        actor: systemActor,
        model: modelId,
        file: { ...scriptFile, size: 120, producer: "file_tool" },
        generation: "call",
        call: { invocationId: "inv-1", tool: "write_file" },
        step: { runId: "abcd1111", stepId: "s1" },
    });
    applyProvEvent(provModel, doc, {
        type: "command_executed",
        analysisId: "a1",
        actor: systemActor,
        step: { runId: "abcd1111", stepId: "s1" },
        model: modelId,
        command: {
            kind: "command",
            command: "python runs/abcd1111/s1/scripts/run.py",
            args: ["--fdr", "0.05"],
            exitCode: 0,
            durationMs: 300,
            scriptPath: "missing_helper.py",
            outputs: [out1],
            inputs: [{ ...rawIn, source: "input" }],
        },
    });
    applyProvEvent(provModel, doc, {
        type: "file_written",
        analysisId: "a1",
        actor: systemActor,
        model: modelId,
        file: { ...out1, size: 512, producer: "command" },
        generation: "command",
        step: { runId: "abcd1111", stepId: "s1" },
    });
    applyProvEvent(provModel, doc, {
        type: "file_written",
        analysisId: "a1",
        actor: systemActor,
        model: modelId,
        file: { ...leaf1, size: 32, producer: "command" },
        generation: "step",
        step: { runId: "abcd1111", stepId: "s1" },
    });
    applyProvEvent(provModel, doc, {
        type: "input_used",
        analysisId: "a1",
        actor: systemActor,
        step: { runId: "abcd1111", stepId: "s1" },
        input: { ...rawIn, source: "input" },
    });
    applyProvEvent(provModel, doc, {
        type: "step_completed",
        analysisId: "a1",
        actor: systemActor,
        model: modelId,
        outcome: { runId: "abcd1111", stepId: "s1", status: "completed", completedAtMs: 1_700_000_010_000, durationMs: 9_000 },
    });
    applyProvEvent(provModel, doc, {
        type: "run_completed",
        analysisId: "a1",
        actor: systemActor,
        outcome: { runId: "abcd1111", status: "completed", completedAtMs: 1_700_000_015_000, durationMs: 14_000 },
    });

    // Run 2 (downstream): consumes out1.csv from Run 1 and generates out2.csv!
    const out2 = { path: "runs/abcd2222/s2/output/out2.csv", hash: "sha256:out002" };
    applyProvEvent(provModel, doc, {
        type: "run_started",
        analysisId: "a1",
        actor: systemActor,
        run: { runId: "abcd2222", planSummary: "Downstream enrichment", startedAtMs: 1_700_000_100_000 },
    });
    applyProvEvent(provModel, doc, {
        type: "command_executed",
        analysisId: "a1",
        actor: systemActor,
        step: { runId: "abcd2222", stepId: "s2" },
        model: "openai/gpt-5",
        command: {
            kind: "command",
            command: "Rscript enrich.R",
            exitCode: 0,
            outputs: [out2],
            inputs: [{ ...out1, source: "artifact" }],
        },
    });
    applyProvEvent(provModel, doc, {
        type: "file_written",
        analysisId: "a1",
        actor: systemActor,
        model: "openai/gpt-5",
        file: { ...out2, size: 800, producer: "command" },
        generation: "command",
        step: { runId: "abcd2222", stepId: "s2" },
    });
    applyProvEvent(provModel, doc, {
        type: "input_used",
        analysisId: "a1",
        actor: systemActor,
        step: { runId: "abcd2222", stepId: "s2" },
        input: { ...out1, source: "artifact" },
    });
    applyProvEvent(provModel, doc, {
        type: "step_completed",
        analysisId: "a1",
        actor: systemActor,
        model: "openai/gpt-5",
        outcome: { runId: "abcd2222", stepId: "s2", status: "completed", completedAtMs: 1_700_000_120_000, durationMs: 20_000 },
    });
    applyProvEvent(provModel, doc, {
        type: "run_completed",
        analysisId: "a1",
        actor: systemActor,
        outcome: { runId: "abcd2222", status: "completed", completedAtMs: 1_700_000_125_000, durationMs: 25_000 },
    });

    return deriveLineageModel(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();
}

describe("run_summary (computeReachable run-scoped projection)", () => {
    test("listRunsInModel returns all runs ordered chronologically", () => {
        const model = buildMultiRunModel();
        const runs = listRunsInModel(model);
        expect(runs.map((r) => r.runId)).toEqual(["abcd1111", "abcd2222"]);
        expect(runs[0]).toMatchObject({ runId: "abcd1111", status: "completed", planSummary: "First pass DE" });
        expect(runs[1]).toMatchObject({ runId: "abcd2222", status: "completed", planSummary: "Downstream enrichment" });
    });

    test("resolveRunRef resolves exact, QName, localpart, unique prefix/suffix, and reports ambiguous and unknown refs", () => {
        const model = buildMultiRunModel();

        expect(resolveRunRef(model, "abcd1111")._unsafeUnwrap().qn).toBe("inflexa:run-abcd1111");
        expect(resolveRunRef(model, "inflexa:run-abcd1111")._unsafeUnwrap().qn).toBe("inflexa:run-abcd1111");
        expect(resolveRunRef(model, "run-abcd1111")._unsafeUnwrap().qn).toBe("inflexa:run-abcd1111");
        expect(resolveRunRef(model, "abcd1")._unsafeUnwrap().qn).toBe("inflexa:run-abcd1111");
        expect(resolveRunRef(model, "2222")._unsafeUnwrap().qn).toBe("inflexa:run-abcd2222");

        const amb = resolveRunRef(model, "abcd")._unsafeUnwrapErr();
        expect(amb.type).toBe("ambiguous");
        if (amb.type === "ambiguous") {
            expect(amb.candidates.map((c) => c.runId).sort()).toEqual(["abcd1111", "abcd2222"]);
        }

        const missing = resolveRunRef(model, "zzzz")._unsafeUnwrapErr();
        expect(missing.type).toBe("not_found");
        if (missing.type === "not_found") {
            expect(missing.knownRuns.map((r) => r.runId)).toEqual(["abcd1111", "abcd2222"]);
        }
    });

    test("Multi-run isolation excludes sibling and downstream runs while surfacing approval, models, steps, commands, calls, inputs, outputs, and unresolved scripts", () => {
        const model = buildMultiRunModel();
        const r1Node = resolveRunRef(model, "abcd1111")._unsafeUnwrap();
        const summary = buildRunSummary(model, r1Node);

        expect(summary.run.runId).toBe("abcd1111");
        expect(summary.approval).not.toBeNull();
        expect(summary.approval?.actors.map((a) => a.qn)).toContain("inflexa:agent-user-u-0123456789abcdef");
        expect(summary.models).toEqual([modelId]);
        expect(summary.steps.map((s) => s.stepId)).toEqual(["s1"]);
        expect(summary.steps[0]?.commands.map((c) => c.command)).toEqual(["python runs/abcd1111/s1/scripts/run.py"]);
        expect(summary.steps[0]?.fileTools.map((t) => t.tool)).toEqual(["write_file"]);
        expect(summary.steps[0]?.leafOutputs.map((f) => f.path)).toEqual(["runs/abcd1111/s1/output/leaf.txt"]);
        expect(summary.inputs.map((f) => f.path)).toEqual(["data/inputs/raw.csv"]);
        expect(summary.outputs.map((f) => f.path)).toEqual([
            "runs/abcd1111/s1/output/leaf.txt",
            "runs/abcd1111/s1/output/out1.csv",
            "runs/abcd1111/s1/scripts/run.py",
        ]);
        expect(summary.unresolvedScripts).toEqual([expect.objectContaining({ stepId: "s1", scriptPath: "missing_helper.py" })]);

        // Downstream run abcd2222 (which consumed out1.csv!) MUST NOT leak into abcd1111.
        const serialized = JSON.stringify(summary);
        expect(serialized).not.toContain("abcd2222");
        expect(serialized).not.toContain("enrich.R");
        expect(serialized).not.toContain("out2.csv");
        expect(serialized).not.toContain("openai/gpt-5");
    });

    test("renders tree, dot, and mermaid formats cleanly with all run details and zero downstream leakage", () => {
        const model = buildMultiRunModel();
        const r1Node = resolveRunRef(model, "abcd1111")._unsafeUnwrap();
        const summary = buildRunSummary(model, r1Node);

        const tree = formatRunSummaryTree(summary);
        expect(tree).toContain("Run abcd1111");
        expect(tree).toContain("Approval:");
        expect(tree).toContain("anthropic/claude-opus-4-8");
        expect(tree).toContain("missing_helper.py");
        expect(tree).toContain("1 attribution gap");
        expect(tree).not.toContain("abcd2222");

        const dot = formatRunSummaryDot(summary);
        expect(dot).toStartWith("digraph run_provenance {");
        expect(dot).toContain("inflexa:run-abcd1111");
        expect(dot).not.toContain("abcd2222");

        const mermaid = formatRunSummaryMermaid(summary);
        expect(mermaid).toStartWith("flowchart LR");
        expect(mermaid).toContain("inflexa_run_abcd1111");
        expect(mermaid).not.toContain("abcd2222");
    });

    test("tree connectors close last children cleanly and dot/mermaid suppress resolved script gaps (09, F14)", () => {
        const doc = provModel.freshDocument({ analysisId: "a2", name: "Gap Pred Study", slug: "gap-pred-study" });
        const scriptIn = { path: "scripts/resolved.py", hash: "sha256:res001" };
        const out1 = { path: "runs/r9/s1/out1.csv", hash: "sha256:o001" };
        const out2 = { path: "runs/r9/s1/out2.csv", hash: "sha256:o002" };
        applyProvEvent(provModel, doc, {
            type: "run_started",
            analysisId: "a2",
            actor: systemActor,
            run: { runId: "r9", startedAtMs: 1_700_000_000_000 },
        });
        // Declare the script input and outputs as file entities so the derived model knows their paths.
        applyProvEvent(provModel, doc, {
            type: "input_used",
            analysisId: "a2",
            actor: systemActor,
            step: { runId: "r9", stepId: "s1" },
            input: { ...scriptIn, source: "input" },
        });
        for (const out of [out1, out2]) {
            applyProvEvent(provModel, doc, {
                type: "file_written",
                analysisId: "a2",
                actor: systemActor,
                model: modelId,
                file: { ...out, size: 10, producer: "command" },
                generation: "command",
                step: { runId: "r9", stepId: "s1" },
            });
        }
        // Command carries `unresolvedScript` from an earlier emission AND a matching `used` input for the same path.
        applyProvEvent(provModel, doc, {
            type: "command_executed",
            analysisId: "a2",
            actor: systemActor,
            step: { runId: "r9", stepId: "s1" },
            model: modelId,
            command: {
                kind: "command",
                command: "python scripts/resolved.py",
                exitCode: 0,
                scriptPath: "scripts/resolved.py",
                outputs: [out1, out2],
                inputs: [],
            },
        });
        // Replay with resolved script input in same command group: unified() merges both attributes & used edge.
        applyProvEvent(provModel, doc, {
            type: "command_executed",
            analysisId: "a2",
            actor: systemActor,
            step: { runId: "r9", stepId: "s1" },
            model: modelId,
            command: {
                kind: "command",
                command: "python scripts/resolved.py",
                exitCode: 0,
                scriptPath: "scripts/resolved.py",
                outputs: [out1, out2],
                inputs: [{ ...scriptIn, source: "input" }],
            },
        });
        applyProvEvent(provModel, doc, {
            type: "step_completed",
            analysisId: "a2",
            actor: systemActor,
            model: modelId,
            outcome: { runId: "r9", stepId: "s1", status: "completed", completedAtMs: 1_700_000_010_000 },
        });

        const model = deriveLineageModel(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();
        const summary = buildRunSummary(model, resolveRunRef(model, "r9")._unsafeUnwrap());
        expect(summary.unresolvedScripts).toEqual([]);

        const tree = formatRunSummaryTree(summary);
        // Only child of step s1 is the command -> uses `└─ cmd:` and sub-outputs use `├─ out:` then `└─ out:` under `   `.
        expect(tree).toContain("       └─ cmd: python scripts/resolved.py");
        expect(tree).toContain("          ├─ out: runs/r9/s1/out1.csv");
        expect(tree).toContain("          └─ out: runs/r9/s1/out2.csv");
        expect(tree).not.toContain("unresolved script");

        // DOT and Mermaid must share the exact same resolved-input predicate (never printing `[unresolved script ...]`).
        expect(formatRunSummaryDot(summary)).not.toContain("unresolved script");
        expect(formatRunSummaryMermaid(summary)).not.toContain("unresolved script");
    });
});
