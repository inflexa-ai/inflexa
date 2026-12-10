import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { createInMemoryTemplateCatalog } from "../../../catalog/memory.js";
import { buildCustomTemplateVersion } from "../../../catalog/template-files.js";
import { ProvenanceCollector } from "../../../provenance/collector.js";
import { leaseOverClient } from "../../../sandbox/__fixtures__/leases.js";
import type { ExecResult, SandboxRef } from "../../../sandbox/types.js";
import { stepWritePrefix } from "../../../workspace/paths.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createWorkspaceMutator } from "../../workspace/mutator.js";
import { fakeKnowledgeClient } from "../__fixtures__/fake-client.js";
import { createRunTemplateTool } from "../run-template.js";
import { createTemplateRouter, renderCustomTemplate } from "../template-router.js";

const ANALYSIS = "analysis-001";
const WORK_DIR = "/analysis-001/runs/run-1/T1S2/work";
const REF: SandboxRef = { sandboxId: "sb-1", host: "127.0.0.1", port: 8765, backend: "docker" };

function makeCustomTemplate() {
    const built = buildCustomTemplateVersion({
        expectedId: "my-de",
        version: 1,
        templateMarkdown: [
            "---",
            "name: my-de",
            "description: Custom Python DE script",
            "parameters:",
            "  - name: counts_path",
            "    description: Input counts",
            "  - name: alpha",
            "    type: number",
            "    default: 0.05",
            "  - name: use_shrink",
            "    type: boolean",
            "    default: true",
            "  - name: covariates",
            "    type: string_list",
            "    required: false",
            "  - name: method_name",
            "    adaptable: false",
            "    default: wald",
            "---",
            "",
            "# My DE",
        ].join("\n"),
        files: {
            "main.py": [
                "from helpers import run_de",
                "COUNTS = {{counts_path}}",
                "ALPHA = {{alpha}}",
                "SHRINK = {{use_shrink}}",
                "COVARIATES = {{covariates}}",
                "METHOD = {{method_name}}",
                "run_de(COUNTS, ALPHA, SHRINK, COVARIATES, METHOD)",
            ].join("\n"),
            "helpers.py": "def run_de(*args):\n    print(args)\n",
        },
    });
    if (!built.ok) throw new Error(JSON.stringify(built.gaps));
    return built.template;
}

describe("renderCustomTemplate", () => {
    it("renders typed Python literals, pinned defaults, absent optionals, and companion files", () => {
        const rendered = renderCustomTemplate(makeCustomTemplate(), { counts_path: "/a/counts.csv" });
        expect("ok" in rendered && rendered.ok).toBe(true);
        if (!("ok" in rendered)) return;
        expect(rendered.script).toContain('COUNTS = "/a/counts.csv"');
        expect(rendered.script).toContain("ALPHA = 0.05");
        expect(rendered.script).toContain("SHRINK = True");
        expect(rendered.script).toContain("COVARIATES = []");
        expect(rendered.script).toContain('METHOD = "wald"');
        expect(rendered.files).toEqual([{ path: "helpers.py", content: "def run_de(*args):\n    print(args)\n" }]);
        expect(rendered.snapshot).toBeUndefined();
        expect(rendered.template.method).toBeUndefined();
    });

    it("refuses caller values for pinned slots and unknown slots", () => {
        const refused = renderCustomTemplate(makeCustomTemplate(), { counts_path: "/a/counts.csv", method_name: "lrt" });
        expect("match" in refused && refused.match).toBe("rejected");
    });
});

describe("createTemplateRouter and run_template", () => {
    let base: string;
    beforeEach(() => {
        base = mkdtempSync(join(tmpdir(), "template-router-"));
    });
    afterEach(() => {
        rmSync(base, { recursive: true, force: true });
    });

    it("routes custom refs locally without a knowledge client and knowledge refs to knowledge when present", async () => {
        const custom = createInMemoryTemplateCatalog([makeCustomTemplate()]);
        const customOnly = createTemplateRouter({ custom });
        expect(customOnly).toBeDefined();
        if (!customOnly) return;

        const contract = await customOnly.contract("custom/my-de@1");
        expect("id" in contract && contract.id).toBe("my-de");

        const missingKnowledge = await customOnly.contract("tpl-deseq2@1.0.0");
        expect("match" in missingKnowledge && missingKnowledge.match).toBe("unavailable");

        const fake = fakeKnowledgeClient();
        const combined = createTemplateRouter({ knowledge: fake.client, custom });
        expect(combined).toBeDefined();
        if (!combined) return;
        const knowledgeContract = await combined.contract("tpl-deseq2-two-group@1.0.0");
        expect("id" in knowledgeContract).toBe(true);
    });

    it("rejects a custom template that the person cannot use, with the template and its owner", async () => {
        const router = createTemplateRouter({
            custom: { list: () => Promise.resolve([]), get: () => Promise.resolve({ kind: "not_shared", name: "my-de", owner: "Ada Lovelace" }) },
        });

        const rendered = await router?.render("custom/my-de@1", {});

        expect(rendered).toMatchObject({
            match: "rejected",
            message: "This plan uses the template 'my-de'. Ada Lovelace must give you access to it.",
        });
    });

    it("stages companion files and writes bare script filename without custom/ prefix", async () => {
        const custom = createInMemoryTemplateCatalog([makeCustomTemplate()]);
        const router = createTemplateRouter({ custom });
        if (!router) throw new Error("expected router");

        const workspaceRoot = join(base, ANALYSIS);
        const workingDir = stepWritePrefix({ workspaceRoot, runId: "run-1", stepId: "T1S2" });
        const collector = new ProvenanceCollector({ stepId: "T1S2", runId: "run-1" });
        const mutator = createWorkspaceMutator({ workspaceRoot, analysisId: ANALYSIS, workingDir, lineageCollector: collector });
        const execResult: ExecResult = { execId: "wf:1", exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 10, timedOut: false };
        const lease = leaseOverClient({ exec: () => Promise.resolve(execResult) }, REF);

        const tool = createRunTemplateTool({
            source: router,
            template: "custom/my-de@1",
            mutator,
            lease,
            workingDir: WORK_DIR,
            lineageCollector: collector,
            mountRoot: `/${ANALYSIS}`,
        });

        const { ctx } = makeToolContext();
        const output = (await tool.execute({ slots: { counts_path: "/analysis-001/data/counts.csv" } }, ctx))._unsafeUnwrap();
        expect(output).toMatchObject({
            status: "ran",
            script_path: `${WORK_DIR}/my-de.py`,
            companion_files: [`${WORK_DIR}/helpers.py`],
        });

        const scriptText = await readFile(join(workingDir, "my-de.py"), "utf8");
        const helperText = await readFile(join(workingDir, "helpers.py"), "utf8");
        expect(scriptText).toContain('COUNTS = "/analysis-001/data/counts.csv"');
        expect(helperText).toContain("def run_de");
    });
});
