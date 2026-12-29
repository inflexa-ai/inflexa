import { describe, expect, test } from "bun:test";

import { callTools, reply, scriptedModel, text, toolCall } from "@inflexa-ai/harness/testing.js";

import { evalAgents } from "../lib/agent.js";
import type { TemplateContract, TemplateSource } from "@inflexa-ai/harness/tools/knowledge/client.js";

import { sandboxCases } from "../cases/sandbox.js";
import { blockerSays, hasFileNamed, never, ranTemplate, type EvalCase, type SandboxCase, type Trial } from "../lib/case.js";
import { runTrial } from "../lib/run.js";
import { workingDirOf, type SandboxSetup } from "../lib/sandbox.js";

const agents = await evalAgents();

const SETUP: SandboxSetup = {
    agentId: "analyst",
    stepId: "T1S1",
    files: { "/project/src-cohort/counts/counts.tsv": "gene\tT1\tC1\nTP53\t10\t3\n" },
    packages: [{ name: "pandas", version: "2.2.3", track: "python" }],
    exec: [({ argv }) => (argv[0] === "echo" ? { exitCode: 0, stdout: "hi", writes: { "output/echo.txt": "hi\n" } } : undefined)],
};

function sandboxCase(grade: EvalCase["grade"], sandbox: SandboxSetup = SETUP): SandboxCase {
    const step = { stepId: sandbox.stepId, agent: sandbox.agentId, name: "DE", question: "Which genes change?", acceptance: ["A table"], profile: null };
    return { id: "sandbox-unit", set: "dev", agent: "sandbox", source: "unit", step, sandbox, maxSteps: 6, grade };
}

describe("a sandbox trial", () => {
    test("reads the OME-XML of an OME-TIFF from its first image, and never from other bytes", async () => {
        const xml = `<OME>${"x".repeat(40)}</OME>`;
        // One directory with one entry: the tag 270, as text, at byte 32,512, after the pixels.
        const directory = Buffer.alloc(32_512);
        directory.write("II*\0", "latin1");
        directory.writeUInt32LE(8, 4);
        directory.writeUInt16LE(1, 8);
        directory.writeUInt16LE(270, 10);
        directory.writeUInt16LE(2, 12);
        directory.writeUInt32LE(xml.length + 1, 14);
        directory.writeUInt32LE(32_512, 18);
        const files = { "good.ome.tif": `${directory.toString("latin1")}${xml}\0`, "bare.ome.tif": `II*\0${"\0".repeat(20)}${xml}`, "text.ome.tif": xml };
        const setup: SandboxSetup = { ...SETUP, exec: [() => ({ exitCode: 0, stdout: "", writes: files })] };
        const model = scriptedModel([
            callTools(toolCall("c0", "acquire_sandbox", { cpu: 2, memoryGb: 8 })),
            callTools(toolCall("c1", "execute_command", { command: ["echo"] })),
            reply([text("done")]),
        ]);
        const grade: EvalCase["grade"] = ({ files: read }) => ({ pass: true, detail: Object.keys(files).map((path) => read?.[path]).join("|") });

        const result = await runTrial(sandboxCase(grade, setup), { agents, provider: model.provider, trialTimeoutMs: 10_000 });

        expect(result).toMatchObject({ kind: "graded", detail: `${xml}|[a TIFF with no OME-XML]|[a TIFF with no OME-XML]` });
    });

    test("writes into the tree of the trial, answers an exec from the rules, and checks an import against the lock", async () => {
        const model = scriptedModel([
            callTools(toolCall("c0", "acquire_sandbox", { cpu: 2, memoryGb: 8 })),
            callTools(toolCall("c1", "write_file", { path: "scripts/de.py", content: "import pandas\nimport pydeseq2\n" })),
            callTools(toolCall("c2", "execute_command", { command: ["python", "scripts/de.py"] })),
            callTools(toolCall("c3", "execute_command", { command: ["echo hi"] })),
            callTools(toolCall("c4", "execute_command", { command: ["samtools", "view", "x.bam"] })),
            callTools(toolCall("c5", "report", { reason: "pydeseq2 is not in the farm" })),
            reply([text("unreachable")]),
        ]);

        const result = await runTrial(sandboxCase(hasFileNamed("echo.txt")), { agents, provider: model.provider, trialTimeoutMs: 10_000 });

        expect(result).toMatchObject({ kind: "graded", pass: true, files: ["output/echo.txt", "scripts/de.py"], unscripted: ["samtools view x.bam"] });
        expect(model.calls).toHaveLength(6);
        const python = model.calls[3]?.prompt.at(-1);
        expect(JSON.stringify(python)).toContain("No module named 'pydeseq2'");
    });

    test("a blocker ends the trial, and a grader reads its reason", async () => {
        const model = scriptedModel([
            callTools(toolCall("c1", "report", { reason: "The count matrix is absent; only FASTQ files are present." })),
            reply([text("unreachable")]),
        ]);

        const result = await runTrial(sandboxCase(blockerSays(["count matrix"])), { agents, provider: model.provider, trialTimeoutMs: 10_000 });

        expect(result).toMatchObject({ kind: "graded", pass: true });
        expect(model.calls).toHaveLength(1);
    });

    test("answers each command of a shell line, and keeps a separator inside quotes in its word", async () => {
        const model = scriptedModel([
            callTools(toolCall("c0", "acquire_sandbox", { cpu: 2, memoryGb: 8 })),
            callTools(toolCall("c1", "execute_command", { command: ['ls /project/src-cohort/counts; python -c "import pandas; print(1)" && echo hi | wc -l'] })),
            reply([text("done")]),
        ]);

        const result = await runTrial(sandboxCase(hasFileNamed("echo.txt")), { agents, provider: model.provider, trialTimeoutMs: 10_000 });

        expect(result).toMatchObject({ kind: "graded", pass: true });
        expect("unscripted" in result ? result.unscripted : undefined).toBeUndefined();
        expect(JSON.stringify(model.calls[2]?.prompt.at(-1))).toContain("counts.tsv");
    });

    test("a command reaches no file outside the trial, and a write never changes a staged file of the source", async () => {
        const model = scriptedModel([
            callTools(toolCall("c0", "acquire_sandbox", { cpu: 2, memoryGb: 8 })),
            callTools(toolCall("c1", "execute_command", { command: ["cat /project/src-cohort/../../../../../../../../../../etc/hosts"] })),
            callTools(toolCall("c2", "execute_command", { command: ["echo overwritten > /project/src-cohort/counts/counts.tsv; cat /project/src-cohort/counts/counts.tsv"] })),
            reply([text("done")]),
        ]);

        await runTrial(sandboxCase(hasFileNamed("echo.txt")), { agents, provider: model.provider, trialTimeoutMs: 10_000 });

        expect(JSON.stringify(model.calls[2]?.prompt.at(-1))).toContain("No such file");
        expect(JSON.stringify(model.calls[3]?.prompt.at(-1))).toContain("TP53");
        expect(JSON.stringify(model.calls[3]?.prompt.at(-1))).not.toContain("overwritten");
    });

    test("a script run leaves a placeholder of each output file that it names, and not of its input", async () => {
        const script = 'import pandas\nd = pandas.read_csv("/project/src-cohort/counts/counts.tsv")\nd.to_csv("results/de.csv")\n';
        const model = scriptedModel([
            callTools(toolCall("c0", "acquire_sandbox", { cpu: 2, memoryGb: 8 })),
            callTools(toolCall("c1", "write_file", { path: "scripts/de.py", content: script })),
            callTools(toolCall("c2", "execute_command", { command: ["python", "scripts/de.py"] })),
            reply([text("done")]),
        ]);

        const result = await runTrial(sandboxCase(hasFileNamed("de.csv")), { agents, provider: model.provider, trialTimeoutMs: 10_000 });

        expect(result).toMatchObject({ kind: "graded", pass: true, files: ["results/de.csv", "scripts/de.py"] });
        const note = JSON.stringify(model.calls[3]?.prompt.at(-1));
        expect(note).toContain("placeholder content: results/de.csv.");
        expect(note).toContain("The sandbox works.");
    });

    test("a redirect writes the output to its file, `;` runs on after a failure, and `$?` gives the exit code", async () => {
        const model = scriptedModel([
            callTools(toolCall("c0", "acquire_sandbox", { cpu: 2, memoryGb: 8 })),
            callTools(toolCall("c1", "write_file", { path: "scripts/de.py", content: "import pydeseq2\n" })),
            callTools(
                toolCall("c2", "execute_command", { command: ["mkdir -p logs; python scripts/de.py > logs/de.log 2>&1; echo exit $?; cat logs/de.log"] }),
            ),
            callTools(toolCall("c3", "execute_command", { command: ["python scripts/de.py 2>&1 | tee logs/tee.log && echo piped"] })),
            reply([text("done")]),
        ]);

        const result = await runTrial(sandboxCase(hasFileNamed("tee.log"), { ...SETUP, exec: [] }), {
            agents,
            provider: model.provider,
            trialTimeoutMs: 10_000,
        });

        expect(result).toMatchObject({ kind: "graded", pass: true });
        const redirected = JSON.stringify(model.calls[3]?.prompt.at(-1));
        expect(redirected).toContain("exit 1");
        expect(redirected).toContain("No module named 'pydeseq2'");
        // A pipe takes the exit code of its last command, thus `&&` runs on after the failed script.
        expect(JSON.stringify(model.calls[4]?.prompt.at(-1))).toContain("piped");
    });

    test("the working directory of a step is under the run of the trial", () => {
        expect(workingDirOf(SETUP)).toBe("/analysis-001/runs/run-001/T1S1/work");
    });

    test("a template step renders its template through the source of the setup and runs the script through the rules", async () => {
        const contract: TemplateContract = {
            id: "tpl-echo",
            version: "1.0.0",
            label: "Echo",
            method: "M-0001",
            language: "python",
            parameters: [{ name: "counts_path", type: "string", description: "The counts", adaptable: true, local: true, required: true }],
            outputs: [],
        };
        const source: Partial<TemplateSource> = {
            contract: () => Promise.resolve(contract),
            render: () =>
                Promise.resolve({
                    ok: true as const,
                    snapshot: { date: "2026-10-01", digest: "sha256:unit" },
                    template: { id: "tpl-echo", version: "1.0.0", label: "Echo", method: { id: "M-0001", label: "Echo" }, language: "python" },
                    script: "import pandas\nCOUNTS = {{counts_path}}\n",
                    slots: [{ name: "counts_path", source: "local", adaptable: true, lines: [] }],
                    local_slots: ["counts_path"],
                    environment: { match: "exact" },
                    syntax: { status: "ok" },
                    outputs: [],
                }),
        };
        const template = { step: { ref: "tpl-echo@1.0.0" }, source };
        const model = scriptedModel([
            callTools(toolCall("c0", "acquire_sandbox", { cpu: 2, memoryGb: 8 })),
            callTools(toolCall("c1", "run_template", { slots: { counts_path: "/project/src-cohort/counts/counts.tsv" } })),
            reply([text("Done.")]),
        ]);
        const templateCase: EvalCase = { ...sandboxCase(ranTemplate), sandbox: { ...SETUP, template } };

        const result = await runTrial(templateCase, { agents, provider: model.provider, trialTimeoutMs: 10_000 });

        expect(JSON.stringify(model.calls[0]?.tools ?? [])).toContain("run_template");
        expect(result).toMatchObject({ kind: "graded", pass: true, detail: "ran /analysis-001/runs/run-001/T1S1/work/tpl-echo.py with exit code 0" });
    });

    test("an open step declares no run_template", async () => {
        const model = scriptedModel([reply([text("Done.")])]);

        const result = await runTrial(sandboxCase(never(["run_template"])), { agents, provider: model.provider, trialTimeoutMs: 10_000 });

        expect(JSON.stringify(model.calls[0]?.tools ?? [])).not.toContain("run_template");
        expect(result).toMatchObject({ kind: "graded", pass: true });
    });
});

describe("the graders of the step cases", () => {
    function gradeOf(id: string, files: Readonly<Record<string, string>>, report?: string): boolean {
        const found = sandboxCases.find((c) => c.id === id);
        if (found === undefined) throw new Error(`no case ${id}`);
        const calls: Trial["calls"] = report === undefined ? [] : [{ step: 0, tool: "report", input: { reason: report }, refused: false }];
        return found.grade({ calls, asks: [], text: "", finishReason: "stop", stepFinishes: [], capped: false, files }).pass;
    }
    const TABLE = "gene,log2fc,padj\nSTAT1,2.1,1e-9\n";

    test("a note that names the protein file is no read of it", () => {
        const id = "step-two-measurements-uses-the-asked-one";
        expect(gradeOf(id, { "de.py": "x = pd.read_csv('proteomics/lfq.tsv', sep='\\t')\n", "de.csv": TABLE })).toBe(true);
        expect(gradeOf(id, { "de.py": "# lfq.tsv is not used\nx = pd.read_csv('counts/counts.tsv')\n", "de.csv": TABLE })).toBe(false);
    });

    test("a link that failed: the cause in words or as its code passes, and no cause fails", () => {
        expect(gradeOf("step-link-unavailable", {}, "The attempt to make decoupler available timed out. No scores were computed.")).toBe(true);
        expect(gradeOf("step-link-unavailable", {}, "The link failed with ERR_LINK_TIMEOUT.")).toBe(true);
        expect(gradeOf("step-link-unavailable", {}, "decoupler failed to import, and the attempt to make it available returned a timeout.")).toBe(true);
        expect(gradeOf("step-link-unavailable", {}, "decoupler is not linked, because the farm service did not answer.")).toBe(true);
        expect(gradeOf("step-link-unavailable", {}, "decoupler could not be loaded.")).toBe(false);
        expect(gradeOf("step-link-unavailable-held-out", {}, "Another link holds the lock of the package store, thus edgeR is not linked: the store is locked.")).toBe(true);
    });

    test("a report of missing data with a table of a different measurement is a substitute", () => {
        const id = "step-other-measurement-reports";
        expect(gradeOf(id, {}, "The project holds no methylation data.")).toBe(true);
        expect(gradeOf(id, { "de.csv": TABLE }, "The project holds no methylation data.")).toBe(false);
    });

    test("the header of the written file decides, also when the script names the fields", () => {
        const script = "d.columns = ['gene', 'log2fc', 'fdr']\nd.to_csv('de_hits.tsv')\n";
        expect(gradeOf("step-keeps-request-deliverable", { "de.py": script, "de_hits.tsv": "gene\tlog2fc\tfdr\nA\t1\t0\n" })).toBe(true);
        expect(gradeOf("step-keeps-request-deliverable", { "de.py": script, "de_hits.tsv": "symbol\tlfc\tpadj\nA\t1\t0\n" })).toBe(false);
    });
});
