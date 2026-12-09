import { describe, expect, it } from "bun:test";

import { catalogOf, equipAttachments, type CatalogServices } from "../equip.js";
import { createInMemoryCatalog, createInMemorySkillStore, createInMemoryTemplateCatalog, testCatalogSession } from "../memory.js";
import { singleCatalog } from "../owner.js";
import { resolveCatalog } from "../resolve.js";
import { agentSnapshotOf, pinnedCatalog, snapshotOfRun, TemplateVersionChanged, type RunSetupSnapshot } from "../snapshot.js";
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
    const versionOf = (at?: VersionRef) => at?.versionId ?? current;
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
    return snapshotOfRun(owned, resolved, new Map([["lab-analyst", agent]]), []);
}

async function stepEquipment(catalog: AgentCatalog, run: RunSetupSnapshot) {
    const services: CatalogServices = { catalogs: singleCatalog(catalog), connectorBase: {} };
    const setup = agentSnapshotOf(run, run.agents["lab-analyst"] ?? run.runAgent);
    const pinned = await pinnedCatalog(catalogOf(services, { kind: "analysis", analysisId: "a1", runId: "r1" }, testCatalogSession("a1")), setup);
    return { pinned, equipment: await equipAttachments(services, pinned.owned, pinned.resolved, setup.agent.attachments, "executor") };
}

describe("the snapshot of a run", () => {
    it("holds the agent, its attachments, and the URL of each server, and no header value", async () => {
        const run = await launchSnapshot(createInMemoryCatalog({ agents: [LAB_ANALYST], mcpServers: [LIMS], skills: createInMemorySkillStore([{ name: "qc", description: "QC." }]) }));

        expect(run.agents["lab-analyst"]?.attachments).toEqual({ connectors: ["pubmed"], mcp: ["lims"], skills: ["qc"] });
        expect(run.mcpServers).toEqual({ lims: { target: "https://lims.example/mcp", approval: "never", scriptable: false } });
        expect(JSON.stringify(run)).not.toContain("secret-token");
        expect(run.runAgent.identity.role).toBe("run");
    });

    it("gives a step the part of its agent", async () => {
        const run = await launchSnapshot(createInMemoryCatalog({ agents: [LAB_ANALYST], mcpServers: [LIMS] }));
        const step = agentSnapshotOf(run, run.agents["lab-analyst"] ?? run.runAgent);
        expect(step.agent.identity.id).toBe("lab-analyst");
        expect(Object.keys(step.mcpServers)).toEqual(["lims"]);
    });
});

describe("a build from the snapshot", () => {
    it("drops a server that the project removed, and a server whose URL changed", async () => {
        const run = await launchSnapshot(createInMemoryCatalog({ agents: [LAB_ANALYST], mcpServers: [LIMS] }));
        const removed = await stepEquipment(createInMemoryCatalog({ agents: [LAB_ANALYST] }), run);
        const moved = await stepEquipment(
            createInMemoryCatalog({ agents: [LAB_ANALYST], mcpServers: [{ ...LIMS, transport: { kind: "http", url: "https://other.example/mcp", headers: {} } }] }),
            run,
        );
        expect(removed.pinned.resolved.mcpServers.has("lims")).toBe(false);
        expect(moved.pinned.resolved.mcpServers.has("lims")).toBe(false);
    });

    it("keeps the connectors of the snapshot, thus a connector that the project attached later is absent", async () => {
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

    it("reads the skill version of the snapshot after the project publishes a new one", async () => {
        const run = await launchSnapshot(createInMemoryCatalog({ agents: [LAB_ANALYST], skills: versionedSkills("v3") }));
        const { equipment } = await stepEquipment(createInMemoryCatalog({ agents: [LAB_ANALYST], skills: versionedSkills("v4") }), run);
        expect(run.skills).toEqual({ qc: { versionId: "v3", hash: "sha256:v3" } });
        expect(await equipment.skillStore.read("qc", "SKILL.md")).toContain("# QC v3");
        expect(equipment.skillIndex).toContain("The QC skill of v3.");
    });

    it("refuses a template version whose content changed after the launch", async () => {
        const template = (script: string) => {
            const built = buildCustomTemplateVersion({
                expectedId: "my-de",
                version: 1,
                templateMarkdown: ["---", "name: my-de", "description: DE", "parameters:", "  - name: counts_path", "---"].join("\n"),
                files: { "main.py": script },
            });
            if (!built.ok) throw new Error(JSON.stringify(built.gaps));
            return built.template;
        };
        const before = createInMemoryCatalog({ agents: [LAB_ANALYST], templates: createInMemoryTemplateCatalog([template("A = {{counts_path}}\n")]) });
        const owned = { owner: { kind: "analysis" as const, analysisId: "a1" }, catalog: before };
        const resolved = await resolveCatalog(before);
        const run = await snapshotOfRun(owned, resolved, new Map(), [{ template: "custom/my-de@1" }]);
        expect(Object.keys(run.templates)).toEqual(["custom/my-de@1"]);

        const same = await stepEquipment(before, run);
        expect(await same.pinned.owned.catalog.templates?.get("my-de", 1)).toBeDefined();
        const after = createInMemoryCatalog({ agents: [LAB_ANALYST], templates: createInMemoryTemplateCatalog([template("B = {{counts_path}}\n")]) });
        const changed = await stepEquipment(after, run);
        await expect(changed.pinned.owned.catalog.templates?.get("my-de", 1) ?? Promise.resolve(undefined)).rejects.toBeInstanceOf(TemplateVersionChanged);
    });
});
