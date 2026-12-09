/**
 * The cause of a pause, and the pause outside a workflow (work-pause spec). The wait itself runs in a workflow body,
 * and `src/workflows/__tests__/dbos/test/pause.test.ts` covers it.
 */

import { afterEach, describe, expect, it, mock } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";

import { CredentialRefused, CredentialSignInNeeded } from "../../catalog/sign-in.js";

import { ResultError } from "../../lib/result.js";
import { runLoop } from "../../loop/run-loop.js";
import { TurnCredentialMissingError } from "../../loop/turn-credentials.js";
import { toProviderError } from "../../providers/errors.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import type { Querier } from "../../state/db.js";
import { reply, scriptedModel, text } from "../../testing.js";
import { buildPausing, pauseCauseOf, pauseTopic, workPause } from "../pause.js";

/** A model call that failed after its retries, as the retry envelope throws it. */
function failedCall(statusCode: number, message = `HTTP ${statusCode}`): ResultError {
    return new ResultError(toProviderError(Object.assign(new Error(message), { statusCode }), "a test call"));
}

/** A pool that fails each query, because no test here reaches a write. */
const unusedPool: Querier = { query: () => Promise.reject(new Error("the pause wrote a row outside a workflow")) };

describe("the cause of a pause", () => {
    it("names the cause of each failure that a person or time can repair", () => {
        expect(pauseCauseOf(failedCall(402))).toEqual({ kind: "host", reason: "payment_required" });
        expect(pauseCauseOf(failedCall(401))).toEqual({ kind: "credential" });
        expect(pauseCauseOf(failedCall(503))).toEqual({ kind: "outage" });
        expect(pauseCauseOf(new TurnCredentialMissingError())).toEqual({ kind: "credential" });
        expect(pauseCauseOf(new Error("wrapped", { cause: new TurnCredentialMissingError() }))).toEqual({ kind: "credential" });
        expect(pauseCauseOf(new CredentialRefused())).toEqual({ kind: "credential" });
        expect(pauseCauseOf(new CredentialSignInNeeded({ kind: "mcp", url: "https://lims.example/mcp" }, "project"))).toEqual({
            kind: "credential",
            target: { kind: "mcp", url: "https://lims.example/mcp" },
            owner: "project",
        });
    });

    it("gives no cause for a refused request, and none from the text of a message", () => {
        expect(pauseCauseOf(failedCall(400, "budget exceeded"))).toBeUndefined();
        expect(pauseCauseOf(new Error("budget_exceeded: payment required"))).toBeUndefined();
    });

    it("gives each pause its own topic", () => {
        expect(pauseTopic("p-1")).not.toBe(pauseTopic("p-2"));
    });
});

describe("the pause outside a workflow", () => {
    it("does not wait, thus the loop throws the failure", async () => {
        const pause = workPause({
            pool: unusedPool,
            workId: "w-1",
            workKind: "run",
            waiter: { kind: "run" },
            analysisId: "a-1",
            userId: null,
            emit: () => Promise.resolve(),
        });
        expect(await pause.forCause({ kind: "host", reason: "payment_required" }, 0)).toBeUndefined();

        const model = scriptedModel([{ fail: Object.assign(new Error("HTTP 402"), { statusCode: 402 }) }, reply([text("unused")])]);
        const run = runLoop(
            { id: "outside", systemPrompt: "Test.", model: "scripted-model", tools: [], maxIterations: 2 },
            [{ role: "user", content: "go" }],
            makeSession({ agentId: "outside", callPath: ["outside"] }),
            { provider: model.provider, emit: () => undefined, signal: new AbortController().signal, pause: pause.afterFailure },
        );
        await expect(run).rejects.toMatchObject({ value: { type: "suspend", reason: "payment_required" } });
        expect(model.calls).toHaveLength(1);
    });
});

describe("the build of an agent in a workflow body", () => {
    const original = {
        isInWorkflow: DBOS.isInWorkflow.bind(DBOS),
        isInStep: DBOS.isInStep.bind(DBOS),
        patch: DBOS.patch.bind(DBOS),
        runStep: DBOS.runStep.bind(DBOS),
    };
    afterEach(() => {
        for (const [name, fn] of Object.entries(original)) Reflect.set(DBOS, name, fn);
    });

    /** A body after the patch: each step runs inline, and the record keeps its name and its value. */
    function inBody(): Array<{ readonly name: string | undefined; readonly value: unknown }> {
        const recorded: Array<{ readonly name: string | undefined; readonly value: unknown }> = [];
        Reflect.set(
            DBOS,
            "isInWorkflow",
            mock(() => true),
        );
        Reflect.set(
            DBOS,
            "isInStep",
            mock(() => false),
        );
        Reflect.set(
            DBOS,
            "patch",
            mock(() => Promise.resolve(true)),
        );
        Reflect.set(
            DBOS,
            "runStep",
            mock(async (fn: () => Promise<unknown>, config?: { name?: string }) => {
                const value = await fn();
                recorded.push({ name: config?.name, value });
                return value;
            }),
        );
        return recorded;
    }

    it("pauses an agent with no person for a sign-in, and builds again after the resume", async () => {
        const recorded = inBody();
        const causes: unknown[] = [];
        let builds = 0;
        const agent = await buildPausing({
            pause: (failure) => {
                causes.push(pauseCauseOf(failure));
                return Promise.resolve("resume");
            },
            owner: "project",
            pauseOnSignIn: true,
            build: () => {
                builds += 1;
                return Promise.resolve({
                    agent: `agent-${builds}`,
                    signInNeeded: builds === 1 ? [{ target: { kind: "mcp" as const, url: "https://lims.example/mcp" } }] : [],
                });
            },
        });

        expect(agent).toBe("agent-2");
        expect(causes).toEqual([{ kind: "credential", target: { kind: "mcp", url: "https://lims.example/mcp" }, owner: "project" }]);
        expect(recorded.map((step) => step.name)).toEqual(["agent.credential", "agent.credential"]);
    });

    it("keeps the owner that the host named for the sign-in", async () => {
        inBody();
        const causes: unknown[] = [];
        let builds = 0;
        await buildPausing({
            pause: (failure) => {
                causes.push(pauseCauseOf(failure));
                return Promise.resolve("resume");
            },
            owner: "project",
            pauseOnSignIn: true,
            build: () => {
                builds += 1;
                return Promise.resolve({
                    agent: "agent",
                    signInNeeded: builds === 1 ? [{ target: { kind: "mcp" as const, url: "https://lims.example/mcp" }, owner: "user" as const }] : [],
                });
            },
        });
        expect(causes).toEqual([{ kind: "credential", target: { kind: "mcp", url: "https://lims.example/mcp" }, owner: "user" }]);
    });

    it("builds an agent that a person answers with its sign-in gaps, and pauses only for a refused host credential", async () => {
        inBody();
        const causes: unknown[] = [];
        let builds = 0;
        const agent = await buildPausing({
            pause: (failure) => {
                causes.push(pauseCauseOf(failure));
                return Promise.resolve("resume");
            },
            owner: "user",
            pauseOnSignIn: false,
            build: () => {
                builds += 1;
                if (builds === 1) return Promise.reject(new CredentialRefused());
                return Promise.resolve({ agent: "chat", signInNeeded: [{ target: { kind: "mcp" as const, url: "https://lims.example/mcp" } }] });
            },
        });
        expect(agent).toBe("chat");
        expect(causes).toEqual([{ kind: "credential" }]);
    });

    it("builds once with no check outside a workflow", async () => {
        let builds = 0;
        const agent = await buildPausing({
            pause: () => Promise.reject(new Error("no pause outside a workflow")),
            owner: "project",
            pauseOnSignIn: true,
            build: () => {
                builds += 1;
                return Promise.resolve({ agent: "step", signInNeeded: [{ target: { kind: "mcp" as const, url: "https://lims.example/mcp" } }] });
            },
        });
        expect([agent, builds]).toEqual(["step", 1]);
    });
});
