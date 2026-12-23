/**
 * A cancel of the workflow while a model request is open. The customer pays for each token of the request, thus the
 * request must end soon after the cancel, also when another process sends the cancel. The loop here gets a signal that
 * nothing aborts, as the loop of a step does: only the cancel signal of the engine can end the request. The tests of the
 * run canceler prove that a stop of a run cancels each workflow of the run.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { createNoopLogger } from "../../../../lib/console-logger.js";
import { runLoop } from "../../../../loop/run-loop.js";
import { makeSession } from "../../../../providers/__fixtures__/session.js";
import { createConfiguredAiSdkProvider } from "../../../../providers/ai-sdk.js";
import type { ChatProvider } from "../../../../providers/types.js";
import { dbosClientFor } from "../../../../execution/dbos-workflow-purger.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

type Case = { readonly provider: ChatProvider; readonly left: () => void };
const cases = new Map<string, Case>();

const loopWorkflow = DBOS.registerWorkflow(
    async (id: string): Promise<void> => {
        const current = cases.get(id);
        if (current === undefined) throw new Error(`no case for ${id}`);
        try {
            await runLoop(
                { id: "loop-abort", systemPrompt: "Do the task.", model: "endless", tools: [], maxIterations: 4 },
                [{ role: "user", content: "go" }],
                makeSession(),
                { provider: current.provider, signal: new AbortController().signal, emit: async () => {}, invocationId: id },
            );
        } finally {
            current.left();
        }
    },
    { name: "loop-abort-test" },
);

/** An endpoint whose reply never ends. It counts its requests, and tells when a reply has started and when its client left. */
function endlessEndpoint() {
    const started = Promise.withResolvers<null>();
    const closed = Promise.withResolvers<"closed">();
    let requests = 0;
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        fetch: () => {
            requests += 1;
            const chunk = { id: "r1", object: "chat.completion.chunk", created: 0, model: "endless", choices: [{ index: 0, delta: { content: "more " } }] };
            const body = new ReadableStream<string>({
                async pull(controller) {
                    await Bun.sleep(20);
                    controller.enqueue(`data: ${JSON.stringify(chunk)}\n\n`);
                    started.resolve(null);
                },
                cancel() {
                    closed.resolve("closed");
                },
            });
            return new Response(body, { headers: { "content-type": "text/event-stream" } });
        },
    });
    const provider = createConfiguredAiSdkProvider({
        config: { kind: "openai-compatible", name: "endless", baseURL: `http://127.0.0.1:${String(server.port)}/v1`, model: "endless" },
    });
    return { provider, started: started.promise, closed: closed.promise, requests: () => requests, stop: () => server.stop(true) };
}

let rig: DbosTestRig;

beforeAll(async () => {
    rig = await setupDbosForTests("loop_abort");
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await rig.drop();
});

describe("a cancel of the workflow while a model request is open", () => {
    it("closes the connection to the provider in the middle of its reply, and the loop sends no other request", async () => {
        const id = rig.nextWorkflowId("loop-abort-");
        const endpoint = endlessEndpoint();
        const left = Promise.withResolvers<null>();
        cases.set(id, { provider: endpoint.provider, left: () => left.resolve(null) });
        try {
            await DBOS.startWorkflow(loopWorkflow, { workflowID: id })(id);
            await endpoint.started;
            expect(await Promise.race([endpoint.closed, Bun.sleep(1_500).then(() => "open" as const)])).toBe("open");
            // The client reaches the engine only through the database, as a stop in another process does.
            await (await dbosClientFor(rig.pool, createNoopLogger())).cancelWorkflow(id);

            expect(await Promise.race([endpoint.closed, Bun.sleep(10_000).then(() => "open" as const)])).toBe("closed");
            await left.promise;
            expect(endpoint.requests()).toBe(1);
            expect((await DBOS.getWorkflowStatus(id))?.status).toBe("CANCELLED");
        } finally {
            await endpoint.stop();
        }
    }, 30_000);
});
