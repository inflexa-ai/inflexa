/**
 * The mailbox of the durable objects (durable-objects spec): the one way to call a method of an object.
 *
 * DBOS puts no lock on an object. Two methods of one object that run at the same time overwrite each other. Thus each
 * call goes through a queue that has one partition for each object id, and that runs one method in each partition.
 */

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import {
    DBOS,
    Error as DBOSErrors,
    StatusString,
    type DBOSClient,
    type DurableObject,
    type DurableObjectClass,
    type WorkflowConfig,
    type WorkflowHandle,
} from "@dbos-inc/dbos-sdk";

import { ACTIVE_STATUSES } from "./workflow-status.js";

export { DurableObject } from "@dbos-inc/dbos-sdk";

/** The poll of the queue, and of a wait for a result. DBOS sends no notification for an enqueue, thus the poll sets the delay of a call. */
export const DEFAULT_MAILBOX_POLL_MS = 200;

/** The slice of a wait for a result. A cancel does not reach a step that runs, thus the wait reads the state of its workflow after each slice. */
export const DEFAULT_MAILBOX_SLICE_MS = 10_000;

type Method = (...args: never[]) => Promise<unknown>;

export type Mailbox<T extends Record<M, Method>, M extends string> = {
    /**
     * Run a method and give its result. The wait calls `onWait` after each slice, and it ends with
     * `DBOSWorkflowCancelledError` when a host cancels the calling workflow.
     */
    call<K extends M>(objectId: string, method: K, args: Parameters<T[K]>, onWait?: () => Promise<void>): Promise<Awaited<ReturnType<T[K]>>>;
    /** Put a method into the queue, unless the same method of the object waits there or runs. */
    send<K extends M>(objectId: string, method: K, args: Parameters<T[K]>): Promise<void>;
};

/** Throw when a host canceled the calling workflow. Outside a workflow, nothing can cancel the caller. */
export async function throwIfCanceled(): Promise<void> {
    const workflowId = DBOS.workflowID;
    if (workflowId === undefined) return;
    const status = await DBOS.getWorkflowStatus(workflowId);
    if (status?.status === StatusString.CANCELLED) throw new DBOSErrors.DBOSWorkflowCancelledError(workflowId);
}

/** The poll is here and not in `getResult`, because DBOS polls there until the method ends, also when its caller is gone. */
async function resultOf<R>(handle: WorkflowHandle<R>, onWait: (() => Promise<void>) | undefined, sliceMs: number, pollMs: number): Promise<R> {
    let sliceEnd = performance.now() + sliceMs;
    for (;;) {
        const status = (await handle.getStatus())?.status;
        if (status === undefined) throw new Error(`the method ${handle.workflowID} is not in the ledger`);
        if (!ACTIVE_STATUSES.some((active) => active === status)) return handle.getResult();
        if (performance.now() >= sliceEnd) {
            await throwIfCanceled();
            await onWait?.();
            sliceEnd = performance.now() + sliceMs;
        }
        await sleep(pollMs);
    }
}

/** The start of the workflow id of each method of an object. */
export function methodIdPrefix(objectName: string, objectId: string): string {
    return `${objectName}:${objectId}:`;
}

/**
 * Register a durable object and give its mailbox. DBOS takes a registration only before its launch. The name of an
 * object is in the ledger of the workflows, thus it never changes.
 */
export function registerObject<T extends DurableObject & Record<M, Method>, M extends string>(
    object: DurableObjectClass<T>,
    config: { readonly name: string; readonly methods: Readonly<Record<M, WorkflowConfig>>; readonly waitSliceMs?: number; readonly pollMs?: number },
    client: () => Promise<DBOSClient>,
): Mailbox<T, M> {
    const { name, methods, waitSliceMs = DEFAULT_MAILBOX_SLICE_MS, pollMs = DEFAULT_MAILBOX_POLL_MS } = config;
    DBOS.registerDurableObject<DurableObject>(object, { name, workflows: methods });
    const queueName = `${name}-mailbox`;

    let queueRegistered: Promise<unknown> | undefined;
    const registerQueue = (dbos: DBOSClient): Promise<unknown> => {
        queueRegistered ??= dbos.registerQueue(queueName, { partitionConcurrency: 1, minPollingIntervalMs: pollMs }).catch((cause: unknown) => {
            queueRegistered = undefined;
            throw cause;
        });
        return queueRegistered;
    };

    const enqueue = async <R>(objectId: string, method: M, args: readonly unknown[], deduplicationID?: string): Promise<WorkflowHandle<Awaited<R>>> => {
        // DBOS makes an enqueue in a body a child of the workflow, and a cancel of the workflow then cancels the method.
        if (DBOS.isInWorkflow()) throw new Error(`the method ${name}.${method} is called in the body of a workflow, and not in a step`);
        const dbos = await client();
        await registerQueue(dbos);
        return dbos.enqueue<(...values: readonly unknown[]) => Promise<R>>(
            {
                objectName: name,
                objectID: objectId,
                workflowName: method,
                workflowID: `${methodIdPrefix(name, objectId)}${method}:${randomUUID()}`,
                queueName,
                queuePartitionKey: objectId,
                appVersion: DBOS.applicationVersion,
                deduplicationID,
                duplicationPolicy: deduplicationID === undefined ? undefined : "return-existing",
            },
            ...args,
        );
    };

    return {
        call: async <K extends M>(objectId: string, method: K, args: Parameters<T[K]>, onWait?: () => Promise<void>): Promise<Awaited<ReturnType<T[K]>>> =>
            resultOf(await enqueue<ReturnType<T[K]>>(objectId, method, args), onWait, waitSliceMs, pollMs),
        send: async (objectId, method, args) => {
            await enqueue(objectId, method, args, `${objectId}:${method}`);
        },
    };
}
