import { describe, expect, it } from "bun:test";

import { sandboxAnalysisStepStandardsPrompt, sandboxOrientCorePrompt } from "../../../prompts/sandbox-standards.js";
import { analystPrompt } from "../../../prompts/sandbox/analyst.js";
import { dataProfilerPrompt } from "../../../prompts/sandbox/data-profiler.js";
import { BUILTIN_AGENTS, builtinAgent } from "../../../catalog/builtins.js";
import type { CatalogServices } from "../../../catalog/equip.js";
import { createInMemoryCatalog, createInMemorySkillStore, ownedCatalogOf, testCatalogServices } from "../../../catalog/memory.js";
import { agentIdentityOf, resolveCatalog } from "../../../catalog/resolve.js";
import { buildConnectorTools } from "../../../connectors/build.js";
import type { AgentDefinition } from "../../../loop/types.js";

import { makeFakeSandboxAgentDeps } from "../__fixtures__/deps.js";
import { buildProfilerAgent, buildStepAgent, SANDBOX_AGENT_DEFAULT_MAX_ITERATIONS } from "../index.js";
import { presentGet } from "../../../lib/present.js";
import { agentOrThrow } from "../../../catalog/sign-in.js";
import type { StepSetupSnapshot } from "../../../catalog/snapshot.js";

const SANDBOX_AGENT_IDS = ["analyst", "drug-analyst", "data-profiler"] as const;

// A table, a paper, or a compressed file of the analysis reads on the host, thus each agent reads them in a script.
const READ_SCRIPT_TOOLS = ["read_table", "read_pdf", "list_archive"];

const skills = createInMemorySkillStore(
    [...new Set(BUILTIN_AGENTS.flatMap((agent) => agent.defaults.skills))].map((name) => ({ name, description: `The ${name} skill.` })),
);
const catalog = createInMemoryCatalog({ skills });
const services: CatalogServices = testCatalogServices(catalog);
const owned = ownedCatalogOf(catalog);
const deps = makeFakeSandboxAgentDeps();

/** The setup of an executor of the catalog, as the launch of a run snapshots it. */
async function setupOf(id: string, over: Partial<StepSetupSnapshot> = {}): Promise<StepSetupSnapshot> {
    const agent = presentGet(Object.fromEntries((await resolveCatalog(catalog)).agents), id);
    return { identity: agentIdentityOf(agent), attachments: agent.attachments, skills: {}, model: "claude-opus-4-7", templates: {}, ...over };
}

const agents: Record<string, AgentDefinition> = {
    analyst: agentOrThrow(await buildStepAgent(services, owned, deps, await setupOf("analyst"))),
    "drug-analyst": agentOrThrow(await buildStepAgent(services, owned, deps, await setupOf("drug-analyst"))),
    "data-profiler": agentOrThrow(await buildProfilerAgent(services, owned, deps)),
};

describe("the sandbox agents of the catalog", () => {
    it("builds each built-in executor and the profiler under its own id", () => {
        for (const id of SANDBOX_AGENT_IDS) expect(presentGet(agents, id).id).toBe(id);
    });

    it("every AgentDefinition is the role tools plus the tools of its connectors", async () => {
        const resolved = await resolveCatalog(catalog);
        // The workspace, lease, profile, skill, and environment tools: each sandbox agent gets them whatever it attaches.
        const ROLE_TOOLS = [
            "acquire_sandbox",
            "release_sandbox",
            "execute_command",
            "write_file",
            "edit_file",
            "read_file",
            "list_files",
            "file_stat",
            "grep",
            "inspect_data_profile",
            "skill_search",
            "skill_read",
            "list_available_packages",
        ];
        for (const id of SANDBOX_AGENT_IDS) {
            const def = presentGet(agents, id);
            const connectorIds = presentGet(Object.fromEntries(resolved.agents), id).attachments.connectors;
            const connectorTools = buildConnectorTools(catalog, resolved, connectorIds, services.connectorBase).map((tool) => tool.id);

            // The fixture deps wire no blocker, embedding, store, seam, or template step, thus the
            // direct surface is exactly the role tools, with no run_template.
            expect(new Set(def.tools.map((t) => t.id)), id).toEqual(new Set([...ROLE_TOOLS, id === "data-profiler" ? "scan_inputs" : "read_file_regions"]));
            // The lookups of outside sources run in a script, and the environment of the step stays direct.
            expect(new Set((def.scriptTools ?? []).map((t) => t.id)), id).toEqual(new Set([...connectorTools, ...READ_SCRIPT_TOOLS]));
        }
    });

    it("gives the Amass regulatory tool to the drug analyst only, and the patent tool to no sandbox agent", () => {
        for (const [id, def] of Object.entries(agents)) {
            const toolIds = new Set([...def.tools, ...(def.scriptTools ?? [])].map((t) => t.id));
            expect(toolIds.has("search_regulatory_approvals"), `${id} search_regulatory_approvals`).toBe(id === "drug-analyst");
            expect(toolIds.has("search_patents"), `${id} search_patents`).toBe(false);
        }
    });

    it("gives each host lookup only to the agents that need it, as script tools", () => {
        const holders: Record<string, readonly string[]> = {
            humanbase: ["analyst"],
            // The analyst maps genes to the Entrez IDs of HumanBase and to the UniProt accessions of InterPro.
            resolve_gene_ids: ["analyst"],
            get_protein_domains: ["analyst", "drug-analyst"],
        };
        for (const [id, def] of Object.entries(agents)) {
            for (const [toolId, agentIds] of Object.entries(holders)) {
                expect(
                    def.tools.some((t) => t.id === toolId),
                    `${id} declares ${toolId} directly`,
                ).toBe(false);
                expect(
                    (def.scriptTools ?? []).some((t) => t.id === toolId),
                    `${id} ${toolId}`,
                ).toBe(agentIds.includes(id));
            }
        }
    });

    it("gives the gnomAD frequency tool to the analyst only, as a script tool", () => {
        for (const [id, def] of Object.entries(agents)) {
            expect(
                def.tools.some((t) => t.id === "get_variant_frequencies"),
                `${id} declares get_variant_frequencies directly`,
            ).toBe(false);
            expect(
                (def.scriptTools ?? []).some((t) => t.id === "get_variant_frequencies"),
                `${id} get_variant_frequencies`,
            ).toBe(id === "analyst");
        }
    });

    it("every AgentDefinition.systemPrompt contains the sandbox layer verbatim", () => {
        for (const [id, def] of Object.entries(agents)) {
            expect(def.systemPrompt.length, `${id} prompt empty`).toBeGreaterThan(100);
            expect(def.systemPrompt.includes(sandboxOrientCorePrompt.trim()), `${id} missing sandboxOrientCorePrompt`).toBe(true);
        }
    });

    it("each agent that runs commands leaves the label of a slide closed", () => {
        for (const [id, { systemPrompt }] of Object.entries(agents)) {
            expect(systemPrompt.replaceAll("\n", " "), id).toContain("Never open, print, or save the label or the macro image of a slide");
        }
    });

    it("no agent's systemPrompt carries a per-step value — the whole catalog is cacheable", () => {
        // Composition is a pure function of the agent type: the fixture's analysis,
        // run, and step coordinates must reach no agent's prefix. One leak (an id, a
        // path, a leftover placeholder) and that agent's cache never hits again.
        for (const [id, def] of Object.entries(agents)) {
            expect(def.systemPrompt.includes("{{"), `${id} unsubstituted placeholder`).toBe(false);
            for (const leak of ["analysis-001", "run-001", "step-001", "/tmp/sessions"]) {
                expect(def.systemPrompt.includes(leak), `${id} leaks "${leak}"`).toBe(false);
            }
        }
    });

    it("the profiler omits the analysis-step layer", () => {
        const dataProfiler = presentGet(agents, "data-profiler");
        expect(dataProfiler.systemPrompt.includes(sandboxAnalysisStepStandardsPrompt.trim())).toBe(false);
    });

    it("an executor includes the analysis-step layer", () => {
        const analyst = presentGet(agents, "analyst");
        expect(analyst.systemPrompt.includes(sandboxAnalysisStepStandardsPrompt.trim())).toBe(true);
    });

    it("an executor names the default formats of its data", () => {
        for (const id of ["analyst", "drug-analyst"]) {
            const { systemPrompt } = presentGet(agents, id);
            expect(systemPrompt, id).toContain("Parquet for a table");
            expect(systemPrompt, id).toContain("`.h5ad` for an annotated matrix");
            expect(systemPrompt, id).toContain("OME-TIFF (`.ome.tif`) for an image");
            expect(systemPrompt, id).toContain("not a figure. Its own\nmetadata gives the names of the channels and the size of a pixel");
        }
    });

    it("the step contract holds no working preference, which belongs to the agent body", () => {
        expect(sandboxAnalysisStepStandardsPrompt).not.toContain("## Language Policy");
        expect(sandboxAnalysisStepStandardsPrompt).not.toContain("## Figure Standards");
        for (const id of ["analyst", "drug-analyst"]) expect(presentGet(agents, id).systemPrompt, id).toContain("## How You Work");
    });

    it("every AgentDefinition.model equals deps.model", () => {
        for (const [id, def] of Object.entries(agents)) {
            expect(def.model, `${id} model`).toBe("claude-opus-4-7");
        }
    });

    it("per-agent prompt text appears verbatim in the composed systemPrompt", () => {
        // Spot-check parity for two agents — one with appendAnalysisStepStandards
        // (analyst) and one without (data-profiler).
        expect(presentGet(agents, "analyst").systemPrompt.includes(analystPrompt.trim())).toBe(true);
        expect(presentGet(agents, "data-profiler").systemPrompt.includes(dataProfilerPrompt.trim())).toBe(true);
    });

    it("every agent takes the shared default cap — no per-agent override", () => {
        for (const id of SANDBOX_AGENT_IDS) {
            expect(builtinAgent(id).defaultMaxSteps, id).toBeUndefined();
        }
        for (const [id, def] of Object.entries(agents)) {
            expect(def.maxIterations, id).toBe(SANDBOX_AGENT_DEFAULT_MAX_ITERATIONS);
        }
    });
});

describe("buildStepAgent with the setup of the run", () => {
    it("takes the prompt, the attachments, and the model of the snapshot, not of the catalog of the moment", async () => {
        const analyst = await setupOf("analyst");
        const setup = await setupOf("analyst", {
            identity: { ...analyst.identity, prompt: "# Launch prompt" },
            attachments: { connectors: ["chembl"], mcp: [], skills: [] },
            model: "launch-model",
        });

        const agent = agentOrThrow(await buildStepAgent(services, owned, deps, setup));

        expect(agent.systemPrompt).toContain("# Launch prompt");
        expect(agent.systemPrompt).not.toContain(analystPrompt.trim());
        expect(agent.model).toBe("launch-model");
        expect(new Set((agent.scriptTools ?? []).map((tool) => tool.id))).toEqual(new Set(["chembl", ...READ_SCRIPT_TOOLS]));
    });

    it("builds an agent that the catalog no longer holds from its setup", async () => {
        const setup = await setupOf("analyst", {
            identity: { id: "lipid-analyst", name: "Lipid analyst", role: "executor", prompt: "You analyze lipids.", promptHash: "x" },
            attachments: { connectors: [], mcp: [], skills: [] },
        });

        const agent = agentOrThrow(await buildStepAgent(services, owned, deps, setup));

        expect(agent.id).toBe("lipid-analyst");
        expect(new Set((agent.scriptTools ?? []).map((t) => t.id))).toEqual(new Set(READ_SCRIPT_TOOLS));
    });

    it("gives the need of an attached MCP server that needs a sign-in, and no agent", async () => {
        const need = { target: { kind: "mcp" as const, url: "https://lims.example/mcp" }, owner: "analysis" as const };
        const signingIn: CatalogServices = {
            ...services,
            mcp: {
                toolsFor: () =>
                    Promise.resolve({ direct: [], script: [], unavailable: [{ server: "lims", at: new Date(), reason: "sign-in necessary", signIn: need }] }),
            },
        };
        const setup = await setupOf("analyst", { attachments: { connectors: [], mcp: ["lims"], skills: [] } });

        expect(await buildStepAgent(signingIn, owned, deps, setup)).toEqual({ need });
    });
});
