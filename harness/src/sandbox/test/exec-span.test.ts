/**
 * The span of a sandbox exec that ends with a synthetic failure. The exec of the client is a DBOS step, thus the test
 * launches DBOS. Outside a workflow the step body runs under the span of the caller, which stands in for the step span.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { context, propagation, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import {
    ATTR_ERROR_TYPE,
    ATTR_INFLEXA_EXEC_ID,
    ATTR_INFLEXA_SANDBOX_ID,
    createHarnessSampler,
    DbosSpanProcessor,
    HarnessTracerProvider,
} from "../../lib/otel-spans.js";
import { createSandboxClient } from "../create-sandbox.js";

let rig: DbosTestRig;
let exporter: InMemorySpanExporter;
let provider: HarnessTracerProvider;

// The first database test of a run starts the Postgres container, which can take longer than the default hook limit.
beforeAll(async () => {
    rig = await setupDbosForTests("sandbox_exec_span");
    if (!DBOS.isInitialized()) await DBOS.launch();
}, 120_000);

afterAll(async () => {
    await rig.drop();
});

beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new HarnessTracerProvider({ sampler: createHarnessSampler(), spanProcessors: [new DbosSpanProcessor(new SimpleSpanProcessor(exporter))] });
    provider.register();
});

afterEach(async () => {
    await provider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
});

/** A machine that refuses the submit, and whose backend says that it is dead. */
const deadMachineClient = createSandboxClient({
    env: { backend: "docker", namespace: "" },
    image: "sandbox-base:latest",
    resourceLimits: { maxCpu: 8, maxMemoryGb: 32, maxGpuCount: 0 },
    resolveWorkspaceRoot: (id: string) => Promise.resolve(join("/sessions", id)),
    farmSource: { kind: "fixed", location: { farmPath: "/store/farms/catalog" } },
    execDeps: {
        fetch: Object.assign(() => Promise.reject(new Error("connection refused")), { preconnect: fetch.preconnect }),
        isAlive: () => Promise.resolve({ alive: false, oomKilled: false }),
    },
});

describe("the span of a sandbox exec", () => {
    it("records the synthetic failure and the machine of a dead sandbox", async () => {
        const step = provider.getTracer("exec-span-test").startSpan("sandbox.exec");
        const ref = { sandboxId: "sb-dead", host: "127.0.0.1", port: 8765, backend: "docker" as const, execToken: "token" };

        const result = await context.with(trace.setSpan(context.active(), step), () =>
            deadMachineClient.exec(ref, { command: ["ls"] }, () => Promise.resolve(), Date.now() + 60_000, "wf-1:7"),
        );
        step.end();

        expect(result.syntheticFailure?.reason).toBe("sandbox-dead");
        const [exported] = exporter.getFinishedSpans();
        expect(exported?.attributes).toMatchObject({
            [ATTR_INFLEXA_EXEC_ID]: "wf-1:7",
            [ATTR_ERROR_TYPE]: "sandbox-dead",
            [ATTR_INFLEXA_SANDBOX_ID]: "sb-dead",
        });
        expect(exported?.events.map((event) => event.name)).toEqual(["failure"]);
    });
});
