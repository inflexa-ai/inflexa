import { describe, expect, it } from "bun:test";

import { catalogOf, equipAttachments, type CatalogServices } from "../equip.js";
import {
    createInMemoryCatalog,
    createInMemorySkillStore,
    createInMemoryTemplateCatalog,
    TEST_RUN_MODELS,
    testCatalogSession,
    testCatalogServices,
} from "../memory.js";
import { resolveCatalog } from "../resolve.js";
import { agentSnapshotOf, pinnedCatalog, pinnedVersionIdsOf, snapshotOfRun, type RunSetupSnapshot } from "../snapshot.js";
import type { TemplateCatalog } from "../templates.js";
import { buildCustomTemplateVersion } from "../template-files.js";
import type { AgentCatalog, AgentEntry, McpServerConfig, SkillStore, VersionRef } from "../types.js";

const LIMS: McpServerConfig = {
    name: "lims",
    transport: { kind: "http", url: "https://lims.example/mcp", headers: { authorization: "Bearer secret-token" } },
    approval: "never",
    scriptable: false,
};

/** A custom executor that attaches the server `lims`, the connector `pubmed`, and the skill `qc`. */
const LAB_ANALYST: AgentEntry = {
    kind: "custom",
    enabled: true,
    definition: {
        id: "lab-analyst",
        name: "Lab analyst",
        role: "executor",
        description: "Analyses of the lab.",
        prompt: "You analyze the lab data.",
        connectors: ["pubmed"],
        mcp: ["lims"],
        skills: ["qc"],
    },
};

/** A skill store that keeps the versions `v3` and `v4` of the skill `qc`. The current version is `current`. */
function versionedSkills(current: "v3" | "v4"): SkillStore {
    const text = (version: string) => `---\nname: qc\ndescription: The QC skill of ${version}.\n---\n# QC ${version}\n`;
    const versionOf = (at?: VersionRef) => (at !== undefined && "versionId" in at ? at.versionId : current);
    return {
        list: () => Promise.resolve([{ name: "qc", description: `The QC skill of ${current}.`, versionId: current, hash: `sha256:${current}` }]),
        files: (skill, at) => Promise.resolve(skill === "qc" && ["v3", "v4"].includes(versionOf(at)) ? ["SKILL.md"] : []),
        read: (skill, path, at) => Promise.resolve(skill === "qc" && path === "SKILL.md" ? text(versionOf(at)) : undefined),
        size: (skill, path, at) => Promise.resolve(skill === "qc" && path === "SKILL.md" ? text(versionOf(at)).length : undefined),
    };
}

async function launchSnapshot(catalog: AgentCatalog): Promise<RunSetupSnapshot> {
    const owned = { owner: { kind: "analysis" as const, analysisId: "a1", runId: "r1" }, catalog };
    const resolved = await resolveCatalog(catalog);
    const agent = resolved.agents.get("lab-analyst");
    if (agent === undefined) throw new Error("no lab-analyst");
    return (await snapshotOfRun(owned, resolved, new Map([["lab-analyst", agent]]), [], { executor: "step-model", run: "run-model" }))._unsafeUnwrap();
}

async function stepEquipment(catalog: AgentCatalog, run: RunSetupSnapshot) {
    const services: CatalogServices = testCatalogServices(catalog);
    const setup = agentSnapshotOf(run, run.agents["lab-analyst"] ?? run.runAgent);
    const pinned = await pinnedCatalog(catalogOf(services, { kind: "analysis", analysisId: "a1", runId: "r1" }, testCatalogSession("a1")), setup);
    return { pinned, equipment: await equipAttachments(services, pinned.owned, pinned.resolved, setup.attachments, "executor") };
}

describe("the snapshot of a run", () => {
    it("holds the agent, its attachments, and its model, and no MCP server, no connector setting, and no header value", async () => {
        const run = await launchSnapshot(
            createInMemoryCatalog({ agents: [LAB_ANALYST], mcpServers: [LIMS], skills: createInMemorySkillStore([{ name: "qc", description: "QC." }]) }),
        );

        expect(run.agents["lab-analyst"]?.attachments).toEqual({ connectors: ["pubmed"], mcp: ["lims"], skills: ["qc"] });
        expect(run.agents["lab-analyst"]?.model).toBe("step-model");
        expect(run.runAgent.model).toBe("run-model");
        expect(Object.keys(run).sort()).toEqual(["agents", "runAgent", "templates"]);
        expect(JSON.stringify(run)).not.toContain("secret-token");
        expect(run.runAgent.identity.role).toBe("run");
    });

    it("keeps an unversioned skill out of the pinned skills", async () => {
        const run = await launchSnapshot(
            createInMemoryCatalog({ agents: [LAB_ANALYST], skills: createInMemorySkillStore([{ name: "qc", description: "QC." }]) }),
        );
        expect(run.agents["lab-analyst"]?.skills).toEqual({});
    });

    it("gives a step the setup of its agent with the templates of the run", async () => {
        const run = await launchSnapshot(createInMemoryCatalog({ agents: [LAB_ANALYST], mcpServers: [LIMS] }));
        const step = agentSnapshotOf(run, run.agents["lab-analyst"] ?? run.runAgent);
        expect(step.identity.id).toBe("lab-analyst");
        expect(step.templates).toEqual(run.templates);
    });
});

describe("a build from the snapshot", () => {
    it("reads each MCP server from the live catalog: a removed server is absent, and a new URL applies", async () => {
        const run = await launchSnapshot(createInMemoryCatalog({ agents: [LAB_ANALYST], mcpServers: [LIMS] }));
        const removed = await stepEquipment(createInMemoryCatalog({ agents: [LAB_ANALYST] }), run);
        const moved = await stepEquipment(
            createInMemoryCatalog({
                agents: [LAB_ANALYST],
                mcpServers: [{ ...LIMS, transport: { kind: "http", url: "https://other.example/mcp", headers: {} } }],
            }),
            run,
        );
        expect(removed.pinned.resolved.mcpServers.has("lims")).toBe(false);
        expect(moved.pinned.resolved.mcpServers.get("lims")?.transport).toMatchObject({ url: "https://other.example/mcp" });
    });

    it("keeps the attachments of the snapshot, thus a connector that the analysis attached later is absent", async () => {
        const run = await launchSnapshot(createInMemoryCatalog({ agents: [LAB_ANALYST] }));
        const later: AgentEntry = { ...LAB_ANALYST, definition: { ...LAB_ANALYST.definition, connectors: ["pubmed", "chembl"] } };
        const { equipment } = await stepEquipment(createInMemoryCatalog({ agents: [later] }), run);
        expect(equipment.connectorIds).toEqual(["pubmed"]);
        expect(equipment.connectorTools.map((tool) => tool.id)).toEqual(["pubmed"]);
    });

    it("drops a connector that the org turned off after the launch", async () => {
        const run = await launchSnapshot(createInMemoryCatalog({ agents: [LAB_ANALYST] }));
        const { equipment } = await stepEquipment(createInMemoryCatalog({ agents: [LAB_ANALYST], connectors: [{ id: "pubmed", enabled: false }] }), run);
        expect(equipment.connectorTools).toEqual([]);
    });

    it("reads the skill version of the snapshot after the analysis publishes a new one", async () => {
        const run = await launchSnapshot(createInMemoryCatalog({ agents: [LAB_ANALYST], skills: versionedSkills("v3") }));
        const { equipment } = await stepEquipment(createInMemoryCatalog({ agents: [LAB_ANALYST], skills: versionedSkills("v4") }), run);
        expect(run.agents["lab-analyst"]?.skills).toEqual({ qc: { versionId: "v3" } });
        expect(await equipment.skillStore.read("qc", "SKILL.md")).toContain("# QC v3");
        expect(equipment.skillIndex).toContain("The QC skill of v3.");
    });

    it("pins each custom template of the plan by the version id of the host, and reads that version", async () => {
        const built = buildCustomTemplateVersion({
            expectedId: "my-de",
            version: 1,
            templateMarkdown: ["---", "name: my-de", "description: DE", "parameters:", "  - name: counts_path", "---"].join("\n"),
            files: { "main.py": "A = {{counts_path}}\n" },
        });
        if (!built.ok) throw new Error(JSON.stringify(built.gaps));
        const reads: (VersionRef | undefined)[] = [];
        const templates: TemplateCatalog = {
            list: () => Promise.resolve([]),
            get: (_id, _version, at) => {
                reads.push(at);
                return Promise.resolve({ ...built.template, versionId: "tv-1" });
            },
        };
        const catalog = createInMemoryCatalog({ agents: [LAB_ANALYST], templates });
        const run = (
            await snapshotOfRun(
                { owner: { kind: "analysis", analysisId: "a1" }, catalog },
                await resolveCatalog(catalog),
                new Map(),
                [{ template: "custom/my-de@1" }],
                TEST_RUN_MODELS,
            )
        )._unsafeUnwrap();
        expect(run.templates).toEqual({ "custom/my-de@1": "tv-1" });

        const { pinned } = await stepEquipment(catalog, run);
        await pinned.owned.catalog.templates?.get("my-de", 1);
        expect(reads.at(-1)).toEqual({ versionId: "tv-1" });
    });

    it("reads a template that the host does not version at its current files", async () => {
        const catalog = createInMemoryCatalog({ agents: [LAB_ANALYST], templates: createInMemoryTemplateCatalog([]) });
        const run = (
            await snapshotOfRun(
                { owner: { kind: "analysis", analysisId: "a1" }, catalog },
                await resolveCatalog(catalog),
                new Map(),
                [{ template: "custom/my-de@1" }],
                TEST_RUN_MODELS,
            )
        )._unsafeUnwrap();
        expect(run.templates).toEqual({});
    });

    it("refuses a template that the person of the launch cannot use, with its name and its owner", async () => {
        const templates: TemplateCatalog = {
            list: () => Promise.resolve([]),
            get: () => Promise.resolve({ kind: "not_shared", name: "my-de", owner: "Ada Lovelace" }),
        };
        const catalog = createInMemoryCatalog({ agents: [LAB_ANALYST], templates });

        const run = await snapshotOfRun(
            { owner: { kind: "analysis", analysisId: "a1" }, catalog },
            await resolveCatalog(catalog),
            new Map(),
            [{ template: "custom/my-de@1" }],
            TEST_RUN_MODELS,
        );

        expect(run._unsafeUnwrapErr()).toEqual({ kind: "not_shared", name: "my-de", owner: "Ada Lovelace" });
    });
});

describe("pinnedVersionIdsOf", () => {
    it("gives each skill and template version id of a run once, sorted, and leaves out a skill pinned by hash", async () => {
        const run = await launchSnapshot(
            createInMemoryCatalog({ agents: [LAB_ANALYST], skills: createInMemorySkillStore([{ name: "qc", description: "QC." }]) }),
        );
        const pinned: RunSetupSnapshot = {
            agents: { "lab-analyst": { ...run.runAgent, skills: { qc: { versionId: "sv-2" }, notes: { hash: "h-1" } } } },
            runAgent: { ...run.runAgent, skills: { qc: { versionId: "sv-2" } } },
            templates: { "custom/my-de@1": "tv-1" },
        };

        expect(pinnedVersionIdsOf(pinned)).toEqual(["sv-2", "tv-1"]);
    });
});
