import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { zipSync } from "fflate";

import { SOULExecutionCore, SOULIdentity, SOULConversationalPrompt } from "../../../prompts/SOUL.js";
import { sandboxOrientCorePrompt, sandboxOrientCorePromptFor, sandboxAnalysisStepStandardsPrompt } from "../../../prompts/sandbox-standards.js";
import type { ToolOutputStore } from "../../../loop/tool-output.js";
import { makeToolContext } from "../../../tools/__fixtures__/tool-context.js";
import { createFileMetadataCell } from "../../../tools/sandbox/submit-file-metadata.js";
import { createStepReportTool, REPORT_TOOL_ID } from "../../../tools/sandbox/report-blocker.js";
import { createPubMedTool } from "../../../tools/bio/pubmed.js";
import { searchGeneTool } from "../../../tools/bio/search-gene.js";
import { equipAttachments } from "../../../catalog/equip.js";
import { createInMemoryCatalog, ownedCatalogOf, createInMemorySkillStore, equipmentOf, testCatalogServices } from "../../../catalog/memory.js";
import { resolveCatalog } from "../../../catalog/resolve.js";

import { makeFakeSandboxAgentDeps } from "../__fixtures__/deps.js";
import { createSandboxAgent, type SandboxAgentDeps, type SandboxAgentSpec } from "../shared.js";
import { SANDBOX_AGENT_DEFAULT_MAX_ITERATIONS } from "../types.js";
import type { CitationResolver } from "../../../citations/types.js";
import { presentFind, presentLast } from "../../../lib/present.js";
import { computeSha256 } from "../../../lib/fs-helpers.js";
import { buildPdf } from "../../../lib/test/pdf-fixture.js";
import { ProvenanceCollector } from "../../../provenance/collector.js";
import { feedExecFrame } from "../../../provenance/exec-frame.js";
import { readToolCallRecord } from "../../../tools/define-tool.js";
import { diskVersionOf } from "../../../workspace/confined-open.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { UNUSED_DOWNLOADS } from "../../../downloads/__fixtures__/unused.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";

const body = "# Test Agent\n\nDo testy things.";

const spec: SandboxAgentSpec = {
    id: "test-agent",
    role: "executor",
    prompt: body,
    equipment: equipmentOf({ connectorTools: [createPubMedTool({ ncbiApiKey: () => Promise.resolve(undefined) }), searchGeneTool] }),
};

const bare: SandboxAgentSpec = { ...spec, equipment: equipmentOf() };

const ORIENT_CORE_MARKER = "# Sandbox Environment";
const ANALYSIS_STEP_MARKER = "# Sandbox Analysis-Step Conventions";
const READ_SCRIPT_TOOLS = ["read_table", "list_archive", "read_pdf"];

describe("createSandboxAgent", () => {
    it("returns an AgentDefinition with id, model, composed prompt, tools, maxIterations", () => {
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), spec);

        expect(def.id).toBe("test-agent");
        expect(def.model).toBe("claude-opus-4-7");
        expect(def.maxIterations).toBe(SANDBOX_AGENT_DEFAULT_MAX_ITERATIONS);

        // System prompt = SOUL execution core + agent body + sandbox layer. A
        // sandbox agent is headless: it carries every hard guardrail, and
        // neither human-facing layer.
        expect(def.systemPrompt).toContain(SOULExecutionCore.trim());
        expect(def.systemPrompt).not.toContain(SOULIdentity.trim());
        expect(def.systemPrompt).not.toContain(SOULConversationalPrompt.trim());
        expect(def.systemPrompt).toContain(body.trim());
        // The sandbox layers are static, so they appear verbatim — nothing is
        // substituted into them on the way in.
        expect(def.systemPrompt).toContain(sandboxOrientCorePrompt.trim());
        expect(def.systemPrompt).toContain(sandboxAnalysisStepStandardsPrompt.trim());
    });

    it("composes a systemPrompt that is a pure function of the agent type — byte-identical across steps", () => {
        // The cacheable prefix. Two different steps, of two different runs, of two
        // different analyses, on the same agent: if any per-step value leaked into
        // the system prompt, every step would pay a full cache write and read
        // nothing back. Byte equality is the whole invariant.
        const stepOne = createSandboxAgent(
            makeFakeSandboxAgentDeps({
                analysisId: "analysis-001",
                allowedWritePrefix: "/tmp/sessions/analysis-001/runs/run-001/step-001",
            }),
            spec,
        );
        const stepTwo = createSandboxAgent(
            makeFakeSandboxAgentDeps({
                analysisId: "analysis-999",
                allowedWritePrefix: "/tmp/sessions/analysis-001/runs/run-777/qc-and-normalize",
            }),
            spec,
        );

        expect(stepTwo.systemPrompt).toBe(stepOne.systemPrompt);
    });

    it("leaks no per-step value and no unsubstituted placeholder into the systemPrompt", () => {
        const def = createSandboxAgent(
            makeFakeSandboxAgentDeps({
                analysisId: "analysis-001",
            }),
            spec,
        );

        // No placeholder survives (there are none left to substitute) …
        expect(def.systemPrompt).not.toContain("{{");
        // … and no concrete coordinate is interpolated in its place.
        for (const leak of ["analysis-001", "run-001", "step-001", "/tmp/sessions"]) {
            expect(def.systemPrompt).not.toContain(leak);
        }
    });

    it("gives the connector tools of the equipment as script tools, beside the role tools", () => {
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), spec);

        const toolIds = def.tools.map((t) => t.id);
        expect(toolIds).toContain("execute_command");
        expect(toolIds).toContain("write_file");
        expect(toolIds).toContain("edit_file");
        expect(toolIds).toContain("read_file");
        expect(toolIds).toContain("grep");
        expect(toolIds).toContain("list_available_packages");
        // A step runs inside its own run, and the run inspection gives step
        // paths only for a finished run, thus a sandbox agent has no use for it.
        expect(toolIds).not.toContain("inspect_run");
        // Only the profiler scans the inputs.
        expect(toolIds).not.toContain("scan_inputs");
        // The connector tools of the equipment, then the read tools of a script, and nothing else.
        expect((def.scriptTools ?? []).map((t) => t.id).sort()).toEqual(["pubmed", "search_gene", ...READ_SCRIPT_TOOLS].sort());
    });

    it("gives scan_inputs to the profiler role only", () => {
        const profiler = createSandboxAgent(makeFakeSandboxAgentDeps(), { ...bare, role: "profiler" });
        const executor = createSandboxAgent(makeFakeSandboxAgentDeps(), bare);

        expect(profiler.tools.map((t) => t.id)).toContain("scan_inputs");
        expect(executor.tools.map((t) => t.id)).not.toContain("scan_inputs");
    });

    it("gives the skill tools to an agent with no skills, and the skill index only to an agent with skills", () => {
        const none = createSandboxAgent(makeFakeSandboxAgentDeps(), bare);
        const withSkill = createSandboxAgent(makeFakeSandboxAgentDeps(), {
            ...bare,
            equipment: equipmentOf({ skills: [{ name: "enrichment", description: "Functional enrichment with GSEA and ORA" }] }),
        });

        for (const def of [none, withSkill]) {
            expect(def.tools.map((t) => t.id)).toContain("skill_search");
            expect(def.tools.map((t) => t.id)).toContain("skill_read");
        }
        expect(none.systemPrompt).not.toContain("## Your Skills");
        expect(withSkill.systemPrompt).toContain("- `enrichment`: Functional enrichment with GSEA and ORA");
    });

    it("gives download to an executor of a host with a download folder, and never to the profiler", () => {
        const holds = (deps: SandboxAgentDeps, role: SandboxAgentSpec["role"]) =>
            createSandboxAgent(deps, { ...spec, role }).tools.some((tool) => tool.id === "download");
        const bound = { ...makeFakeSandboxAgentDeps(), downloads: UNUSED_DOWNLOADS };

        expect(holds(bound, "executor")).toBe(true);
        expect(holds(bound, "profiler")).toBe(false);
        expect(holds(makeFakeSandboxAgentDeps(), "executor")).toBe(false);
    });

    it("wires inspect_data_profile as always-on substrate — no attachment gives it", () => {
        // The profile is the only record of what the input dataset IS, and no file
        // carries it, so every sandbox agent gets it whatever it attaches.
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), bare);

        expect(def.tools.map((t) => t.id)).toContain("inspect_data_profile");
    });

    it("wires the two lease tools as always-on substrate, also under readOnly", () => {
        for (const def of [createSandboxAgent(makeFakeSandboxAgentDeps(), bare), createSandboxAgent(makeFakeSandboxAgentDeps(), bare, { readOnly: true })]) {
            const ids = def.tools.map((t) => t.id);
            expect(ids).toContain("acquire_sandbox");
            expect(ids).toContain("release_sandbox");
        }
    });

    it("readOnly keeps inspect_data_profile — reading the profile is not a mutation", () => {
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), spec, { readOnly: true });

        expect(def.tools.map((t) => t.id)).toContain("inspect_data_profile");
    });

    it("readOnly drops write_file/edit_file but keeps execute_command + read tools", () => {
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), spec, {
            readOnly: true,
        });

        const toolIds = [...def.tools, ...(def.scriptTools ?? [])].map((t) => t.id);
        // Write surface is gone.
        expect(toolIds).not.toContain("write_file");
        expect(toolIds).not.toContain("edit_file");
        // execute_command + all read tools stay.
        expect(toolIds).toContain("execute_command");
        expect(toolIds).toContain("read_file");
        expect(toolIds).toContain("list_files");
        expect(toolIds).toContain("file_stat");
        expect(toolIds).toContain("grep");
    });

    it("default (writable) sandbox agent has write_file + edit_file", () => {
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), spec);
        const toolIds = [...def.tools, ...(def.scriptTools ?? [])].map((t) => t.id);
        expect(toolIds).toContain("write_file");
        expect(toolIds).toContain("edit_file");
    });

    it("appendAnalysisStepStandards=false drops the analysis-step layer", () => {
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), spec, {
            appendAnalysisStepStandards: false,
        });

        expect(def.systemPrompt).toContain(ORIENT_CORE_MARKER);
        expect(def.systemPrompt).not.toContain(ANALYSIS_STEP_MARKER);
    });

    it("per-agent defaultMaxSteps overrides the default cap", () => {
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), { ...spec, defaultMaxSteps: 35 });
        expect(def.maxIterations).toBe(35);
    });

    it("the citations connector gives the citation tool only when the shared resolver is supplied", async () => {
        const citationResolver = {
            resolveOne: () => {
                return Promise.reject(new Error("not executed in this roster test"));
            },
            resolveMany: () => {
                return Promise.reject(new Error("not executed in this roster test"));
            },
        } satisfies CitationResolver;
        const catalog = createInMemoryCatalog();
        const resolved = await resolveCatalog(catalog);
        const attachments = { connectors: ["citations"], mcp: [], skills: [] };
        const scriptIdsOf = async (resolver: CitationResolver | undefined): Promise<string[]> => {
            const equipment = await equipAttachments(
                testCatalogServices(catalog, { citationResolver: resolver }),
                ownedCatalogOf(catalog),
                resolved,
                attachments,
            );
            return (createSandboxAgent(makeFakeSandboxAgentDeps(), { ...spec, equipment }).scriptTools ?? []).map((tool) => tool.id);
        };

        expect(await scriptIdsOf(undefined)).not.toContain("resolve_citation");
        expect(await scriptIdsOf(citationResolver)).toContain("resolve_citation");
    });

    it("attaching the same connector twice does not duplicate its tool", async () => {
        const catalog = createInMemoryCatalog();
        const equipment = await equipAttachments(testCatalogServices(catalog), ownedCatalogOf(catalog), await resolveCatalog(catalog), {
            connectors: ["pubmed", "pubmed"],
            mcp: [],
            skills: [],
        });
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), { ...spec, equipment });
        const matches = (def.scriptTools ?? []).filter((t) => t.id === "pubmed");
        expect(matches).toHaveLength(1);
    });
});

describe("createSandboxAgent — the skill store of the equipment", () => {
    it("skill_read reads the SKILL.md of an attached skill from the store when no path is named", async () => {
        const store = createInMemorySkillStore([{ name: "enrichment", description: "GSEA", files: { "SKILL.md": "# Enrichment\n" } }]);
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), { ...bare, equipment: { ...equipmentOf(), skills: ["enrichment"], skillStore: store } });
        const tool = presentFind(def.tools, (t) => t.id === "skill_read");

        const result = (await tool.execute({ skill: "enrichment" }, makeToolContext().ctx))._unsafeUnwrap();

        expect(result).toEqual({ status: "ok", skill: "enrichment", path: "SKILL.md", content: "# Enrichment\n" });
    });
});

describe("createSandboxAgent — the farm-extension seam", () => {
    const extendAnalysisFarm = () => okAsync([]);

    it("a bound seam adds link_packages to the always-on substrate, and no attachment gives it", () => {
        const def = createSandboxAgent({ ...makeFakeSandboxAgentDeps(), extendAnalysisFarm }, bare);

        expect(def.tools.map((t) => t.id)).toContain("link_packages");
    });

    it("with no farm extension bound, the agent gets no link tool, and the composition does not throw", () => {
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), spec);

        expect(def.tools.map((t) => t.id)).not.toContain("link_packages");
    });

    it("the description names the failed-import trigger, and the result explains each outcome", () => {
        // A false absence sends the agent to report a package that the pool
        // holds, thus `unavailable` must never read as a reason for a missing report.
        const def = createSandboxAgent({ ...makeFakeSandboxAgentDeps(), extendAnalysisFarm }, spec);
        const description = presentFind(def.tools, (tool) => tool.id === "link_packages").description;

        expect(description).toContain("so an import that failed works without a restart");
        expect(description).toContain("the result says what to do about each");
    });

    it("the description names the prefixed retry", () => {
        // The spec scenario of the same name: the prefixed form is the remedy
        // of a two-track collision, thus a description that calls every
        // collision terminal contradicts the grammar the tool reads.
        const def = createSandboxAgent({ ...makeFakeSandboxAgentDeps(), extendAnalysisFarm }, spec);
        const description = presentFind(def.tools, (tool) => tool.id === "link_packages").description;

        expect(description).toContain("`collision`");
    });

    it("the description of list_available_packages stops at absent only when the seam is bound", () => {
        const closedWorld = "only what this tool reports is importable";
        const descriptionOf = (def: ReturnType<typeof createSandboxAgent>): string =>
            presentFind(def.tools, (tool) => tool.id === "list_available_packages").description;
        const bound = createSandboxAgent({ ...makeFakeSandboxAgentDeps(), extendAnalysisFarm }, spec);
        const unbound = createSandboxAgent(makeFakeSandboxAgentDeps(), spec);

        expect(descriptionOf(unbound)).toContain(closedWorld);
        expect(descriptionOf(bound)).not.toContain(closedWorld);
        expect(descriptionOf(bound)).toContain("call `link_packages` before treating it as missing");
    });

    it("a bound farm extension changes the tools and not the system prompt, which stays byte-stable across steps", () => {
        const boundOne = createSandboxAgent(
            { ...makeFakeSandboxAgentDeps({ allowedWritePrefix: "/tmp/sessions/analysis-001/runs/run-001/s1" }), extendAnalysisFarm },
            spec,
        );
        const boundTwo = createSandboxAgent(
            { ...makeFakeSandboxAgentDeps({ allowedWritePrefix: "/tmp/sessions/analysis-001/runs/run-001/s2" }), extendAnalysisFarm },
            spec,
        );
        const unbound = createSandboxAgent(makeFakeSandboxAgentDeps(), spec);

        expect(boundTwo.systemPrompt).toBe(boundOne.systemPrompt);
        expect(boundOne.systemPrompt).toBe(unbound.systemPrompt);
    });

    it("an err of the realization reads as unavailable per request, never as a raw tool error", async () => {
        const def = createSandboxAgent(
            {
                ...makeFakeSandboxAgentDeps(),
                extendAnalysisFarm: () => errAsync({ reason: "the dependency graph is unreadable", suspend: false }),
            },
            spec,
        );
        const tool = presentFind(def.tools, (t) => t.id === "link_packages");

        const result = (await tool.execute({ packages: ["scanpy", "Seurat"] }, makeToolContext().ctx))._unsafeUnwrap();

        expect(result).toEqual({
            outcomes: [
                { kind: "unavailable", spelling: "scanpy", reason: "the dependency graph is unreadable" },
                { kind: "unavailable", spelling: "Seurat", reason: "the dependency graph is unreadable" },
            ],
            notes: [expect.stringContaining("says nothing about the package")],
        });
    });

    it("link_packages calls the seam with the analysis of the step and returns the outcomes verbatim", async () => {
        const calls: Array<{ analysisId: string; spellings: string[] }> = [];
        const def = createSandboxAgent(
            {
                ...makeFakeSandboxAgentDeps({ analysisId: "an-42" }),
                extendAnalysisFarm: (analysisId, queries) => {
                    calls.push({ analysisId, spellings: queries.map((q) => q.spelling) });
                    return okAsync([
                        { kind: "linked", spelling: "scanpy", version: "1.10.0" },
                        { kind: "absent", spelling: "nonesuch", acquisitionPossible: true },
                    ]);
                },
            },
            spec,
        );
        const tool = presentFind(def.tools, (t) => t.id === "link_packages");

        const result = (await tool.execute({ packages: ["scanpy", "nonesuch"] }, makeToolContext().ctx))._unsafeUnwrap();

        expect(calls).toEqual([{ analysisId: "an-42", spellings: ["scanpy", "nonesuch"] }]);
        expect(result).toEqual({
            outcomes: [
                { kind: "linked", spelling: "scanpy", version: "1.10.0" },
                { kind: "absent", spelling: "nonesuch", acquisitionPossible: true },
            ],
            notes: [expect.stringContaining("Report the package as missing")],
        });
    });
});

describe("createSandboxAgent — the file-metadata output tool", () => {
    it("a file-metadata cell adds submit_file_metadata as the last tool, after the step tools", () => {
        const deps = { ...makeFakeSandboxAgentDeps(), stepTools: [createStepReportTool()] };

        const withCell = createSandboxAgent({ ...deps, fileMetadata: createFileMetadataCell() }, spec);
        const withoutCell = createSandboxAgent(deps, spec);

        const ids = withCell.tools.map((t) => t.id);
        expect(ids.at(-1)).toBe("submit_file_metadata");
        expect(ids.slice(0, -1)).toEqual(withoutCell.tools.map((t) => t.id));
        expect(ids.at(-2)).toBe(REPORT_TOOL_ID);
    });

    it("an agent with no cell, such as the data profiler, has no submit_file_metadata", () => {
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), spec);

        expect(def.tools.map((t) => t.id)).not.toContain("submit_file_metadata");
    });

    it("the system prompt is byte-identical with and without the cell", () => {
        const withCell = createSandboxAgent({ ...makeFakeSandboxAgentDeps(), fileMetadata: createFileMetadataCell() }, spec);
        const withoutCell = createSandboxAgent(makeFakeSandboxAgentDeps(), spec);

        expect(withCell.systemPrompt).toBe(withoutCell.systemPrompt);
    });

    it("the output tool refuses a call before the cell knows the files of the step", async () => {
        const def = createSandboxAgent({ ...makeFakeSandboxAgentDeps(), fileMetadata: createFileMetadataCell() }, spec);
        const tool = presentLast(def.tools);

        const result = await tool.execute({ files: [{ path: "output/a.csv", description: "d", dataType: "table", format: "csv" }] }, makeToolContext().ctx);

        expect(result.isErr()).toBe(true);
        const refusal = result._unsafeUnwrapErr();
        expect(refusal).toMatchObject({ retryable: false });
        expect(refusal.error).toContain("after the task");
    });
});

describe("createSandboxAgent — the toolchain keying of the orient core", () => {
    it("the store toolchain keeps the legacy orient core byte-identical", () => {
        expect(sandboxOrientCorePromptFor("store")).toBe(sandboxOrientCorePrompt);

        // The fixture client declares "store", the value the factory gives an
        // embedder that declares nothing.
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), spec);
        expect(def.systemPrompt).toContain(sandboxOrientCorePrompt.trim());
    });

    it("the declared image toolchain states that an acquisition is a host action", () => {
        const image = sandboxOrientCorePromptFor("image");
        expect(image).not.toBe(sandboxOrientCorePrompt);
        expect(image).toContain("An acquisition of a new package is a host action");
        // With a farm extension bound, a package absent from the farm can
        // still be linked, thus the toolchain text must not order a missing report.
        expect(image).not.toContain("report it as missing");

        // The bag carries the toolchain of the sandbox module, which is the value of the client, thus the text and
        // the environment cannot disagree.
        const deps = makeFakeSandboxAgentDeps();
        const def = createSandboxAgent({ ...deps, toolchainSource: "image" }, spec);
        expect(def.systemPrompt).toContain("An acquisition of a new package is a host action");
        expect(def.systemPrompt).not.toContain(sandboxOrientCorePrompt.trim());
    });
});

describe("createSandboxAgent — the read tool of a kept text", () => {
    const store: ToolOutputStore = { put: () => okAsync(undefined), get: () => okAsync(null) };
    const WORKSPACE_TOOLS = ["execute_command", "write_file", "edit_file", "read_file", "list_files", "file_stat", "grep", "workspace_search"];

    function lastWorkspaceIndex(ids: readonly string[]): number {
        return Math.max(...ids.map((id, index) => (WORKSPACE_TOOLS.includes(id) ? index : -1)));
    }

    it("a store adds read_tool_output directly after the workspace tools", () => {
        const withStore = createSandboxAgent({ ...makeFakeSandboxAgentDeps(), toolOutputStore: store }, spec);
        const withoutStore = createSandboxAgent(makeFakeSandboxAgentDeps(), spec);

        const ids = withStore.tools.map((t) => t.id);
        expect(ids.indexOf("read_tool_output")).toBe(lastWorkspaceIndex(ids) + 1);
        expect(ids.filter((id) => id !== "read_tool_output")).toEqual(withoutStore.tools.map((t) => t.id));
    });

    it("a read-only agent with a store keeps read_tool_output", () => {
        const def = createSandboxAgent({ ...makeFakeSandboxAgentDeps(), toolOutputStore: store }, spec, { readOnly: true });

        const ids = def.tools.map((t) => t.id);
        expect(ids).not.toContain("write_file");
        expect(ids.indexOf("read_tool_output")).toBe(lastWorkspaceIndex(ids) + 1);
    });

    it("the same deps with no store give no read_tool_output", () => {
        const def = createSandboxAgent(makeFakeSandboxAgentDeps(), spec, { readOnly: true });

        expect(def.tools.map((t) => t.id)).not.toContain("read_tool_output");
    });
});

describe("createSandboxAgent — the lineage of the workspace reads", () => {
    const COUNTS = "gene,count\nTP53,10\nKIT,4\n";
    const QC = "sample,ok\ns1,true\ns2,true\n";
    const SIBLING = "partial,scratch\n";
    const META = "sample,group\ns1,a\n";

    let root: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "step-reads-"));
        for (const dir of ["data/inputs/f1", "runs/run-001/qc/output", "runs/run-001/sibling/output", "runs/run-001/step-001"]) {
            mkdirSync(join(root, dir), { recursive: true });
        }
        writeFileSync(join(root, "data/inputs/f1/counts.csv"), COUNTS);
        writeFileSync(join(root, "data/inputs/f1/meta.csv"), META);
        writeFileSync(join(root, "runs/run-001/qc/output/qc.csv"), QC);
        writeFileSync(join(root, "runs/run-001/sibling/output/x.csv"), SIBLING);
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    function setup(): { def: ReturnType<typeof createSandboxAgent>; collector: ProvenanceCollector } {
        const collector = new ProvenanceCollector({ stepId: "step-001", runId: "run-001", dependsOn: ["qc"] });
        const base = makeFakeSandboxAgentDeps({ allowedWritePrefix: join(root, "runs/run-001/step-001") });
        const def = createSandboxAgent(
            {
                ...base,
                workspaceFs: createWorkspaceFilesystem(
                    diskReads({
                        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                        resolveWorkspaceRoot: () => Promise.resolve(root),
                    }),
                ),
                lineageCollector: collector,
                step: { ...base.step, workspaceRoot: root },
            },
            spec,
        );
        return { def, collector };
    }

    /** Run one call of a tool of the agent, and fold its record as the loop does after the round. */
    async function call(def: ReturnType<typeof createSandboxAgent>, id: string, input: unknown): Promise<unknown> {
        const tool = presentFind(def.tools, (t) => t.id === id);
        const result = (await tool.execute(input, makeToolContext().ctx))._unsafeUnwrap();
        tool.foldCallRecord?.(readToolCallRecord(result), { model: "test-model" }, makeToolContext().ctx.session, "test-tool-call");
        return result;
    }

    function inputs(collector: ProvenanceCollector): { path: string; hash: string; source: string; stepId?: string }[] {
        return collector.getTrackedInputs().map((ref) => ({ path: ref.path, hash: ref.hash, source: ref.source, stepId: ref.stepId }));
    }

    it("each tool that reads a file gives the log the version of the host and the size of the whole file", async () => {
        const { def, collector } = setup();
        writeFileSync(join(root, "data/inputs/f1/paper.pdf"), buildPdf(1));
        writeFileSync(join(root, "data/inputs/f1/all.zip"), zipSync({ "counts.csv": Buffer.from(COUNTS) }));
        const calls = [
            ...[{ headLines: 1 }, { tailLines: 1 }].map((input) => ({ id: "read_file", path: "data/inputs/f1/meta.csv", input, isPart: true })),
            { id: "read_file", path: "data/inputs/f1/meta.csv" },
            { id: "grep", path: "data/inputs/f1/counts.csv", input: { pattern: "TP53" } },
            { id: "read_table", path: "data/inputs/f1/counts.csv" },
            // The pages of a PDF are the part that the agent got.
            { id: "read_pdf", path: "data/inputs/f1/paper.pdf", isPart: true },
            { id: "list_archive", path: "data/inputs/f1/all.zip" },
        ];
        const scriptTools = def.scriptTools ?? [];
        for (const { id, path, input } of calls) await call({ ...def, tools: [...def.tools, ...scriptTools] }, id, { path: `/analysis-001/${path}`, ...input });

        expect(collector.getActs()).toEqual(
            calls.map(({ path, isPart }) => {
                const stats = statSync(join(root, path), { bigint: true });
                const digest = isPart === true ? null : computeSha256(readFileSync(join(root, path)));
                return { kind: "tool_read", path, version: diskVersionOf(stats), size: Number(stats.size), digest };
            }),
        );
    });

    it("each tool of a sandbox agent says if it gives the content of a file, and each one that does has a record of its reads", () => {
        // A tool that opens a file on the host and is in no list here is a read that the provenance log never has.
        const givesContent = ["read_file", "grep", "read_file_regions", "read_table", "read_pdf", "list_archive"];
        const givesNone = [
            // These act on the lease, the environment, or the files of the own step.
            ...["acquire_sandbox", "release_sandbox", "execute_command", "write_file", "edit_file", "run_template", "link_packages", "list_available_packages"],
            // These give a list, a stored word, or a text of the conversation.
            ...["list_files", "file_stat", "workspace_search", "inspect_data_profile", "read_tool_output", "skill_read", "skill_search"],
            // The download has a fact of its own.
            ...["download", "submit_file_metadata"],
        ];
        const base = makeFakeSandboxAgentDeps();
        const unused = () => Promise.reject(new Error("no test calls it"));
        const collector = new ProvenanceCollector({ stepId: "step-001", runId: "run-001", dependsOn: [] });
        const { tools, scriptTools = [] } = createSandboxAgent(
            {
                ...base,
                lineageCollector: collector,
                step: { ...base.step, template: { ref: "tpl-x@1.0.0" } },
                templateSource: { contract: unused, render: unused },
                embedding: { dimensions: 3, embed: () => okAsync([]) },
                downloads: UNUSED_DOWNLOADS,
                extendAnalysisFarm: () => okAsync([]),
                toolOutputStore: { put: () => okAsync(undefined), get: () => okAsync(null) },
                fileMetadata: createFileMetadataCell(),
            },
            bare,
        );

        const made = [...tools, ...scriptTools];
        expect(new Set(made.map(({ id }) => id))).toEqual(new Set([...givesContent, ...givesNone]));
        for (const tool of made) if (givesContent.includes(tool.id)) expect([tool.id, tool.foldCallRecord !== undefined]).toEqual([tool.id, true]);
    });

    it("a whole-file read_file of a data file records an analysis input with the hash of the bytes that it read", async () => {
        const { def, collector } = setup();

        await call(def, "read_file", { path: "/analysis-001/data/inputs/f1/counts.csv" });

        expect(inputs(collector)).toEqual([{ path: "/analysis-001/data/inputs/f1/counts.csv", hash: computeSha256(Buffer.from(COUNTS)), source: "input" }]);
    });

    it("a window read of a declared dependency records an artifact input, and leaves its hash to the reconcile", async () => {
        const { def, collector } = setup();

        await call(def, "read_file", { path: "/analysis-001/runs/run-001/qc/output/qc.csv", headLines: 1 });

        expect(inputs(collector)).toEqual([{ path: "/analysis-001/runs/run-001/qc/output/qc.csv", hash: "", source: "artifact", stepId: "qc" }]);
    });

    it("a read of an undeclared sibling returns its content and records no input", async () => {
        const { def, collector } = setup();

        const result = await call(def, "read_file", { path: "/analysis-001/runs/run-001/sibling/output/x.csv" });

        expect(result).toMatchObject({ status: "ok", content: SIBLING });
        expect(inputs(collector)).toEqual([]);
    });

    it("grep records each file whose lines its result returns, and no file that it searched with no match", async () => {
        const { def, collector } = setup();

        await call(def, "grep", { pattern: "TP53", path: "/analysis-001/data" });

        expect(inputs(collector)).toEqual([{ path: "/analysis-001/data/inputs/f1/counts.csv", hash: computeSha256(Buffer.from(COUNTS)), source: "input" }]);
    });

    it("a file that read_file and execute_command read is one input, under one key", async () => {
        const { def, collector } = setup();

        await call(def, "read_file", { path: "/analysis-001/data/inputs/f1/counts.csv" });
        feedExecFrame({
            callId: "c1",
            by: { model: "test-model" },
            collector,
            mountRoot: "/analysis-001",
            command: ["python3", "scripts/de.py"],
            exitCode: 0,
            durationMs: 1,
            provenance: { disabled: false, reads: [{ path: "/analysis-001/data/inputs/f1/counts.csv", layers: [] }], writes: [], deletes: [] },
        });

        expect(collector.getTrackedInputs()).toHaveLength(1);
    });

    it("the read_pdf script tool of the agent folds its reads into the collector", () => {
        const { def, collector } = setup();
        const readPdf = presentFind(def.scriptTools ?? [], (t) => t.id === "read_pdf");

        readPdf.foldCallRecord?.(
            { reads: [{ path: "data/inputs/f1/paper.pdf", hash: computeSha256(Buffer.from("%PDF-1.4")) }] },
            { model: "test-model" },
            makeToolContext().ctx.session,
            "test-tool-call",
        );

        expect(inputs(collector)).toEqual([{ path: "/analysis-001/data/inputs/f1/paper.pdf", hash: computeSha256(Buffer.from("%PDF-1.4")), source: "input" }]);
    });

    it("an agent with no collector has the read record too, because the log takes it from the call", async () => {
        const base = makeFakeSandboxAgentDeps({ allowedWritePrefix: join(root, "runs/run-001/step-001") });
        const def = createSandboxAgent(
            {
                ...base,
                workspaceFs: createWorkspaceFilesystem(
                    diskReads({
                        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                        resolveWorkspaceRoot: () => Promise.resolve(root),
                    }),
                ),
                step: { ...base.step, workspaceRoot: root },
            },
            spec,
        );

        const result = await call(def, "read_file", { path: "/analysis-001/data/inputs/f1/counts.csv" });

        expect(readToolCallRecord(result)).toMatchObject({ reads: [{ path: "data/inputs/f1/counts.csv" }] });
    });
});
