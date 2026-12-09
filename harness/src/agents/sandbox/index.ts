/**
 * The sandbox agents: each executor and the data profiler, built from the catalog of the analysis.
 *
 * A step agent builds from the setup of its run: the prompt, the attachments, the skill versions, and the model come
 * from the snapshot of the launch. The live catalog gives the MCP servers, the connector settings, and the credentials.
 * No person answers a sandbox agent, thus an attached server that needs a sign-in gives a need, and the work pauses.
 */

import { equipAttachments, requiredRoleSetup, resolveOwned, type AgentEquipment, type CatalogServices, type OwnedCatalog } from "../../catalog/equip.js";
import { pinnedCatalog, type StepSetupSnapshot } from "../../catalog/snapshot.js";
import type { AgentBuild } from "../../catalog/sign-in.js";
import type { AgentDefinition } from "../../loop/types.js";
import { createTemplateRouter } from "../../tools/knowledge/template-router.js";
import { createSandboxAgent, type SandboxAgentDeps } from "./shared.js";

export { createSandboxAgent } from "./shared.js";
export type { SandboxAgentDeps, SandboxAgentSpec, SandboxStepCoords } from "./shared.js";
export { SANDBOX_AGENT_DEFAULT_MAX_ITERATIONS } from "./types.js";

/** The agent of a build with no person, or the first attached credential that needs a sign-in. */
function builtOrNeed(equipment: AgentEquipment, build: () => AgentDefinition): AgentBuild<AgentDefinition> {
    const need = equipment.signInNeeded[0];
    return need === undefined ? { agent: build() } : { need };
}

/** The step agent of a run, from the setup of its agent in the snapshot of the run. */
export async function buildStepAgent(
    services: CatalogServices,
    owned: OwnedCatalog,
    deps: SandboxAgentDeps,
    setup: StepSetupSnapshot,
): Promise<AgentBuild<AgentDefinition>> {
    const pinned = await pinnedCatalog(owned, setup);
    // A template step renders a custom template of the catalog of its analysis, at the version of the launch, else a
    // template of the knowledge plane.
    const stepDeps: SandboxAgentDeps = {
        ...deps,
        model: setup.model,
        templateSource: createTemplateRouter({ knowledge: deps.templateSource, custom: pinned.owned.catalog.templates }),
    };
    const equipment = await equipAttachments(services, pinned.owned, pinned.resolved, setup.attachments, "executor");
    const { id, prompt } = setup.identity;
    const live = pinned.resolved.agents.get(id);
    return builtOrNeed(equipment, () =>
        createSandboxAgent(stepDeps, {
            id,
            role: "executor",
            prompt,
            equipment,
            defaultMaxSteps: live?.role === "executor" ? live.defaultMaxSteps : undefined,
        }),
    );
}

/** The active data profiler with its attachments from the catalog. Its output is a JSON summary, thus no step standards. */
export async function buildProfilerAgent(services: CatalogServices, owned: OwnedCatalog, deps: SandboxAgentDeps): Promise<AgentBuild<AgentDefinition>> {
    const { agent, equipment } = await requiredRoleSetup(services, owned, await resolveOwned(owned), "profiler");
    return builtOrNeed(equipment, () =>
        createSandboxAgent(deps, { id: agent.id, role: "profiler", prompt: agent.prompt, equipment }, { appendAnalysisStepStandards: false }),
    );
}
