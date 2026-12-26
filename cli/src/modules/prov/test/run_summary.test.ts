import { describe, expect, test } from "bun:test";
import { applyProvEvent, deriveLineageModel, PROV_UNIFY_OPTIONS } from "@inflexa-ai/prov-kernel";

import type { ProvActor, ProvModelId } from "../../../types/prov.ts";
import { provModel } from "../document.ts";
import { buildRunSummary, formatRunDot, formatRunMermaid, formatRunSummaryTree, listRunsInModel, resolveRunRef, scopeRun } from "../run_summary.ts";

const systemActor: ProvActor = { kind: "system", label: "inflexa cli", version: "0.29.7", commit: "abc1234" };
const userActor: ProvActor = { kind: "user", id: "u-0123456789abcdef" };
const modelId: ProvModelId = "anthropic/claude-opus-4-8";

function buildMultiRunModel(opts: { laterRun: boolean } = { laterRun: true }) {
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

    if (!opts.laterRun) return deriveLineageModel(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();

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

describe("run summary", () => {
    test("a file whose version is not known has no hash in a label, and the JSON gives the stored hash", () => {
        const doc = provModel.freshDocument({ analysisId: "a1", name: "Study", slug: "study" });
        const step = { runId: "abcd1111", stepId: "s1" };
        const input = { path: "/project/s1/counts.csv", hash: "unknown:abcd1111/s1" };
        applyProvEvent(provModel, doc, { type: "run_started", analysisId: "a1", actor: systemActor, run: { runId: "abcd1111", startedAtMs: 1 } });
        applyProvEvent(provModel, doc, { type: "input_used", analysisId: "a1", actor: systemActor, step, input: { ...input, source: "project" } });
        applyProvEvent(provModel, doc, {
            type: "step_completed",
            analysisId: "a1",
            actor: systemActor,
            model: modelId,
            outcome: { ...step, status: "completed", completedAtMs: 2, durationMs: 1 },
        });
        const model = deriveLineageModel(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();
        const scope = scopeRun(model, resolveRunRef(model, "abcd1111")._unsafeUnwrap());
        const summary = buildRunSummary(scope);

        for (const text of [formatRunSummaryTree(summary), formatRunDot(scope), formatRunMermaid(scope)]) {
            expect(text).toContain(input.path);
            expect(text).toContain("(version not known)");
        }
        expect(summary.inputs.map(({ path, hash }) => ({ path, hash }))).toEqual([input]);
    });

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

    test("a run holds its own records and nothing of the later run that read its output", () => {
        const model = buildMultiRunModel();
        const scope = scopeRun(model, resolveRunRef(model, "abcd1111")._unsafeUnwrap());
        const summary = buildRunSummary(scope);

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
        expect(summary.steps[0]?.commands.map((c) => c.unresolvedScript)).toEqual(["missing_helper.py"]);

        // Downstream run abcd2222 (which consumed out1.csv!) MUST NOT leak into abcd1111.
        const serialized = JSON.stringify(summary);
        expect(serialized).not.toContain("abcd2222");
        expect(serialized).not.toContain("enrich.R");
        expect(serialized).not.toContain("out2.csv");
        expect(serialized).not.toContain("openai/gpt-5");
    });

    test("each text format names the records of the run and nothing of the later run", () => {
        const model = buildMultiRunModel();
        const scope = scopeRun(model, resolveRunRef(model, "abcd1111")._unsafeUnwrap());
        const summary = buildRunSummary(scope);

        const tree = formatRunSummaryTree(summary);
        expect(tree).toContain("Run abcd1111");
        expect(tree).toContain("Approval:");
        expect(tree).toContain("anthropic/claude-opus-4-8");
        expect(tree).toContain("missing_helper.py");
        expect(tree).toContain("1 attribution gap: script paths that no recorded read of the command holds");
        expect(tree).not.toContain("abcd2222");

        const dot = formatRunDot(scope);
        expect(dot).toStartWith("digraph run_provenance {");
        expect(dot).toContain("inflexa:run-abcd1111");
        expect(dot).not.toContain("abcd2222");

        const mermaid = formatRunMermaid(scope);
        expect(mermaid).toStartWith("flowchart LR");
        expect(mermaid).toContain("inflexa_run_abcd1111");
        expect(mermaid).not.toContain("abcd2222");
    });

    test("the last child closes its branch, and a script that a later emission resolved is no gap", () => {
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
        const summary = buildRunSummary(scopeRun(model, resolveRunRef(model, "r9")._unsafeUnwrap()));
        expect(summary.steps[0]?.commands.map((c) => c.unresolvedScript)).toStrictEqual([undefined]);

        const tree = formatRunSummaryTree(summary);
        // Only child of step s1 is the command -> uses `└─ cmd:` and sub-outputs use `├─ out:` then `└─ out:` under `   `.
        expect(tree).toContain("       └─ cmd: python scripts/resolved.py");
        expect(tree).toContain("          ├─ out: runs/r9/s1/out1.csv");
        expect(tree).toContain("          └─ out: runs/r9/s1/out2.csv");
        expect(tree).not.toContain("unresolved script");
    });

    test("a step that did not settle belongs to its run", () => {
        const doc = provModel.freshDocument({ analysisId: "a3", name: "Open", slug: "open" });
        for (const runId of ["r1", "r2"]) {
            applyProvEvent(provModel, doc, { type: "run_started", analysisId: "a3", actor: systemActor, run: { runId, startedAtMs: 1_700_000_000_000 } });
            applyProvEvent(provModel, doc, {
                type: "command_executed",
                analysisId: "a3",
                actor: systemActor,
                step: { runId, stepId: "s-1" },
                model: modelId,
                command: {
                    kind: "command",
                    command: `python ${runId}.py`,
                    exitCode: 0,
                    outputs: [{ path: `runs/${runId}/s-1/o.csv`, hash: "sha256:o1" }],
                    inputs: [],
                },
            });
        }
        const model = deriveLineageModel(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();

        const scope = scopeRun(model, resolveRunRef(model, "r1")._unsafeUnwrap());
        const summary = buildRunSummary(scope);
        expect(summary.steps.map((s) => ({ stepId: s.stepId, status: s.status, commands: s.commands.map((c) => c.command) }))).toEqual([
            { stepId: "s-1", status: undefined, commands: ["python r1.py"] },
        ]);
        expect(formatRunSummaryTree(summary)).toContain("step s-1 [not settled]");
        expect(formatRunDot(scope)).toContain("python r1.py");
        expect(formatRunDot(scope)).not.toContain("r2");
    });

    test("a later run that reads an output does not change the summary of the earlier run", () => {
        const summaryOf = (model: ReturnType<typeof buildMultiRunModel>) => buildRunSummary(scopeRun(model, resolveRunRef(model, "abcd1111")._unsafeUnwrap()));
        const alone = summaryOf(buildMultiRunModel({ laterRun: false }));
        const later = summaryOf(buildMultiRunModel());
        // The approval activity has a new random id in each document.
        expect({ ...later, approval: null, edges: later.edges.length }).toEqual({ ...alone, approval: null, edges: alone.edges.length });
    });

    test("the graph formats show the arguments and the attribution gap of a command", () => {
        const model = buildMultiRunModel();
        const scope = scopeRun(model, resolveRunRef(model, "abcd1111")._unsafeUnwrap());
        for (const text of [formatRunDot(scope), formatRunMermaid(scope)]) {
            expect(text).toContain("python runs/abcd1111/s1/scripts/run.py --fdr 0.05 [exit 0] [unresolved script missing_helper.py]");
        }
    });

    test("an open step goes to the run with the longest matching id, and no text format keeps an escape sequence", () => {
        const doc = provModel.freshDocument({ analysisId: "a4", name: "Hostile", slug: "hostile" });
        for (const runId of ["r1", "r1-x"]) {
            applyProvEvent(provModel, doc, {
                type: "run_started",
                analysisId: "a4",
                actor: systemActor,
                run: { runId, planSummary: "plan\u001b[2J\u202e", startedAtMs: 1_700_000_000_000 },
            });
        }
        const out = { path: "runs/r1-x/s1/output/\u001b]52;c;eA==\u0007.csv", hash: "sha256:o1" };
        const step = { runId: "r1-x", stepId: "s1" };
        applyProvEvent(provModel, doc, {
            type: "file_written",
            analysisId: "a4",
            actor: systemActor,
            model: modelId,
            file: { ...out, size: 1, producer: "command" },
            generation: "command",
            step,
        });
        applyProvEvent(provModel, doc, {
            type: "command_executed",
            analysisId: "a4",
            actor: systemActor,
            step,
            model: modelId,
            command: { kind: "command", command: "bash -c 'a\nb'", exitCode: 0, outputs: [out], inputs: [] },
        });
        const model = deriveLineageModel(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();
        const scopeOf = (ref: string) => scopeRun(model, resolveRunRef(model, ref)._unsafeUnwrap());

        expect(buildRunSummary(scopeOf("r1")).steps).toEqual([]);
        const scope = scopeOf("r1-x");
        const tree = formatRunSummaryTree(buildRunSummary(scope));
        expect(tree).toContain("Plan:     plan[2J\n");
        expect(tree).toContain("cmd: bash -c 'a b' (exit 0)");
        for (const text of [tree, formatRunDot(scope), formatRunMermaid(scope)]) {
            expect(text).toContain("runs/r1-x/s1/output/]52;c;eA==.csv");
            for (const char of ["\u001b", "\u0007", "\u202e"]) expect(text).not.toContain(char);
        }
    });

    test("the inputs of a run hold no file that the run wrote, also when no record names its writer", () => {
        const doc = provModel.freshDocument({ analysisId: "a5", name: "Chain", slug: "chain" });
        const raw = { path: "data/raw.csv", hash: "sha256:raw" };
        const mid = { path: "runs/r1/s1/mid.csv", hash: "sha256:mid" };
        const cache = { path: "runs/r1/s1/__pycache__/m.pyc", hash: "sha256:pyc" };
        const final = { path: "runs/r1/s2/final.csv", hash: "sha256:fin" };
        applyProvEvent(provModel, doc, { type: "run_started", analysisId: "a5", actor: systemActor, run: { runId: "r1", startedAtMs: 1_700_000_000_000 } });
        const steps = [
            { stepId: "s1", inputs: [{ ...raw, source: "input" as const }], outputs: [mid] },
            {
                stepId: "s2",
                inputs: [
                    { ...mid, source: "artifact" as const },
                    { ...cache, source: "artifact" as const },
                ],
                outputs: [final],
            },
        ];
        for (const { stepId, inputs, outputs } of steps) {
            const step = { runId: "r1", stepId };
            for (const file of outputs)
                applyProvEvent(provModel, doc, {
                    type: "file_written",
                    analysisId: "a5",
                    actor: systemActor,
                    model: modelId,
                    file: { ...file, size: 1, producer: "command" },
                    generation: "command",
                    step,
                });
            for (const input of inputs) applyProvEvent(provModel, doc, { type: "input_used", analysisId: "a5", actor: systemActor, step, input });
            applyProvEvent(provModel, doc, {
                type: "command_executed",
                analysisId: "a5",
                actor: systemActor,
                step,
                model: modelId,
                command: { kind: "command", command: `python ${stepId}.py`, exitCode: 0, outputs, inputs },
            });
        }
        const model = deriveLineageModel(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();
        const scope = scopeRun(model, resolveRunRef(model, "r1")._unsafeUnwrap());
        const summary = buildRunSummary(scope);

        expect(summary.inputs.map((f) => f.path)).toEqual(["data/raw.csv"]);
        expect(summary.steps[1]?.commands[0]?.inputs.map((f) => f.path)).toEqual([cache.path, mid.path]);
        expect(formatRunSummaryTree(summary)).toBe(
            [
                "Run r1",
                "  Started:  2023-11-14T22:13:20.000Z",
                "  Models:   anthropic/claude-opus-4-8",
                "  Inputs:",
                "    - data/raw.csv  (hash raw)",
                "  Steps:",
                "    ├─ step s1 [not settled]",
                "    │  └─ cmd: python s1.py (exit 0)",
                "    │     └─ out: runs/r1/s1/mid.csv  (hash mid)",
                "    └─ step s2 [not settled]",
                "       └─ cmd: python s2.py (exit 0)",
                "          └─ out: runs/r1/s2/final.csv  (hash fin)",
                "  Outputs (2):",
                "    - runs/r1/s1/mid.csv  (hash mid)",
                "    - runs/r1/s2/final.csv  (hash fin)",
            ].join("\n"),
        );
        for (const text of [formatRunDot(scope), formatRunMermaid(scope)]) expect(text).toContain("step s2 [not settled]");
    });

    test("the list has the order of the start times, and an exact id wins over a longer one", () => {
        const doc = provModel.freshDocument({ analysisId: "a6", name: "Order", slug: "order" });
        for (const [runId, startedAtMs] of [
            ["r1", 1_700_000_300_000],
            ["r10", 1_700_000_200_000],
            ["zz", 1_700_000_100_000],
        ] as const)
            applyProvEvent(provModel, doc, { type: "run_started", analysisId: "a6", actor: systemActor, run: { runId, startedAtMs } });
        // A run whose start is not in the document has no start time.
        applyProvEvent(provModel, doc, {
            type: "run_completed",
            analysisId: "a6",
            actor: systemActor,
            outcome: { runId: "zzz", status: "completed", completedAtMs: 1_700_000_400_000 },
        });
        const model = deriveLineageModel(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();

        expect(listRunsInModel(model).map((r) => r.runId)).toEqual(["zzz", "zz", "r10", "r1"]);
        expect(resolveRunRef(model, "r1")._unsafeUnwrap().qn).toBe("inflexa:run-r1");
    });

    test("the writer of a file decides if it is an input, and the folder of the run decides for a file with no writer", () => {
        const doc = provModel.freshDocument({ analysisId: "a7", name: "Writers", slug: "writers" });
        const base = { analysisId: "a7", actor: systemActor };
        const readStep = (runId: string, stepId: string, reads: readonly { path: string; hash: string }[], out: { path: string; hash: string }) => {
            const step = { runId, stepId };
            const inputs = reads.map((file) => ({ ...file, source: "artifact" as const }));
            for (const input of inputs) applyProvEvent(provModel, doc, { ...base, type: "input_used", step, input });
            applyProvEvent(provModel, doc, {
                ...base,
                type: "file_written",
                model: modelId,
                file: { ...out, size: 1, producer: "command" },
                generation: "command",
                step,
            });
            applyProvEvent(provModel, doc, {
                ...base,
                type: "command_executed",
                model: modelId,
                step,
                command: { kind: "command", command: stepId, exitCode: 0, outputs: [out], inputs },
            });
            applyProvEvent(provModel, doc, {
                ...base,
                type: "step_completed",
                model: modelId,
                outcome: { ...step, status: "completed", completedAtMs: 1_700_000_001_000 },
            });
        };
        for (const runId of ["r0", "r1"]) applyProvEvent(provModel, doc, { ...base, type: "run_started", run: { runId, startedAtMs: 1_700_000_000_000 } });

        const earlier = { path: "runs/r0/s/o.csv", hash: "sha256:o" };
        const raw = { path: "data/raw.csv", hash: "sha256:raw" };
        const first = { path: "runs/r1/s1/genes.csv", hash: "sha256:v1" };
        const edited = { path: "runs/r1/s1/genes.csv", hash: "sha256:v2" };
        const downloads = [
            { path: "project/src/d.gz", hash: "sha256:d1" },
            { path: "runs/r1/s1/d.gz", hash: "sha256:d2" },
        ];
        const cache = { path: "runs/r1/s1/__pycache__/m.pyc", hash: "sha256:pyc" };
        readStep("r0", "s", [], earlier);
        readStep("r1", "s1", [], first);
        applyProvEvent(provModel, doc, {
            ...base,
            type: "file_written",
            model: modelId,
            file: { ...edited, size: 1, producer: "file_tool" },
            generation: "call",
            call: { invocationId: "c1", tool: "edit_file", threadId: "t1" },
        });
        applyProvEvent(provModel, doc, {
            ...base,
            type: "files_downloaded",
            model: modelId,
            download: { invocationId: "d1", files: downloads.map((file) => ({ ...file, size: 1, source: { kind: "url", url: "https://example.test/d.gz" } })) },
        });
        readStep("r1", "s2", [raw, earlier, first, edited, ...downloads, cache], { path: "runs/r1/s2/z.csv", hash: "sha256:z" });

        const model = deriveLineageModel(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();
        const summary = buildRunSummary(scopeRun(model, resolveRunRef(model, "r1")._unsafeUnwrap()));
        const hashes = (files: readonly { hash: string | null }[]) => files.map((f) => f.hash).sort();
        expect(hashes(summary.inputs)).toEqual(["sha256:d1", "sha256:d2", "sha256:o", "sha256:raw", "sha256:v2"]);
        expect(hashes(summary.outputs)).toEqual(["sha256:v1", "sha256:z"]);
    });
});
