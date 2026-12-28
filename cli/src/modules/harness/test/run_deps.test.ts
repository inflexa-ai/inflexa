import { afterEach, describe, expect, test } from "bun:test";
import { okAsync } from "neverthrow";
import { join } from "node:path";
import {
    createConfiguredAiSdkProvider,
    createEmbeddingProvider,
    createNoopLogger,
    createPool,
    createSandboxClient,
    createWorkspaceFilesystem,
    EMPTY_PROJECT_VIEW,
    type ArtifactRegistrationInput,
    type ChatProvider,
    type ExecuteAnalysisDeps,
    type KnowledgeClient,
    type ProjectView,
    type SandboxStepInput,
} from "@inflexa-ai/harness";

import { Bus } from "../../../lib/bus.ts";
import { buildAgentSession, buildRunSession } from "../../../test_support/builders.ts";
import { fakeCollector } from "../../../test_support/fake_collector.ts";
import { refuse, refusingRunAuthorizer, refusingStepFiles } from "../../../test_support/harness_stubs.ts";
import type { StampedEvent } from "../../../types/events.ts";
import { keyedDiskFiles } from "../disk_file_keys.ts";
import { repliesOf } from "../../../test_support/prov_events.ts";
import { createBusArtifactRegistry, createProvenanceSeam, installProvenanceSeam } from "../prov_bridge.ts";
import { buildExecuteAnalysisDeps, buildSandboxStepDeps, type RunEngineComposition } from "../run_deps.ts";
import { present } from "../../../lib/present.ts";
import { testStepSetup } from "@inflexa-ai/harness/catalog/memory.js";

// All factories below construct lazily (pg pools connect on first query; the
// SDK clients open no socket at construction), so the whole module builds
// offline — no Postgres, proxy, embeddings endpoint, or Docker daemon.
//
// `sandbox` overrides the SANDBOX agent's model id (the agent every run-engine builder draws), so a test
// can prove an arbitrary configured provider/model flows into the recorded identity with no id sniffing;
// the conversation agent stays fixed since no run-engine builder reads it.
function testComposition(overrides: { sandbox?: string } = {}): RunEngineComposition {
    const pool = createPool({ host: "localhost", port: "5", database: "d", user: "u", password: "p", sslMode: "disable" });
    // A `<base>/<analysisId>` resolver keeps the byte layout the old fixed base
    // produced, so every expected path below stays literal and readable.
    const resolveWorkspaceRoot = (analysisId: string): Promise<string> => Promise.resolve(join("/tmp/sessions", analysisId));
    const resolveProjectView = (): Promise<ProjectView> => Promise.resolve(EMPTY_PROJECT_VIEW);
    const makeProvider = (model: string): ChatProvider =>
        createConfiguredAiSdkProvider({ config: { kind: "anthropic", baseURL: "http://proxy.test", apiKey: "t", model } });
    const sandboxModel = overrides.sandbox ?? "claude-test";
    return {
        pool,
        logger: createNoopLogger(),
        embedding: createEmbeddingProvider({ baseURL: "http://emb.test/v1", token: "t", model: "text-embedding-3-small" }),
        sandboxClient: createSandboxClient({
            env: { backend: "docker", namespace: "" },
            image: "img",
            farmSource: { kind: "fixed", location: { farmPath: "/tmp/farm" } },
            resourceLimits: { maxCpu: 1, maxMemoryGb: 1, maxGpuCount: 0 },
        }),
        workspaceFs: createWorkspaceFilesystem({ files: keyedDiskFiles({ resolveWorkspaceRoot, resolveProjectView }), resolveProjectView }),
        resolveWorkspaceRoot,
        resolveProjectView,
        conversation: { provider: makeProvider("claude-test"), model: "claude-test" },
        sandbox: { provider: makeProvider(sandboxModel), model: sandboxModel },
        artifactRegistry: { ...refusingStepFiles, ...createBusArtifactRegistry(repliesOf("anthropic")) },
        farmLockFile: (resource) => `/tmp/store/farms/${resource.resourceId}/inflexa.lock`,
        imagePackagesFile: "/tmp/store/image-packages.json",
        extendAnalysisFarm: () => okAsync([]),
    };
}

const runSession = buildRunSession();

/** Registered in place of the child callable: the builder only stores it, so a dispatch fails the test. */
const unusedCallable: ExecuteAnalysisDeps["sandboxStepCallable"] = () => refuse("sandboxStepCallable");

function stepInput(agentId: string): SandboxStepInput {
    return {
        analysisId: "an-1",
        runId: "run-1",
        stepId: "step-1",
        title: "Step 1",
        agentId,
        setup: testStepSetup({ identity: { ...testStepSetup().identity, id: agentId } }),
        level: 0,
        prompt: "test prompt",
        runSession: { ...buildRunSession(), runFrame: { runId: "run-1", stepId: "step-1" } },
    };
}

// The composed deps carry the bus-adapter registry + the run-lifecycle emitter (not the old no-op
// stub), so registering/observing through them lands `prov.*` events on the bus. The adapter's own
// per-entry behavior is covered in prov_bridge.test.ts; here we assert only the WIRING.
describe("run-engine provenance wiring", () => {
    let captured: StampedEvent[] = [];
    function spy(event: StampedEvent): void {
        captured.push(event);
    }
    afterEach(() => {
        Bus.off("inflexa", spy);
        installProvenanceSeam(null);
    });

    // The bus adapter reads `getRecords()` + `getTrackedInputs()` off the collector and never touches
    // the session; both return empty here so only the file event fires.
    const emptyCollector = fakeCollector();
    const noSession = buildAgentSession();

    test("buildSandboxStepDeps wires the bus-adapter registry — registering emits provenance events", async () => {
        const deps = buildSandboxStepDeps(testComposition());
        captured = [];
        Bus.on("inflexa", spy);

        const input: ArtifactRegistrationInput = {
            resourceId: "an-1",
            runId: "run-1",
            stepId: "step-1",
            artifacts: [{ stepId: "step-1", runId: "run-1", path: "output/r.csv", size: 7, type: "output", hash: "sha256:deadbeef" }],
            collector: emptyCollector,
        };
        const result = (await deps.artifactRegistry.register(input, noSession))._unsafeUnwrap();

        // No step event from the registry — the scheduler settlement owns step lifecycle now.
        expect(captured.map((e) => e.type)).toEqual(["prov.file_written"]);
        expect(result.registered).toHaveLength(1);
        expect(present(result.registered[0]).path).toBe("runs/run-1/step-1/output/r.csv");
    });

    test("buildExecuteAnalysisDeps carries the provenance seam, whose run emit lands run events on the bus", () => {
        // `sandboxStepCallable` + `runAuthorizer` are stored, never invoked by the builder.
        installProvenanceSeam(createProvenanceSeam(repliesOf("anthropic")));
        const deps = buildExecuteAnalysisDeps(testComposition(), unusedCallable, refusingRunAuthorizer);

        expect(present(deps.provenance).emitRunEvent).toBeInstanceOf(Function);

        captured = [];
        Bus.on("inflexa", spy);
        present(present(deps.provenance).emitRunEvent)(
            { type: "run_started", analysisId: "an-1", runId: "run-1", planSummary: "plan", stepCount: 1, atMs: 1_700_000_000_000 },
            runSession,
        );

        expect(captured).toHaveLength(1);
        expect(present(captured[0]).type).toBe("prov.run_started");
    });
});

describe("per-agent composition — run-engine bundles draw the sandbox agent", () => {
    test("distinct agent models: the step + execute-analysis bundles carry the SANDBOX provider + model, never the conversation agent's", () => {
        const comp = testComposition({ sandbox: "sandbox-model" });
        // The two agents are genuinely distinct here — different resolved model, different provider instance.
        expect(comp.conversation.model).not.toBe(comp.sandbox.model);
        expect(comp.conversation.provider).not.toBe(comp.sandbox.provider);

        // Every run-engine builder wires the sandbox agent's provider INSTANCE (reference equality) and model.
        const stepDeps = buildSandboxStepDeps(comp);
        expect(stepDeps.provider).toBe(comp.sandbox.provider);
        expect(stepDeps.provider).not.toBe(comp.conversation.provider);
        expect(stepDeps.model).toBe("sandbox-model");

        const execDeps = buildExecuteAnalysisDeps(comp, unusedCallable, refusingRunAuthorizer);
        expect(execDeps.provider).toBe(comp.sandbox.provider);
        expect(execDeps.synthesisModel).toBe("sandbox-model");
    });
});

describe("buildSandboxStepDeps", () => {
    test("resolveStepDir is the absolute runs/{runId}/{stepId} path under the analysis's workspace root", async () => {
        const deps = buildSandboxStepDeps(testComposition());
        const stepDir = await deps.resolveStepDir(stepInput("analyst"));

        expect(stepDir).toBe("/tmp/sessions/an-1/runs/run-1/step-1");
    });

    test("agentDeps carries the sandbox provider, the model, and the store paths of the composition", () => {
        const comp = testComposition({ sandbox: "sandbox-model" });
        const deps = buildSandboxStepDeps(comp);

        expect(deps.agentDeps.provider).toBe(comp.sandbox.provider);
        expect(deps.agentDeps.model).toBe("sandbox-model");
        expect(deps.agentDeps.imagePackagesFile).toBe("/tmp/store/image-packages.json");
    });
});

// The parent bundle carries the knowledge client of the composition as the template source, so the seed
// composition can read a template contract at dispatch. Absent from the composition, the field is absent
// from the bundle, and a template step ends blocked.
describe("run-engine knowledge wiring", () => {
    const unavailable = { match: "unavailable" as const, reason: "test double" };
    const knowledge: KnowledgeClient = {
        recommend: () => Promise.resolve(unavailable),
        check: () => Promise.resolve(unavailable),
        render: () => Promise.resolve(unavailable),
        contract: () => Promise.resolve(unavailable),
    };

    test("buildExecuteAnalysisDeps passes the knowledge client as the template source when the composition holds one", () => {
        const deps = buildExecuteAnalysisDeps({ ...testComposition(), knowledge }, unusedCallable, refusingRunAuthorizer);
        expect(deps.templateSource).toBe(knowledge);
    });

    test("buildExecuteAnalysisDeps carries no template source when the composition holds no knowledge client", () => {
        const deps = buildExecuteAnalysisDeps(testComposition(), unusedCallable, refusingRunAuthorizer);
        expect("templateSource" in deps).toBe(false);
    });
});
