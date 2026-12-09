/**
 * The snapshot of the setup of a run. The launch writes it into the workflow input, and each step and the run agent
 * build from it. A project edit thus never changes a run in progress. The snapshot holds no secret: the credentials,
 * the headers and the env of an MCP server, and the on-off state of a connector come from the live catalog at each
 * build, thus an org policy still stops a connector at the next build.
 */

import { createHash } from "node:crypto";

import { z } from "zod";

import { stepTemplateOf } from "../schemas/workflow-state.js";
import type { AnalysisStep } from "../schemas/workflow-state.js";
import { resolveOwned, type OwnedCatalog } from "./equip.js";
import { agentIdentityOf, agentOfRole, builtinOfRole, type ResolvedAgent, type ResolvedCatalog } from "./resolve.js";
import { parseSkillFrontmatter } from "./skill-frontmatter.js";
import { parseCustomTemplateRef, type CustomTemplateVersion, type TemplateCatalog } from "./templates.js";
import type { AgentAttachments, AgentIdentity, ConnectorSettings, McpServerConfig, SkillInfo, SkillStore, VersionRef } from "./types.js";

const VersionRefSchema = z.object({ versionId: z.string().optional(), hash: z.string().optional() });

const AgentSetupSchema = z.object({
    identity: z.object({
        id: z.string(),
        name: z.string(),
        role: z.enum(["chat", "planner", "executor", "profiler", "run", "analogy", "reporter"]),
        prompt: z.string(),
        promptHash: z.string(),
    }),
    attachments: z.object({ connectors: z.array(z.string()).readonly(), mcp: z.array(z.string()).readonly(), skills: z.array(z.string()).readonly() }),
});

const SetupSchema = z.object({
    skills: z.record(z.string(), VersionRefSchema),
    mcpServers: z.record(z.string(), z.object({ target: z.string(), approval: z.enum(["always", "never"]), scriptable: z.boolean() })),
    connectors: z.record(
        z.string(),
        z.object({ endpoint: z.string().optional(), credentials: z.record(z.string(), z.string()).optional(), disabledTools: z.array(z.string()).readonly().optional() }),
    ),
    templates: z.record(z.string(), z.object({ versionId: z.string().optional(), hash: z.string() })),
});

export const StepSetupSnapshotSchema = SetupSchema.extend({ agent: AgentSetupSchema });

export const RunSetupSnapshotSchema = SetupSchema.extend({ agents: z.record(z.string(), AgentSetupSchema), runAgent: AgentSetupSchema });

/** The identity of an agent and its attachments, as the launch resolved them. */
export type AgentSetup = { readonly identity: AgentIdentity; readonly attachments: AgentAttachments };

/** The setup of a run: each executor of the plan, the run agent, and what their attachments name. */
export type RunSetupSnapshot = z.infer<typeof RunSetupSnapshotSchema>;

/** The part of the setup of a run that one agent builds from. */
export type StepSetupSnapshot = z.infer<typeof StepSetupSnapshotSchema>;

/** The server that a config reaches: the URL, or the command of a local server. */
export function mcpTargetOf(config: McpServerConfig): string {
    return config.transport.kind === "stdio" ? config.transport.command : config.transport.url;
}

/** The SHA-256 of the files of a template version, in path order. */
export function templateHashOf(version: CustomTemplateVersion): string {
    const hash = createHash("sha256");
    const files: Record<string, string> = { ...version.files, [version.entrypoint]: version.script };
    for (const path of Object.keys(files).sort()) hash.update(`${path}\0${files[path] ?? ""}\0`);
    return `sha256:${hash.digest("hex")}`;
}

function setupOf(agent: ResolvedAgent): AgentSetup {
    return { identity: agentIdentityOf(agent), attachments: agent.attachments };
}

/**
 * The snapshot of a run, from the resolved catalog of its analysis at the launch. `executors` maps each agent id of the
 * plan to its agent. A template of a step that the catalog does not hold stays out, and the step refuses it at the run.
 */
export async function snapshotOfRun(
    owned: OwnedCatalog,
    resolved: ResolvedCatalog,
    executors: ReadonlyMap<string, ResolvedAgent>,
    steps: readonly Pick<AnalysisStep, "template" | "grounding">[],
): Promise<RunSetupSnapshot> {
    const runAgent = setupOf(agentOfRole(resolved, "run") ?? builtinOfRole("run"));
    const agents = Object.fromEntries([...executors].map(([id, agent]) => [id, setupOf(agent)]));
    const attachments = [runAgent, ...Object.values(agents)].map((agent) => agent.attachments);
    const skillNames = new Set(attachments.flatMap((each) => each.skills));
    const mcpNames = new Set(attachments.flatMap((each) => each.mcp));
    const connectorIds = new Set(attachments.flatMap((each) => each.connectors));

    const skills: Record<string, VersionRef> = {};
    for (const info of await owned.catalog.skills.list()) {
        if (skillNames.has(info.name)) skills[info.name] = { versionId: info.versionId, hash: info.hash };
    }
    const mcpServers: RunSetupSnapshot["mcpServers"] = {};
    for (const name of mcpNames) {
        const config = resolved.mcpServers.get(name);
        if (config !== undefined) mcpServers[name] = { target: mcpTargetOf(config), approval: config.approval, scriptable: config.scriptable };
    }
    const connectors: RunSetupSnapshot["connectors"] = {};
    for (const id of connectorIds) {
        const settings = resolved.connectors.get(id);
        if (settings !== undefined) connectors[id] = { endpoint: settings.endpoint, credentials: settings.credentials, disabledTools: settings.disabledTools };
    }
    const templates: RunSetupSnapshot["templates"] = {};
    for (const step of steps) {
        const ref = stepTemplateOf(step);
        const parsed = ref === undefined ? undefined : parseCustomTemplateRef(ref);
        if (ref === undefined || parsed === undefined) continue;
        const version = await owned.catalog.templates?.get(parsed.id, parsed.version);
        if (version !== undefined) templates[ref] = { versionId: version.versionId, hash: version.hash ?? templateHashOf(version) };
    }
    return { agents, runAgent, skills, mcpServers, connectors, templates };
}

/** The part of the snapshot of a run that one agent builds from. */
export function agentSnapshotOf(run: RunSetupSnapshot, agent: AgentSetup): StepSetupSnapshot {
    const pick = <T>(record: Readonly<Record<string, T>>, keys: readonly string[]): Record<string, T> =>
        Object.fromEntries(keys.flatMap((key) => (record[key] === undefined ? [] : [[key, record[key]]])));
    return {
        agent,
        skills: pick(run.skills, agent.attachments.skills),
        mcpServers: pick(run.mcpServers, agent.attachments.mcp),
        connectors: pick(run.connectors, agent.attachments.connectors),
        templates: run.templates,
    };
}

function pinnedSkills(base: SkillStore, pins: StepSetupSnapshot["skills"]): SkillStore {
    const at = (skill: string, ref: VersionRef | undefined): VersionRef | undefined => ref ?? pins[skill];
    return {
        // The index of the agent describes the version of the snapshot, thus it reads the `SKILL.md` of that version.
        list: async () => {
            const infos: SkillInfo[] = [];
            for (const [name, ref] of Object.entries(pins)) {
                const text = await base.read(name, "SKILL.md", ref);
                if (text === undefined) continue;
                const parsed = parseSkillFrontmatter(text);
                if (parsed.ok) infos.push({ ...parsed.skill, name, versionId: ref.versionId, hash: ref.hash });
            }
            return infos;
        },
        files: (skill, ref) => base.files(skill, at(skill, ref)),
        read: (skill, path, ref) => base.read(skill, path, at(skill, ref)),
        size: (skill, path, ref) => base.size(skill, path, at(skill, ref)),
    };
}

/** A version whose content is not the content of the snapshot. A published version must never change. */
export class TemplateVersionChanged extends Error {
    override readonly name = "TemplateVersionChanged";
}

function pinnedTemplates(base: TemplateCatalog, pins: StepSetupSnapshot["templates"]): TemplateCatalog {
    return {
        list: base.list,
        get: async (id, version, ref) => {
            const pin = pins[`custom/${id}@${version}`];
            const found = await base.get(id, version, ref ?? pin);
            if (found === undefined || pin === undefined) return found;
            const hash = found.hash ?? templateHashOf(found);
            if (hash !== pin.hash) throw new TemplateVersionChanged(`the template custom/${id}@${version} changed after the launch of the run`);
            return found;
        },
    };
}

/**
 * The catalog and the resolution of a build from a snapshot. The attachments, the skill versions, and the template
 * versions come from the snapshot. The live catalog gives the credentials, the config of each MCP server, and which
 * connectors are on. A server whose live config is absent, or reaches another target, is absent.
 */
export async function pinnedCatalog(
    owned: OwnedCatalog,
    snapshot: StepSetupSnapshot,
): Promise<{ readonly owned: OwnedCatalog; readonly resolved: ResolvedCatalog }> {
    const live = await resolveOwned(owned);
    const connectors = new Map<string, ConnectorSettings>();
    for (const [id, settings] of Object.entries(snapshot.connectors)) {
        if (live.connectors.has(id)) connectors.set(id, { id, enabled: true, ...settings });
    }
    const mcpServers = new Map<string, McpServerConfig>();
    for (const [name, pinned] of Object.entries(snapshot.mcpServers)) {
        const config = live.mcpServers.get(name);
        if (config !== undefined && mcpTargetOf(config) === pinned.target) mcpServers.set(name, { ...config, approval: pinned.approval, scriptable: pinned.scriptable });
    }
    const catalog = {
        ...owned.catalog,
        skills: pinnedSkills(owned.catalog.skills, snapshot.skills),
        templates: owned.catalog.templates === undefined ? undefined : pinnedTemplates(owned.catalog.templates, snapshot.templates),
    };
    return { owned: { ...owned, catalog }, resolved: { ...live, connectors, mcpServers } };
}
