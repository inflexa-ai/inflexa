/**
 * The cause of a pause, and the pause outside a workflow (work-pause spec). The wait itself runs in a workflow body,
 * and `src/workflows/__tests__/dbos/test/pause.test.ts` covers it.
 */

import { afterEach, describe, expect, it, mock } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync, type ResultAsync } from "neverthrow";

import { CredentialRefused, CredentialSignInNeeded, HostOutage } from "../../catalog/sign-in.js";

import { ResultError } from "../../lib/result.js";
import { runLoop } from "../../loop/run-loop.js";
import { TurnCredentialMissingError } from "../../loop/turn-credentials.js";
import { toProviderError } from "../../providers/errors.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import type { Connectable } from "../../lib/db-result.js";
import type { Querier } from "../../state/db.js";
import { reply, scriptedModel, text } from "../../testing.js";
import { EMPTY_PROJECT_VIEW, type ProjectView, type ProjectViewFailure } from "../../workspace/project-view.js";
import { buildPausing, pauseReasonOf, pauseTopic, readAfterOutage, readWhenHostAnswers, viewWhenHostAnswers, workPause, type BuildPause } from "../pause.js";
import { DEFAULT_WAIT_TIMES, outageDelayMs } from "../wait-in-place.js";

/** A pause whose reads of the host run with no row. */
const inPlace = <T>(reads: () => Promise<T>): Promise<T> => reads();

/** A model call that failed after its retries, as the retry envelope throws it. */
function failedCall(statusCode: number, message = `HTTP ${statusCode}`): ResultError {
    return new ResultError(toProviderError(Object.assign(new Error(message), { statusCode }), "a test call"));
}

/** A pool that fails each query, because no test here reaches a write. */
const unusedPool: Querier & Connectable = {
    query: () => Promise.reject(new Error("the pause wrote a row outside a workflow")),
    connect: () => Promise.reject(new Error("the pause wrote a row outside a workflow")),
};

describe("the cause of a pause", () => {
    it("names the cause of each failure that a person or time can repair", () => {
        expect(pauseReasonOf(failedCall(402))?.cause).toEqual({ kind: "host", reason: "payment_required" });
        expect(pauseReasonOf(failedCall(401))?.cause).toEqual({ kind: "credential" });
        expect(pauseReasonOf(failedCall(503))?.cause).toEqual({ kind: "outage" });
        expect(pauseReasonOf(new TurnCredentialMissingError())?.cause).toEqual({ kind: "credential" });
        expect(pauseReasonOf(new Error("wrapped", { cause: new TurnCredentialMissingError() }))?.cause).toEqual({ kind: "credential" });
        expect(pauseReasonOf(new CredentialRefused())?.cause).toEqual({ kind: "credential" });
        expect(pauseReasonOf(new HostOutage())).toEqual({ cause: { kind: "host", reason: "service_unavailable" }, timeRepairs: true });
        expect(pauseReasonOf(Object.assign(new Error("x"), { name: "HostOutage", code: "storage_unavailable" }))?.cause).toEqual({
            kind: "host",
            reason: "storage_unavailable",
        });
        expect(pauseReasonOf(new CredentialSignInNeeded({ target: { kind: "mcp", url: "https://lims.example/mcp" }, owner: "analysis" }))?.cause).toEqual({
            kind: "sign-in",
            target: { kind: "mcp", url: "https://lims.example/mcp" },
            owner: "analysis",
        });
        expect(pauseReasonOf(new CredentialSignInNeeded({ target: { kind: "mcp", url: "https://lims.example/mcp" }, owner: "org" }))?.cause).toMatchObject({
            kind: "sign-in",
            owner: "org",
        });
    });

    it("gives no cause for a refused request, and none from the text of a message", () => {
        expect(pauseReasonOf(failedCall(400, "budget exceeded"))?.cause).toBeUndefined();
        expect(pauseReasonOf(new Error("budget_exceeded: payment required"))?.cause).toBeUndefined();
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

describe("the delays of a wait that records no pause", () => {
    it("tries each 5 s in the first minute, and then waits longer, to at most 1 minute", () => {
        const longest = (attempt: number): number => outageDelayMs(attempt, () => 1);
        const firstMinute = Array.from({ length: 12 }, (_, attempt) => longest(attempt));
        expect(firstMinute.every((delay) => delay === 5_000)).toBe(true);
        expect([12, 13, 14, 15, 16, 2_000].map(longest)).toEqual([10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
    });

    it("uses these delays, reads its row each 2 s, and reads a cancel each 10 s when no one gives other times", () => {
        expect(Array.from({ length: 12 }, (_, attempt) => DEFAULT_WAIT_TIMES.outageDelayMs(attempt)).every((delay) => delay === 5_000)).toBe(true);
        expect(DEFAULT_WAIT_TIMES).toMatchObject({ inPlacePollMs: 2_000, mailboxSliceMs: 10_000, mailboxPollMs: 200, grantPollMs: 1_000 });
    });

    it("gives two workflows different delays after the first minute", () => {
        expect(outageDelayMs(15, () => 0)).toBe(30_000);
        expect(outageDelayMs(15, () => 0.5)).toBe(45_000);
    });

    it("counts the outages in a row", async () => {
        const failures = [new HostOutage(), new HostOutage(), new CredentialRefused(), new HostOutage()];
        const attempts: number[] = [];
        const read = readWhenHostAnswers(
            {
                inPlace,
                waitOut: (failure, attempt) => {
                    if (failure instanceof HostOutage) attempts.push(attempt);
                    return Promise.resolve(true);
                },
            },
            () => {
                const failure = failures.shift();
                return failure === undefined ? Promise.resolve("read") : Promise.reject(failure);
            },
        );
        expect(await read).toBe("read");
        expect(attempts).toEqual([0, 1, 0]);
    });

    it("counts on after a refusal that no pause explains, thus the delay of a long outage does not start again", async () => {
        const failures = [new HostOutage(), new CredentialRefused(), new HostOutage()];
        const attempts: number[] = [];
        const read = readWhenHostAnswers(
            {
                inPlace,
                waitOut: (failure, attempt) => {
                    if (failure instanceof HostOutage) attempts.push(attempt);
                    return Promise.resolve(failure instanceof HostOutage);
                },
            },
            () => {
                const failure = failures.shift();
                return failure === undefined ? Promise.resolve("read") : Promise.reject(failure);
            },
        );
        expect(await read).toBe("read");
        expect(attempts).toEqual([0, 1]);
    });
});

describe("a read of the body that no step records", () => {
    const readOf = (failures: Error[]) => (): Promise<string> => {
        const failure = failures.shift();
        return failure === undefined ? Promise.resolve("read") : Promise.reject(failure);
    };

    it("waits out each outage, and counts the outages in a row", async () => {
        const attempts: number[] = [];
        const waitOut = (_failure: unknown, attempt: number): Promise<boolean> => {
            attempts.push(attempt);
            return Promise.resolve(true);
        };
        expect(await readAfterOutage({ inPlace, waitOut }, readOf([new HostOutage(), new HostOutage()]))).toBe("read");
        expect(attempts).toEqual([0, 1]);
    });

    it("fails at once on a refused credential, and does not read again", async () => {
        const failures: Error[] = [new CredentialRefused(), new CredentialRefused()];
        const waitOut = (): Promise<boolean> => Promise.reject(new Error("the read waited"));
        await expect(readAfterOutage({ inPlace, waitOut }, readOf(failures))).rejects.toBeInstanceOf(CredentialRefused);
        expect(failures).toHaveLength(1);
    });

    it("ends with the reason of the signal when a stop ends the wait", async () => {
        const controller = new AbortController();
        const stop = new Error("the person stopped the work");
        const waitOut = (): Promise<boolean> => {
            controller.abort(stop);
            return Promise.resolve(true);
        };
        await expect(readAfterOutage({ inPlace, waitOut }, readOf([new HostOutage()]), controller.signal)).rejects.toBe(stop);
    });

    it("ends with the reason of the signal when the stop comes during the read after an outage", async () => {
        const controller = new AbortController();
        const stop = new Error("the person stopped the work");
        let reads = 0;
        const read = (): Promise<string> => {
            reads += 1;
            if (reads === 1) return Promise.reject(new HostOutage());
            controller.abort(stop);
            return Promise.resolve("read");
        };
        await expect(readAfterOutage({ inPlace, waitOut: () => Promise.resolve(true) }, read, controller.signal)).rejects.toBe(stop);
    });

    for (const failure of [new CredentialRefused(), new HostOutage()]) {
        it(`ends with the reason of the signal when the stop comes during a read that ends with ${failure.name}`, async () => {
            const controller = new AbortController();
            const stop = new Error("the person stopped the work");
            let waits = 0;
            const waitOut = (): Promise<boolean> => {
                waits += 1;
                return Promise.resolve(true);
            };
            const read = (): Promise<string> => {
                if (waits === 1) controller.abort(stop);
                return Promise.reject(waits === 0 ? new HostOutage() : failure);
            };
            await expect(readAfterOutage({ inPlace, waitOut }, read, controller.signal)).rejects.toBe(stop);
            expect(waits).toBe(1);
        });
    }

    it("fails on an outage when the work has no pause", async () => {
        await expect(readAfterOutage(undefined, readOf([new HostOutage()]))).rejects.toBeInstanceOf(HostOutage);
    });
});

describe("the first read of the project view of work that starts", () => {
    const refused = (): ResultAsync<ProjectView, ProjectViewFailure> => errAsync({ kind: "port_failed", cause: new CredentialRefused() });

    it("reads again after the renewal", async () => {
        let renewed = false;
        const view = await viewWhenHostAnswers(
            {
                inPlace,
                waitOut: () => {
                    renewed = true;
                    return Promise.resolve(true);
                },
            },
            () => (renewed ? okAsync(EMPTY_PROJECT_VIEW) : refused()),
        );
        expect(view).toEqual(EMPTY_PROJECT_VIEW);
    });

    it("fails with the refusal when no pause holds the credential suspended", async () => {
        await expect(viewWhenHostAnswers({ inPlace, waitOut: () => Promise.resolve(false) }, refused)).rejects.toBeInstanceOf(CredentialRefused);
    });

    it("does not wait for a failure that is no failure of the host", async () => {
        const noWait = { inPlace, waitOut: () => Promise.reject(new Error("the read waited")) };
        await expect(viewWhenHostAnswers(noWait, () => errAsync({ kind: "port_failed", cause: new Error("HTTP 500") }))).rejects.toMatchObject({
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
    const noWait = (): Promise<never> => Promise.reject(new Error("a build that records its outcome never waits outside a pause"));

    /** A pause that a person resumes at once. It records the cause of each failure. */
    const resumesEach = (causes: unknown[]): BuildPause => ({
        afterFailure: (failure) => {
            causes.push(pauseReasonOf(failure)?.cause);
            return Promise.resolve("resume");
        },
        inPlace,
        waitOut: noWait,
    });

    it("pauses on the need of a build, and builds again after the resume", async () => {
        const recorded = inBody();
        const causes: unknown[] = [];
        let builds = 0;
        const agent = await buildPausing({
            pause: resumesEach(causes),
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
            pause: resumesEach(causes),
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

    it("counts the retries of an outage from the first delay after a pause for a person", async () => {
        inBody();
        const failures = [new HostOutage(), new HostOutage(), new CredentialRefused(), new HostOutage()];
        const pauses: unknown[] = [];
        const agent = await buildPausing({
            pause: {
                afterFailure: (failure, attempt) => {
                    const cause = pauseReasonOf(failure)?.cause.kind;
                    pauses.push([cause, attempt]);
                    return Promise.resolve(cause === "host" ? "retry" : "resume");
                },
                inPlace,
                waitOut: noWait,
            },
            signal,
            build: () => {
                const failure = failures.shift();
                return failure === undefined ? Promise.resolve({ agent: "chat" }) : Promise.reject(failure);
            },
        });
        expect(agent).toBe("chat");
        expect(pauses).toEqual([
            ["host", 0],
            ["host", 1],
            ["credential", 2],
            ["host", 0],
        ]);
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
        await expect(buildPausing({ pause: { afterFailure: noPause, inPlace, waitOut: () => Promise.resolve(false) }, signal, build })).rejects.toBe(refusal);

        builds = 0;
        await expect(buildPausing({ pause: undefined, signal, build })).rejects.toBe(refusal);
        expect(builds).toBe(1);
    });

    it("ends the wait of a replay for an outage with the abort signal", async () => {
        inReplayOfAPass();
        const stop = new AbortController();
        const outage = new HostOutage();
        const built = buildPausing({
            pause: {
                afterFailure: noPause,
                inPlace,
                waitOut: () => {
                    stop.abort();
                    return Promise.resolve(true);
                },
            },
            signal: stop.signal,
            build: () => Promise.reject(outage),
        });
        await expect(built).rejects.toBe(outage);
    });

    it("waits again in a replay when the next pause suspended the credential before the build", async () => {
        inReplayOfAPass();
        let renewals = 0;
        const agent = await buildPausing({
            pause: {
                afterFailure: noPause,
                inPlace,
                waitOut: () => {
                    renewals += 1;
                    return Promise.resolve(true);
                },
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
            pause: { afterFailure: noPause, inPlace, waitOut: () => Promise.resolve(waits.shift() ?? false) },
            signal,
            build: () => (waits.length > 0 ? Promise.reject(new CredentialRefused()) : Promise.resolve({ agent: "step" })),
        });
        expect(agent).toBe("step");
    });

    it("takes a resume that comes between the refusal and the read of the pause", async () => {
        inReplayOfAPass();
        let resumed = false;
        const agent = await buildPausing({
            pause: {
                afterFailure: noPause,
                inPlace,
                waitOut: () => {
                    resumed = true;
                    return Promise.resolve(false);
                },
            },
            signal,
            build: () => (resumed ? Promise.resolve({ agent: "step" }) : Promise.reject(new CredentialRefused())),
        });
        expect(agent).toBe("step");
    });

    it("fails a build with a need outside a workflow, because nothing can pause there", async () => {
        const built = buildPausing({
            pause: { afterFailure: () => Promise.reject(new Error("no pause outside a workflow")), inPlace, waitOut: noWait },
            signal,
            build: () => Promise.resolve({ need: LIMS }),
        });
        await expect(built).rejects.toBeInstanceOf(CredentialSignInNeeded);
    });
});
