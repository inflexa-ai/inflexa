import { expect, test } from "bun:test";
import { Pool } from "pg";

import { catalogOf, requiredRoleSetup, resolveOwned } from "../../catalog/equip.js";
import { testCatalogServices, testCatalogSession } from "../../catalog/memory.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { unlistedToolsOf } from "../../tools/__fixtures__/reads.js";
import { EMPTY_TOOL_OUTPUT_STORE } from "../../tools/__fixtures__/tool-outputs.js";
import { UNUSED_INSTANCES } from "../__fixtures__/instances.js";
import { runAgentOf } from "../run-agent.js";
import { makeFakeWorkspaceFs } from "../sandbox/__fixtures__/deps.js";

test("the run agent has no tool that nobody listed as one that gives the content of a file or none", async () => {
    const pool = new Pool();
    const services = testCatalogServices();
    const owned = catalogOf(services, { kind: "analysis", analysisId: "analysis-1" }, testCatalogSession());
    const agent = runAgentOf(
        {
            model: "test-model",
            setup: await requiredRoleSetup(services, owned, await resolveOwned(owned), "run"),
            workspace: { workspaceFs: makeFakeWorkspaceFs(), pool },
            toolOutputStore: EMPTY_TOOL_OUTPUT_STORE,
        },
        {
            deps: {
                pool,
                kinds: defaultKindRegistry(),
                watches: { watch: () => Promise.reject(new Error("the test waits for no thread")) },
                instances: UNUSED_INSTANCES,
                wake: () => Promise.reject(new Error("the test wakes no thread")),
            },
            turn: {
                instance: {
                    threadId: "run-thread",
                    parentThreadId: null,
                    analysisId: "analysis-1",
                    kind: "run",
                    key: "run",
                    handle: "run-00000000",
                    generation: 0,
                    lastActiveAt: "2026-12-31T00:00:00.000Z",
                    state: "working",
                },
                run: {
                    runId: "run-1",
                    analysisId: "analysis-1",
                    handle: "run-00000000",
                    brief: { goal: "a goal", matters: [], limits: [], latitude: "fixed" },
                    synthesisEnabled: true,
                    steps: [],
                    planSummary: "a plan",
                    reusedStepRunById: {},
                },
                turnId: "turn-1",
            },
            inputs: () => Promise.reject(new Error("the test submits nothing")),
        },
    );

    expect(agent.tools.map(({ id }) => id)).toContain("read_file");
    expect(unlistedToolsOf(agent)).toEqual([]);
});
