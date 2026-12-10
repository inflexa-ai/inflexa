/**
 * The snapshot of the setup of a run. The launch writes it into the workflow input, and each step and the run agent
 * build from it. The snapshot holds what is mutable and defines an agent, and it references each content that is
 * immutable for each version:
 *
 * - the agents: the identity with the prompt, the attachments, and each attached skill as a version reference
 * - the model of each agent, as the launch resolved it, thus a recovery keeps the model
 * - each custom template of the plan, as the version id of its `custom/<id>@<version>`.
 *
 * The MCP servers, the connector settings, and the credentials are not in the snapshot. Each build reads them from the
 * live catalog, thus an org policy and a connector that the host turned off apply at the next step.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { stepTemplateOf } from "../schemas/workflow-state.js";
import type { AnalysisStep } from "../schemas/workflow-state.js";
import { resolveOwned, type OwnedCatalog } from "./equip.js";
import { agentIdentityOf, agentOfRole, builtinOfRole, type ResolvedAgent, type ResolvedCatalog } from "./resolve.js";
import { parseSkillFrontmatter } from "./skill-frontmatter.js";
import { parseCustomTemplateRef, type TemplateCatalog, type TemplateNotShared } from "./templates.js";
import type { SkillInfo, SkillStore, VersionRef } from "./types.js";

const VersionRefSchema = z.union([z.object({ versionId: z.string() }), z.object({ hash: z.string() })]);

const AgentSetupSchema = z.object({
    identity: z.object({
        id: z.string(),
        name: z.string(),
        role: z.enum(["chat", "planner", "executor", "profiler", "run", "analogy", "reporter"]),
        prompt: z.string(),
        promptHash: z.string(),
    }),
    attachments: z.object({ connectors: z.array(z.string()).readonly(), mcp: z.array(z.string()).readonly(), skills: z.array(z.string()).readonly() }),
    /** The version of each attached skill that the host versions. An unversioned skill reads its current files. */
    skills: z.record(z.string(), VersionRefSchema),
    model: z.string(),
});

/** The version id of each custom template of the plan, by its `custom/<id>@<version>`. */
const TemplatesSchema = z.record(z.string(), z.string());

export const StepSetupSnapshotSchema = AgentSetupSchema.extend({ templates: TemplatesSchema });

export const RunSetupSnapshotSchema = z.object({ agents: z.record(z.string(), AgentSetupSchema), runAgent: AgentSetupSchema, templates: TemplatesSchema });

/** The setup of one agent of a run. */
export type AgentSetup = z.infer<typeof AgentSetupSchema>;

/** The setup of a run: each executor of the plan, the run agent, and the custom templates of the plan. */
export type RunSetupSnapshot = z.infer<typeof RunSetupSnapshotSchema>;

/** The part of the setup of a run that one agent builds from. */
export type StepSetupSnapshot = z.infer<typeof StepSetupSnapshotSchema>;

/** The model of each agent of a run, as the host serves it at the launch. */
export type RunModels = {
    readonly executor: string;
    readonly run: string;
};

/** The reference of the version of a skill: its version id, else its content hash. A skill with neither is unversioned. */
export function versionRefOf(info: Pick<SkillInfo, "versionId" | "hash">): VersionRef | undefined {
    if (info.versionId !== undefined) return { versionId: info.versionId };
    if (info.hash !== undefined) return { hash: info.hash };
    return undefined;
}

function setupOf(agent: ResolvedAgent, skills: readonly SkillInfo[], model: string): AgentSetup {
    const pins: Record<string, VersionRef> = {};
    for (const info of skills) {
        const ref = agent.attachments.skills.includes(info.name) ? versionRefOf(info) : undefined;
        if (ref !== undefined) pins[info.name] = ref;
    }
    return { identity: agentIdentityOf(agent), attachments: agent.attachments, skills: pins, model };
}

/**
 * The snapshot of a run, from the resolved catalog of its analysis at the launch. `executors` maps each agent id of the
 * plan to its agent. A template of a step that the host does not version stays out, and the step reads its current
 * files. A template that the person of the launch cannot use refuses the snapshot.
 */
export async function snapshotOfRun(
    owned: OwnedCatalog,
    resolved: ResolvedCatalog,
    executors: ReadonlyMap<string, ResolvedAgent>,
    steps: readonly Pick<AnalysisStep, "template" | "grounding">[],
    models: RunModels,
): Promise<Result<RunSetupSnapshot, TemplateNotShared>> {
    const skills = await owned.catalog.skills.list();
    const runAgent = setupOf(agentOfRole(resolved, "run") ?? builtinOfRole("run"), skills, models.run);
    const agents = Object.fromEntries([...executors].map(([id, agent]) => [id, setupOf(agent, skills, models.executor)]));
    const templates: Record<string, string> = {};
    for (const step of steps) {
        const ref = stepTemplateOf(step);
        const parsed = ref === undefined ? undefined : parseCustomTemplateRef(ref);
        if (ref === undefined || parsed === undefined) continue;
        const version = await owned.catalog.templates?.get(parsed.id, parsed.version);
        if (version === undefined) continue;
        if ("kind" in version) return err(version);
        if (version.versionId !== undefined) templates[ref] = version.versionId;
    }
    return ok({ agents, runAgent, templates });
}

/** The version id of each skill and each template that a run pins, once each, sorted. A skill pinned by hash has none. */
export function pinnedVersionIdsOf(run: RunSetupSnapshot): string[] {
    const ids = new Set<string>(Object.values(run.templates));
    for (const agent of [...Object.values(run.agents), run.runAgent]) {
        for (const ref of Object.values(agent.skills)) if ("versionId" in ref) ids.add(ref.versionId);
    }
    return [...ids].sort();
}

/** The setup of one agent of a run, with the templates of the run. */
export function agentSnapshotOf(run: RunSetupSnapshot, agent: AgentSetup): StepSetupSnapshot {
    return { ...agent, templates: run.templates };
}

function pinnedSkills(base: SkillStore, pins: StepSetupSnapshot["skills"]): SkillStore {
    const at = (skill: string, ref: VersionRef | undefined): VersionRef | undefined => ref ?? pins[skill];
    return {
        // The index of the agent describes the version of the snapshot, thus a pinned skill reads the `SKILL.md` of that
        // version. An unversioned skill keeps its current entry.
        list: async () => {
            const infos: SkillInfo[] = [];
            for (const info of await base.list()) {
                if (pins[info.name] === undefined) infos.push(info);
            }
            for (const [name, ref] of Object.entries(pins)) {
                const text = await base.read(name, "SKILL.md", ref);
                if (text === undefined) continue;
                const parsed = parseSkillFrontmatter(text);
                if (parsed.ok) infos.push({ ...parsed.skill, name, ...ref });
            }
            return infos;
        },
        files: (skill, ref) => base.files(skill, at(skill, ref)),
        read: (skill, path, ref) => base.read(skill, path, at(skill, ref)),
        size: (skill, path, ref) => base.size(skill, path, at(skill, ref)),
    };
}

function pinnedTemplates(base: TemplateCatalog, pins: StepSetupSnapshot["templates"]): TemplateCatalog {
    return {
        list: base.list,
        get: (id, version, ref) => {
            const versionId = pins[`custom/${id}@${version}`];
            return base.get(id, version, ref ?? (versionId === undefined ? undefined : { versionId }));
        },
    };
}

/** The templates of a catalog, read at the versions of a snapshot. */
export function pinnedTemplatesOf(templates: TemplateCatalog | undefined, pins: StepSetupSnapshot["templates"]): TemplateCatalog | undefined {
    return templates === undefined ? undefined : pinnedTemplates(templates, pins);
}

/**
 * The catalog and the resolution of a build from a snapshot. The skill versions and the template versions come from
 * the snapshot. The live catalog gives the MCP servers, the connector settings, and the credentials.
 */
export async function pinnedCatalog(
    owned: OwnedCatalog,
    snapshot: StepSetupSnapshot,
): Promise<{ readonly owned: OwnedCatalog; readonly resolved: ResolvedCatalog }> {
    const catalog = {
        ...owned.catalog,
        skills: pinnedSkills(owned.catalog.skills, snapshot.skills),
        templates: pinnedTemplatesOf(owned.catalog.templates, snapshot.templates),
    };
    const pinned = { ...owned, catalog };
    return { owned: pinned, resolved: await resolveOwned(pinned) };
}
