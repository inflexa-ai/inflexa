/**
 * The ends of a run and of a data profile as items of the inbox. A run that fails puts `run.failed` into the inbox of
 * each subscribed thread, and a profile puts its end into the inbox of the thread that started it. The run agent gives
 * each other news of a run. The id of each item derives from the kind and the run, thus a step that runs again puts no
 * second item.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import type { DbError, Connectable } from "../lib/db-result.js";
import { withTransaction } from "../lib/db-result.js";
import { stepWatchersOf, subscribersOf, type StepWatchEvent } from "../state/run-subscriptions.js";
import { CALL_ITEM_PRIORITY } from "../background/kinds.js";
import { putItemWith, type ItemPayload } from "./items.js";
import type { KindEntry, KindRegistry } from "./kinds.js";

const textOf = (value: ItemPayload[string] | undefined): string => (typeof value === "string" ? value : JSON.stringify(value ?? null));
const present = (value: ItemPayload[string] | undefined): boolean => value !== undefined && value !== null && value !== "";

export type RunItemKind = "run.failed";

function entry(fields: Omit<KindEntry, "audience" | "priority">): KindEntry {
    return { audience: "notification", priority: CALL_ITEM_PRIORITY, ...fields };
}

/** The status of a step at its end, as `step.ended` gives it. */
export type StepEndStatus = "completed" | "failed" | "blocked" | "canceled";

/** The text of the end of a watched step: the summary of a completed step, or the reason of each other end. */
function renderStepEnded(payload: ItemPayload): string {
    const head = `[run ${textOf(payload.runId)} step ${textOf(payload.stepId)} ${textOf(payload.status)}]`;
    if (payload.status === "completed")
        return present(payload.summaryPath)
            ? `${head} The step completed. Its summary is at ${textOf(payload.summaryPath)}.`
            : `${head} The step completed with no summary.`;
    return `${head} The step ended with no result: ${textOf(payload.error)}`;
}

/** The text of the start of a step: for the run agent, also the count of its messages that the step got at its start. */
function renderStepStarted(payload: ItemPayload): string {
    const head = `[run ${textOf(payload.runId)} step ${textOf(payload.stepId)} started] The step started.`;
    const delivered = typeof payload.delivered === "number" ? payload.delivered : 0;
    return delivered === 0 ? head : `${head} It got ${delivered === 1 ? "the message" : `the ${delivered} messages`} that waited for its start.`;
}

export const RUN_KINDS: Readonly<Record<RunItemKind | "step.started" | "step.ended" | "profile.ended", KindEntry>> = {
    "run.failed": entry({
        idOf: (payload) => `run.failed:${textOf(payload.runId)}`,
        wakes: () => true,
        render: (item) =>
            `[run ${textOf(item.payload.runId)} failed] The run failed: ${textOf(item.payload.error)}` +
            (present(item.payload.agent) ? ` Ask ${textOf(item.payload.agent)} with send_to_agent for the details.` : ""),
        display: (item) => ({ title: "Run failed", detail: textOf(item.payload.error) }),
    }),
    "step.started": entry({
        idOf: (payload) => `step.started:${textOf(payload.runId)}:${textOf(payload.stepId)}`,
        wakes: () => true,
        render: (item) => renderStepStarted(item.payload),
        display: (item) => ({ title: `${textOf(item.payload.stepId)} started`, detail: "" }),
    }),
    "step.ended": entry({
        idOf: (payload) => `step.ended:${textOf(payload.runId)}:${textOf(payload.stepId)}`,
        wakes: () => true,
        render: (item) => renderStepEnded(item.payload),
        display: (item) => ({
            title: `${textOf(item.payload.stepId)} ${textOf(item.payload.status)}`,
            detail: textOf(item.payload.summaryPath ?? item.payload.error),
        }),
    }),
    "profile.ended": entry({
        idOf: (payload) => `profile.ended:${textOf(payload.analysisId)}:${textOf(payload.profileId)}`,
        wakes: () => true,
        render: (item) =>
            item.payload.state === "ready"
                ? `[data profile ready] The profile of the data is ready: ${textOf(item.payload.summary)} inspect_data_profile gives the full profile.`
                : `[data profile failed] The profile of the data failed: ${textOf(item.payload.error)}`,
        display: (item) =>
            item.payload.state === "ready"
                ? { title: "Data profile ready", detail: textOf(item.payload.summary) }
                : { title: "Data profile failed", detail: textOf(item.payload.error) },
    }),
};

/**
 * Put one event of a run into the inbox of each subscribed thread, in one transaction. The mode `observe` puts the item
 * with no wake. Gives the threads whose new item wakes, which the caller wakes after the commit.
 */
export function putRunItem(
    pool: Connectable,
    registry: KindRegistry,
    event: { readonly runId: string; readonly kind: RunItemKind; readonly payload: ItemPayload },
): ResultAsync<string[], DbError> {
    return withTransaction(pool, "runItems.put", (client) =>
        subscribersOf(client, event.runId).andThen((subscribers) =>
            subscribers.reduce<ResultAsync<string[], DbError>>(
                (chain, subscriber) =>
                    chain.andThen((woken) => {
                        const made = registry.itemOf(event.kind, { threadId: subscriber.threadId, source: `run:${event.runId}`, payload: event.payload });
                        // The ids of the inbox are global, thus the id of the item of each thread names the thread.
                        const item = { ...made, id: `${made.id}:${subscriber.threadId}`, wake: subscriber.mode === "wake" && made.wake };
                        return putItemWith(client, item).map((outcome) => (outcome !== "duplicate" && item.wake ? [...woken, subscriber.threadId] : woken));
                    }),
                okAsync<string[], DbError>([]),
            ),
        ),
    );
}

/**
 * Put one event of one step into the inbox of each thread that watches that event of the step, in one transaction. Each
 * item wakes. The run agent of the run is no watcher here: its own items of the step carry its watch. Gives the threads
 * to wake after the commit.
 */
export function putStepWatched(
    pool: Connectable,
    registry: KindRegistry,
    event: {
        readonly runId: string;
        readonly stepId: string;
        readonly event: StepWatchEvent;
        readonly payload: ItemPayload;
        readonly runThreadId: string;
    },
): ResultAsync<string[], DbError> {
    const kind = event.event === "started" ? "step.started" : "step.ended";
    return withTransaction(pool, "runItems.putStepWatched", (client) =>
        stepWatchersOf(client, event).andThen((watchers) =>
            watchers
                .filter((threadId) => threadId !== event.runThreadId)
                .reduce<ResultAsync<string[], DbError>>(
                    (chain, threadId) =>
                        chain.andThen((woken) => {
                            const made = registry.itemOf(kind, { threadId, source: `run:${event.runId}`, payload: event.payload });
                            // The ids of the inbox are global, thus the id of the item of each thread names the thread.
                            const item = { ...made, id: `${made.id}:${threadId}` };
                            return putItemWith(client, item).map((outcome) => (outcome !== "duplicate" && item.wake ? [...woken, threadId] : woken));
                        }),
                    okAsync<string[], DbError>([]),
                ),
        ),
    );
}
