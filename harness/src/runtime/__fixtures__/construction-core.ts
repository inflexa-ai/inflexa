/**
 * Construction-only dep bags for the runtime tests: every required member is
 * present so the assembly builds, and no workflow or agent ever runs, so every
 * seam that only a run would touch throws and names itself.
 */

import { okAsync } from "neverthrow";
import { Pool } from "pg";

import { makeFakeSandboxClient, makeFakeWorkspaceFs } from "../../agents/sandbox/__fixtures__/deps.js";
import { createNoopRunCharge } from "../../billing/noop-run-charge.js";
import { createLocalRunAuthorizer } from "../../auth/local-run-authorizer.js";
import { createNoopArtifactRegistry } from "../../execution/noop-artifact-registry.js";
import type { RunLauncher } from "../../execution/run-launcher.js";
import { unusedChatProvider } from "../../providers/__fixtures__/chat-provider.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import { join } from "node:path";

import type { ConversationAssemblyDeps, CoreSandboxDeps, CoreWorkflowDeps } from "../assemble.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";

/** A seam no case drives: the first call throws and names the seam. */
export function refuse(seam: string): never {
    throw new Error(`${seam}: not driven by this test`);
}

export function refuseEmbedding(): EmbeddingProvider {
    return { dimensions: 3, embed: () => refuse("embedding") };
}

export function refuseRunLauncher(): RunLauncher {
    return { launchWith: () => refuse("runLauncher") };
}

export function constructionSandboxStepDeps(): CoreWorkflowDeps["sandboxStep"] {
    return {
        pool: new Pool(),
        provider: unusedChatProvider(),
        embedding: refuseEmbedding(),
        artifactRegistry: createNoopArtifactRegistry({
            resolveWorkspaceRoot: () => refuse("resolveWorkspaceRoot"),
            resolveProjectView: () => refuse("resolveProjectView"),
        }),
        workspaceFs: makeFakeWorkspaceFs(),
        resolveWorkspaceRoot: () => Promise.resolve("/tmp/sessions/analysis-001"),
        model: "test/model",
        agentDeps: {
            provider: unusedChatProvider(),
            pool: new Pool(),
            toolchainSource: "store",
            workspaceFs: makeFakeWorkspaceFs(),
            model: "test/model",
        },
        resolveStepDir: () => refuse("resolveStepDir"),
    };
}

export function constructionExecuteAnalysisDeps(): ReturnType<CoreWorkflowDeps["buildExecuteAnalysis"]> {
    return {
        pool: new Pool(),
        provider: unusedChatProvider(),
        embedding: refuseEmbedding(),
        sandboxStepCallable: () => refuse("sandboxStepCallable"),
        resolveWorkspaceRoot: () => Promise.resolve("/tmp/sessions/analysis-001"),
        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
        synthesisModel: "test/model",
        runCharge: createNoopRunCharge(),
        runAuthorizer: createLocalRunAuthorizer(),
    };
}

export function constructionDataProfileDeps(): CoreWorkflowDeps["dataProfile"] {
    return {
        provider: unusedChatProvider(),
        pool: new Pool(),
        workspaceFs: makeFakeWorkspaceFs(),
        resolveWorkspaceRoot: () => Promise.resolve("/tmp/sessions/analysis-001"),
        model: "test/model",
        runAuthorizer: createLocalRunAuthorizer(),
        embedding: refuseEmbedding(),
    };
}

export function constructionWorkflows(): CoreWorkflowDeps {
    return {
        sandboxStep: constructionSandboxStepDeps(),
        buildExecuteAnalysis: () => constructionExecuteAnalysisDeps(),
        dataProfile: constructionDataProfileDeps(),
    };
}

/** The sandboxes of a construction test: a fake client that no case drives. */
export function constructionSandbox(): CoreSandboxDeps {
    return { client: makeFakeSandboxClient() };
}

/** The conversation deps of the construction tests: one fake workspace, the local authorizer, and the refusals. */
export function conversationDeps(): ConversationAssemblyDeps {
    return {
        provider: unusedChatProvider(),
        observer: { provider: unusedChatProvider(), model: "test/small-model" },
        pool: new Pool(),
        embedding: refuseEmbedding(),
        workspaceFs: makeFakeWorkspaceFs(),
        canMakeRegion: () => okAsync(true),
        model: "test/model",
        resolveWorkspaceRoot: (id: string) => Promise.resolve(join("/sessions", id)),
        runAuthorizer: createLocalRunAuthorizer(),
        runLauncher: refuseRunLauncher(),
    };
}
