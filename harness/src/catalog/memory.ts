/**
 * A catalog that holds its content in memory. A test, or a host with no user content, gives it to the harness.
 */

import type { Tool } from "../tools/define-tool.js";
import { skillIndex } from "../tools/sandbox/skills.js";
import type { TurnScope } from "../agents/turn-agent.js";
import type { ConnectorBase } from "../connectors/build.js";
import type { AgentEquipment, CatalogServices, McpToolSource, OwnedCatalog, RoleSetup } from "./equip.js";
import { singleCatalog } from "./owner.js";
import type { RunModels, RunSetupSnapshot, StepSetupSnapshot } from "./snapshot.js";
import { agentIdentityOf, builtinOfRole } from "./resolve.js";
import type { CustomTemplateSummary, CustomTemplateVersion, TemplateCatalog } from "./templates.js";
import type {
    AgentCatalog,
    AgentEntry,
    CatalogOwner,
    CatalogPolicy,
    CatalogSession,
    ConnectorSettings,
    McpServerConfig,
    RoleAssignments,
    SingleAgentRole,
    SkillInfo,
    SkillStore,
} from "./types.js";

export type InMemorySkill = SkillInfo & {
    /** The files of the skill by relative path. `SKILL.md` is added from the name and the description when absent. */
    readonly files?: Readonly<Record<string, string>>;
};

export function createInMemorySkillStore(skills: readonly InMemorySkill[] = []): SkillStore {
    const byName = new Map<string, Readonly<Record<string, string>>>(
        skills.map((skill) => [
            skill.name,
            { "SKILL.md": `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n`, ...skill.files },
        ]),
    );
    return {
        list: () => Promise.resolve(skills.map(({ name, description }) => ({ name, description }))),
        files: (skill) => Promise.resolve(Object.keys(byName.get(skill) ?? {}).sort()),
        read: (skill, path) => Promise.resolve(byName.get(skill)?.[path]),
        size: (skill, path) => {
            const text = byName.get(skill)?.[path];
            return Promise.resolve(text === undefined ? undefined : Buffer.byteLength(text));
        },
    };
}

export type InMemoryTemplateCatalog = TemplateCatalog & {
    readonly pinned: ReadonlySet<string>;
};

export function createInMemoryTemplateCatalog(templates: readonly CustomTemplateVersion[] = []): InMemoryTemplateCatalog {
    const versions = new Map<string, CustomTemplateVersion>();
    const latest = new Map<string, CustomTemplateVersion>();
    for (const template of templates) {
        versions.set(`${template.id}@${template.version}`, template);
        const existing = latest.get(template.id);
        if (existing === undefined || template.version > existing.version) {
            latest.set(template.id, template);
        }
    }
    const pinned = new Set<string>();
    return {
        pinned,
        list: () =>
            Promise.resolve(
                [...latest.values()]
                    .sort((a, b) => a.id.localeCompare(b.id))
                    .map(({ id, version, label, description, language, realizes, packages, notes }): CustomTemplateSummary => ({
                        id,
                        version,
                        label,
                        description,
                        language,
                        realizes,
                        packages,
                        notes,
                    })),
            ),
        get: (id, version) => Promise.resolve(versions.get(`${id}@${version}`)),
        pin: (id, version) => {
            pinned.add(`${id}@${version}`);
            return Promise.resolve();
        },
    };
}

export type InMemoryCatalogContent = {
    readonly agents?: readonly AgentEntry[];
    readonly skills?: SkillStore;
    readonly templates?: TemplateCatalog;
    readonly mcpServers?: readonly McpServerConfig[];
    readonly connectors?: readonly ConnectorSettings[];
    readonly credentials?: Readonly<Record<string, string>>;
    readonly roles?: RoleAssignments;
    /** Absent: the policy of a host with no org, which permits self-customization. */
    readonly policy?: CatalogPolicy;
};

export function createInMemoryCatalog(content: InMemoryCatalogContent = {}): AgentCatalog {
    return {
        agents: () => Promise.resolve(content.agents ?? []),
        skills: content.skills ?? createInMemorySkillStore(),
        templates: content.templates,
        mcpServers: () => Promise.resolve(content.mcpServers ?? []),
        connectors: () => Promise.resolve(content.connectors ?? []),
        roles: () => Promise.resolve(content.roles ?? {}),
        credential: (name) => Promise.resolve(content.credentials?.[name]),
        policy: () => Promise.resolve(content.policy ?? { selfCustomization: true }),
    };
}

/** The equipment of an agent with the given tools and skills: a test builds an agent without a catalog. */
/** The setup of the built-in agent of `role` with the equipment of `content`. A test helper. */
export function setupOf(role: SingleAgentRole, content: Parameters<typeof equipmentOf>[0] = {}): RoleSetup {
    return { agent: builtinOfRole(role), equipment: equipmentOf(content) };
}

export function equipmentOf(
    content: { readonly connectorTools?: readonly Tool[]; readonly skills?: readonly InMemorySkill[]; readonly connectorIds?: readonly string[] } = {},
): AgentEquipment {
    const skills = content.skills ?? [];
    return {
        connectorIds: content.connectorIds ?? [],
        connectorTools: content.connectorTools ?? [],
        skills: skills.map((skill) => skill.name),
        skillIndex: skillIndex(
            skills,
            skills.map((skill) => skill.name),
        ),
        skillStore: createInMemorySkillStore(skills),
        mcp: { direct: [], script: [], unavailable: [] },
        signInNeeded: [],
    };
}

/** The session of a test that reads a catalog. */
export function testCatalogSession(analysisId = "analysis-1", userId = "user-1"): CatalogSession {
    return { identity: { user: userId }, scope: { kind: "analysis", analysisId }, auth: {} };
}

/** The turn of a test that builds a chat agent. */
export function testTurnScope(analysisId = "analysis-1", userId = "user-1"): TurnScope {
    return { analysisId, session: testCatalogSession(analysisId, userId) };
}

/** The catalog of a test as the catalog of the analysis, or of `owner`. */
export function ownedCatalogOf(catalog: AgentCatalog, owner: CatalogOwner = { kind: "analysis", analysisId: "analysis-1" }): OwnedCatalog {
    return { owner, catalog };
}

/** The MCP side of the services of a test: no server starts. */
export const NO_MCP_SERVERS: McpToolSource = { toolsFor: () => Promise.resolve({ direct: [], script: [], unavailable: [] }) };

/** The connector base of a test: a clone has no workspace, thus a test that clones gives its own base. */
export const TEST_CONNECTOR_BASE: ConnectorBase = { githubClone: { resolveWorkspaceRoot: () => Promise.reject(new Error("a test clones nothing")) } };

/** The services of a test over one catalog: no MCP server, the connector base of a test with `base` over it, and each local server permitted. */
export function testCatalogServices(catalog: AgentCatalog = createInMemoryCatalog(), base: Partial<ConnectorBase> = {}): CatalogServices {
    return { catalogs: singleCatalog(catalog), connectorBase: { ...TEST_CONNECTOR_BASE, ...base }, mcp: NO_MCP_SERVERS, resolve: { stdio: "allow" } };
}

/** The setup of a step of a test: an executor with no attachment and no pinned version, on the model of a test. */
export function testStepSetup(over: Partial<StepSetupSnapshot> = {}): StepSetupSnapshot {
    return {
        identity: { id: "analyst", name: "Analyst", role: "executor", prompt: "You analyze the data of a test.", promptHash: "sha256:test" },
        attachments: { connectors: [], mcp: [], skills: [] },
        skills: {},
        model: "test-model",
        templates: {},
        ...over,
    };
}

/** The setup of a run of a test: one step setup for each agent id, and the built-in run agent. */
export function testRunSetup(agentIds: readonly string[] = ["analyst"]): RunSetupSnapshot {
    const step = testStepSetup();
    const runner = builtinOfRole("run");
    return {
        agents: Object.fromEntries(agentIds.map((id) => [id, { ...step, identity: { ...step.identity, id } }])),
        runAgent: { identity: agentIdentityOf(runner), attachments: runner.attachments, skills: {}, model: step.model },
        templates: {},
    };
}

/** The models of a run of a test. */
export const TEST_RUN_MODELS: RunModels = { executor: "test-model", run: "test-model" };
