/** The mailbox of the durable objects (durable-objects spec), over the real engine and a real Postgres. */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS, Error as DBOSErrors } from "@dbos-inc/dbos-sdk";

import { crashPoint, executionLeft, recoverAtCrashPoint, stepRecorded } from "../../__tests__/setup/dbos-crash.js";
import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { dbosClientFor } from "../../execution/dbos-workflow-purger.js";
import { DurableObject, registerObject } from "../mailbox.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

let rig: DbosTestRig;

/** What the methods did, in their order: `+` at the start of a hold, and `-` at its end. */
const trace: string[] = [];
const release = new Map<string, () => void>();

class Probe extends DurableObject {
    async hold(label: string, ms: number): Promise<string> {
        await DBOS.runStep(
            async () => {
                trace.push(`+${label}`);
                await sleep(ms);
                trace.push(`-${label}`);
            },
            { name: "hold" },
        );
        return `${this.objectID}/${label}`;
    }

    async parked(): Promise<string> {
        await DBOS.runStep(
            () =>
                new Promise<void>((resolve) => {
                    trace.push("+parked");
                    release.set(this.objectID, resolve);
                }),
            { name: "parked" },
        );
        return "released";
    }

    async twoSteps(): Promise<void> {
        await DBOS.runStep(() => Promise.resolve(trace.push("first")), { name: "first" });
        await crashPoint();
        await DBOS.runStep(() => Promise.resolve(trace.push("second")), { name: "second" });
    }
}

const mailbox = registerObject(Probe, { name: "MailboxProbe", methods: { hold: {}, parked: {}, twoSteps: {} } }, () => dbosClientFor(rig.pool, silentLogger));

/** The count of the `onWait` calls of a step, and how its wait ended. */
let slices = 0;
const failures: unknown[] = [];

const callInStep = DBOS.registerWorkflow(
    (objectId: string): Promise<string> =>
        DBOS.runStep(
            async () => {
                try {
                    return await mailbox.call(objectId, "parked", [], () => Promise.resolve(void slices++));
                } catch (failure) {
                    failures.push(failure);
                    throw failure;
                }
            },
            { name: "call" },
        ),
    { name: "mailbox-test-step-caller" },
);
const callInBody = DBOS.registerWorkflow((objectId: string): Promise<string> => mailbox.call(objectId, "hold", ["body", 0]), {
    name: "mailbox-test-body-caller",
});

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
        await sleep(25);
    }
}

async function methodsOf(objectID: string): Promise<{ workflowID: string; status: string; parentWorkflowID?: string }[]> {
    return DBOS.listWorkflows({ objectName: "MailboxProbe", objectID });
}

beforeAll(async () => {
    rig = await setupDbosForTests("mailbox");
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await rig.drop();
});

beforeEach(() => {
    trace.length = 0;
    slices = 0;
    failures.length = 0;
});

describe("a mailbox", () => {
    it("runs concurrent calls on one object one at a time, and gives each its result", async () => {
        const id = rig.nextWorkflowId("same-");
        const labels = ["a", "b", "c", "d", "e"];

        const results = await Promise.all(labels.map((label) => mailbox.call(id, "hold", [label, 40])));

        expect(results).toEqual(labels.map((label) => `${id}/${label}`));
        expect(trace).toHaveLength(10);
        for (let at = 0; at < trace.length; at += 2) expect(trace[at + 1]).toBe(trace[at]?.replace("+", "-") ?? "");
    }, 30_000);

    it("runs the calls on different objects in parallel", async () => {
        await Promise.all(["a", "b"].map((label) => mailbox.call(rig.nextWorkflowId(`other-${label}-`), "hold", [label, 1_500])));

        expect(new Set(trace.slice(0, 2))).toEqual(new Set(["+a", "+b"]));
    }, 30_000);

    it("sends a method one time while an earlier send of it waits or runs", async () => {
        const id = rig.nextWorkflowId("once-");
        const running = mailbox.call(id, "parked", []);
        await until(() => trace.includes("+parked"), "the running method");

        await mailbox.send(id, "hold", ["tick", 1_500]);
        await mailbox.send(id, "hold", ["tick", 0]);
        release.get(id)?.();
        await running;
        await until(() => trace.includes("+tick"), "the sent method");
        await mailbox.send(id, "hold", ["tick", 0]);
        await mailbox.call(id, "hold", ["last", 0]);

        expect(trace.filter((entry) => entry === "+tick")).toHaveLength(1);
    }, 30_000);
});

describe("the caller of a method", () => {
    it("does not cancel the method when a host cancels it with its children, and its wait ends", async () => {
        const id = rig.nextWorkflowId("canceled-");
        const caller = await DBOS.startWorkflow(callInStep, { workflowID: rig.nextWorkflowId("caller-") })(id);
        await until(() => trace.includes("+parked"), "the running method");
        await until(() => slices > 0, "a call of onWait");

        await DBOS.cancelWorkflow(caller.workflowID, { cancelChildren: true });

        expect((await methodsOf(id)).map((each) => [each.status, each.parentWorkflowID])).toEqual([["PENDING", undefined]]);
        await executionLeft(caller.workflowID, 15_000);
        expect((await methodsOf(id)).map((each) => each.status)).toEqual(["PENDING"]);
        expect(failures).toEqual([expect.any(DBOSErrors.DBOSWorkflowCancelledError)]);
        release.get(id)?.();
        await until(async () => (await methodsOf(id))[0]?.status === "SUCCESS", "the end of the method");
    }, 40_000);

    it("cannot call a method from the body of a workflow", async () => {
        const id = rig.nextWorkflowId("body-");
        const caller = await DBOS.startWorkflow(callInBody, { workflowID: rig.nextWorkflowId("caller-") })(id);

        await expect(caller.getResult()).rejects.toThrow("the method MailboxProbe.hold is called in the body of a workflow, and not in a step");
        expect(await methodsOf(id)).toEqual([]);
    }, 30_000);
});

describe("a crash in a method", () => {
    it("continues from the last completed step, and the next method of the object waits for it", async () => {
        const id = rig.nextWorkflowId("crash-");
        await mailbox.send(id, "twoSteps", []);
        await until(async () => (await methodsOf(id))[0]?.status === "PENDING", "the start of the method");
        const [method] = await methodsOf(id);
        if (method === undefined) throw new Error("the method is not in the ledger");

        await until(() => stepRecorded(method.workflowID, "first"), "the first step");
        const recovered = await recoverAtCrashPoint(method.workflowID, () => stepRecorded(method.workflowID, "first"));
        const next = mailbox.call(id, "hold", ["next", 0]);
        await recovered.getResult();
        await next;

        expect(trace).toEqual(["first", "second", "+next", "-next"]);
    }, 30_000);
});
