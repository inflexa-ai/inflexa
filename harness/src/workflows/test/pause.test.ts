/**
 * The cause of a pause, and the pause outside a workflow (work-pause spec). The wait itself runs in a workflow body,
 * and `src/workflows/__tests__/dbos/test/pause.test.ts` covers it.
 */

import { afterEach, describe, expect, it, mock } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync, type ResultAsync } from "neverthrow";

import { CredentialRefused, CredentialSignInNeeded } from "../../catalog/sign-in.js";

import { ResultError } from "../../lib/result.js";
import { runLoop } from "../../loop/run-loop.js";
import { TurnCredentialMissingError } from "../../loop/turn-credentials.js";
import { toProviderError } from "../../providers/errors.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import type { Querier } from "../../state/db.js";
import { reply, scriptedModel, text } from "../../testing.js";
import { EMPTY_PROJECT_VIEW, type ProjectView, type ProjectViewFailure } from "../../workspace/project-view.js";
import { buildPausing, pauseCauseOf, pauseTopic, viewThroughSuspension, workPause } from "../pause.js";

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
        expect(pauseCauseOf(new CredentialSignInNeeded({ target: { kind: "mcp", url: "https://lims.example/mcp" }, owner: "analysis" }))).toEqual({
            kind: "sign-in",
            target: { kind: "mcp", url: "https://lims.example/mcp" },
            owner: "analysis",
        });
        expect(pauseCauseOf(new CredentialSignInNeeded({ target: { kind: "mcp", url: "https://lims.example/mcp" }, owner: "org" }))).toMatchObject({
            kind: "sign-in",
            owner: "org",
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

describe("the first read of the project view of work that starts", () => {
    const refused = (): ResultAsync<ProjectView, ProjectViewFailure> => errAsync({ kind: "port_failed", cause: new CredentialRefused() });

    it("reads again after the renewal", async () => {
        let renewed = false;
        const view = await viewThroughSuspension(
            () => {
                renewed = true;
                return Promise.resolve(true);
            },
            () => (renewed ? okAsync(EMPTY_PROJECT_VIEW) : refused()),
        );
        expect(view).toEqual(EMPTY_PROJECT_VIEW);
    });

    it("fails with the refusal when no pause holds the credential suspended", async () => {
        await expect(viewThroughSuspension(() => Promise.resolve(false), refused)).rejects.toBeInstanceOf(CredentialRefused);
    });

    it("does not wait for a failure that is no refused credential", async () => {
        const noWait = (): Promise<never> => Promise.reject(new Error("the read waited"));
        await expect(viewThroughSuspension(noWait, () => errAsync({ kind: "port_failed", cause: new Error("HTTP 500") }))).rejects.toMatchObject({
            value: { kind: "port_failed", cause: { message: "HTTP 500" } },
        });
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

    const LIMS = { target: { kind: "mcp" as const, url: "https://lims.example/mcp" }, owner: "analysis" as const };
    const signal = new AbortController().signal;

    it("pauses on the need of a build, and builds again after the resume", async () => {
        const recorded = inBody();
        const causes: unknown[] = [];
        let builds = 0;
        const agent = await buildPausing({
            pause: (failure) => {
                causes.push(pauseCauseOf(failure));
                return Promise.resolve("resume");
            },
            signal,
            build: () => {
                builds += 1;
                return Promise.resolve(builds === 1 ? { need: LIMS } : { agent: `agent-${builds}` });
            },
        });

        expect(agent).toBe("agent-2");
        expect(causes).toEqual([{ kind: "sign-in", ...LIMS }]);
        expect(recorded.map((step) => step.name)).toEqual(["agent.credential", "agent.credential"]);
    });

    it("pauses on a refused host credential with the cause credential", async () => {
        inBody();
        const causes: unknown[] = [];
        let builds = 0;
        const agent = await buildPausing({
            pause: (failure) => {
                causes.push(pauseCauseOf(failure));
                return Promise.resolve("resume");
            },
            signal,
            build: () => {
                builds += 1;
                if (builds === 1) return Promise.reject(new CredentialRefused());
                return Promise.resolve({ agent: "chat" });
            },
        });
        expect(agent).toBe("chat");
        expect(causes).toEqual([{ kind: "credential" }]);
    });

    /** A replay whose recorded check says that the build passed. */
    function inReplayOfAPass(): void {
        inBody();
        Reflect.set(
            DBOS,
            "runStep",
            mock(() => Promise.resolve(null)),
        );
    }
    const noPause = (): Promise<never> => Promise.reject(new Error("a recorded pass never pauses"));

    it("fails a replay whose build the host refuses, when no pause suspended the credential", async () => {
        inReplayOfAPass();
        const refusal = new CredentialRefused("the mandate is revoked");
        let builds = 0;
        const build = (): Promise<never> => {
            builds += 1;
            return Promise.reject(refusal);
        };
        await expect(buildPausing({ pause: noPause, untilRenewed: () => Promise.resolve(false), signal, build })).rejects.toBe(refusal);

        builds = 0;
        await expect(buildPausing({ pause: noPause, signal, build })).rejects.toBe(refusal);
        expect(builds).toBe(1);
    });

    it("waits again in a replay when the next pause suspended the credential before the build", async () => {
        inReplayOfAPass();
        let renewals = 0;
        const agent = await buildPausing({
            pause: noPause,
            untilRenewed: () => {
                renewals += 1;
                return Promise.resolve(true);
            },
            signal,
            build: () => (renewals < 2 ? Promise.reject(new CredentialRefused()) : Promise.resolve({ agent: "step" })),
        });
        expect(agent).toBe("step");
    });

    it("waits for a pause that starts between the read of the pauses and the next build", async () => {
        inReplayOfAPass();
        const waits = [false, true];
        const agent = await buildPausing({
            pause: noPause,
            untilRenewed: () => Promise.resolve(waits.shift() ?? false),
            signal,
            build: () => (waits.length > 0 ? Promise.reject(new CredentialRefused()) : Promise.resolve({ agent: "step" })),
        });
        expect(agent).toBe("step");
    });

    it("takes a resume that comes between the refusal and the read of the pause", async () => {
        inReplayOfAPass();
        let resumed = false;
        const agent = await buildPausing({
            pause: noPause,
            untilRenewed: () => {
                resumed = true;
                return Promise.resolve(false);
            },
            signal,
            build: () => (resumed ? Promise.resolve({ agent: "step" }) : Promise.reject(new CredentialRefused())),
        });
        expect(agent).toBe("step");
    });

    it("fails a build with a need outside a workflow, because nothing can pause there", async () => {
        const built = buildPausing({
            pause: () => Promise.reject(new Error("no pause outside a workflow")),
            signal,
            build: () => Promise.resolve({ need: LIMS }),
        });
        await expect(built).rejects.toBeInstanceOf(CredentialSignInNeeded);
    });
});
