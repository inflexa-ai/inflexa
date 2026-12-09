/**
 * The sandbox agents: each executor and the data profiler, built from the catalog.
 *
 * A step agent keeps the prompt of the identity that its workflow wrote when it started, and it takes its tools from
 * the catalog at the time of the build. Thus a recovery keeps the instructions of the step and uses the tools that
 * are available then.
 */

import { DEFAULT_EXECUTOR_ID } from "../../catalog/builtins.js";
import { equipAgent, equipAttachments, requiredRoleSetup, resolveOwned, type CatalogServices, type OwnedCatalog } from "../../catalog/equip.js";
import { agentIdentityOf, type ResolvedAgent, type ResolvedCatalog } from "../../catalog/resolve.js";
import { pinnedCatalog, type StepSetupSnapshot } from "../../catalog/snapshot.js";
import type { AgentIdentity } from "../../catalog/types.js";
import type { SignInNeed } from "../../catalog/sign-in.js";
import type { AgentDefinition } from "../../loop/types.js";
import { createTemplateRouter } from "../../tools/knowledge/template-router.js";
import { createSandboxAgent, type SandboxAgentDeps } from "./shared.js";

export { createSandboxAgent } from "./shared.js";
export type { SandboxAgentDeps, SandboxAgentSpec, SandboxStepCoords } from "./shared.js";
export { SANDBOX_AGENT_DEFAULT_MAX_ITERATIONS } from "./types.js";

/**
 * The step agent of `agentId`. The prompt comes from the identity of the workflow input when the input has one. The
 * tools come from the catalog now: an agent that the catalog no longer holds runs with no attachments, and an input
 * with no identity runs on the catalog agent, or on the analyst when the catalog holds no such executor.
 */
/** The executor that a step of `agentId` runs on when its input has no identity: the catalog agent, else the analyst. */
function catalogExecutorOf(resolved: ResolvedCatalog, agentId: string): ResolvedAgent | undefined {
    const fromCatalog = resolved.agents.get(agentId);
    return fromCatalog?.role === "executor" ? fromCatalog : resolved.agents.get(DEFAULT_EXECUTOR_ID);
}

/**
 * The identity that the record of a step names: the identity of the input, else the identity of the catalog agent that
 * the step runs on. Undefined when the catalog holds no such executor and no fallback executor.
 */
export async function stepAgentIdentity(owned: OwnedCatalog, agentId: string, identity: AgentIdentity | undefined): Promise<AgentIdentity | undefined> {
    if (identity !== undefined) return identity;
    const agent = catalogExecutorOf(await resolveOwned(owned), agentId);
    return agent === undefined ? undefined : agentIdentityOf(agent);
}

export async function buildStepAgent(
    services: CatalogServices,
    owned: OwnedCatalog,
    deps: SandboxAgentDeps,
    agentId: string,
    identity: AgentIdentity | undefined,
    setup?: StepSetupSnapshot,
): Promise<BuiltAgent> {
    if (setup !== undefined) {
        // The snapshot of the run gives the prompt, the attachments, and the versions. The live catalog gives the rest.
        const pinned = await pinnedCatalog(owned, setup);
        const stepDeps: SandboxAgentDeps = { ...deps, templateSource: createTemplateRouter({ knowledge: deps.templateSource, custom: pinned.owned.catalog.templates }) };
        const equipment = await equipAttachments(services, pinned.owned, pinned.resolved, setup.agent.attachments, "executor");
        const { id, prompt } = setup.agent.identity;
        const live = pinned.resolved.agents.get(agentId);
        const agent = createSandboxAgent(stepDeps, { id, role: "executor", prompt, equipment, defaultMaxSteps: live?.role === "executor" ? live.defaultMaxSteps : undefined });
        return { agent, signInNeeded: equipment.signInNeeded };
    }
    const resolved = await resolveOwned(owned);
    // A template step renders a custom template of the catalog of its analysis, else a template of the knowledge plane.
    const stepDeps: SandboxAgentDeps = { ...deps, templateSource: createTemplateRouter({ knowledge: deps.templateSource, custom: owned.catalog.templates }) };
    const fromCatalog = resolved.agents.get(agentId);
    const current = fromCatalog?.role === "executor" ? fromCatalog : undefined;
    if (identity !== undefined) {
        const equipment = await equipAttachments(services, owned, resolved, current?.attachments ?? { connectors: [], mcp: [], skills: [] }, "executor");
        const agent = createSandboxAgent(stepDeps, { id: identity.id, role: "executor", prompt: identity.prompt, equipment, defaultMaxSteps: current?.defaultMaxSteps });
        return { agent, signInNeeded: equipment.signInNeeded };
    }
    const agent = catalogExecutorOf(resolved, agentId);
    if (agent === undefined) throw new Error(`no executor "${agentId}" and no fallback executor`);
    const equipment = await equipAgent(services, owned, resolved, agent);
    return {
        agent: createSandboxAgent(stepDeps, { id: agent.id, role: "executor", prompt: agent.prompt, equipment, defaultMaxSteps: agent.defaultMaxSteps }),
        signInNeeded: equipment.signInNeeded,
    };
}

/** The active data profiler with its attachments from the catalog. Its output is a JSON summary, thus no step standards. */
export async function buildProfilerAgent(services: CatalogServices, owned: OwnedCatalog, deps: SandboxAgentDeps): Promise<BuiltAgent> {
    const { agent, equipment } = await requiredRoleSetup(services, owned, await resolveOwned(owned), "profiler");
    return {
        agent: createSandboxAgent(deps, { id: agent.id, role: "profiler", prompt: agent.prompt, equipment }, { appendAnalysisStepStandards: false }),
        signInNeeded: equipment.signInNeeded,
    };
}

/** A sandbox agent, with each attached credential that needs a sign-in. */
export type BuiltAgent = {
    readonly agent: AgentDefinition;
    readonly signInNeeded: readonly SignInNeed[];
};
