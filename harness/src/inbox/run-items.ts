/**
 * The events of a run and of a data profile as items of the inbox. A run puts each event into the inbox of each
 * subscribed thread, and a profile puts its end into the inbox of the thread that started it. The id of each item
 * derives from the run, the step, and the kind, thus a step that runs again puts no second item.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import type { DbError, Connectable } from "../lib/db-result.js";
import { withTransaction } from "../lib/db-result.js";
import { subscribersOf } from "../state/run-subscriptions.js";
import { CALL_ITEM_PRIORITY } from "../background/kinds.js";
import { putItemWith, type ItemPayload } from "./items.js";
import type { KindEntry, KindRegistry } from "./kinds.js";

const textOf = (value: ItemPayload[string] | undefined): string => (typeof value === "string" ? value : JSON.stringify(value ?? null));
const present = (value: ItemPayload[string] | undefined): boolean => value !== undefined && value !== null && value !== "";

export type RunItemKind = "run.step.done" | "run.step.blocked" | "run.done" | "run.failed";

function entry(fields: Omit<KindEntry, "audience" | "priority">): KindEntry {
    return { audience: "notification", priority: CALL_ITEM_PRIORITY, ...fields };
}

export const RUN_KINDS: Readonly<Record<RunItemKind | "profile.ended", KindEntry>> = {
    "run.step.done": entry({
        idOf: (payload) => `run.step.done:${textOf(payload.runId)}:${textOf(payload.stepId)}`,
        coalesceKeyOf: (payload) => `run:${textOf(payload.runId)}:steps`,
        wakes: () => false,
        render: (item) =>
            `[run ${textOf(item.payload.runId)} progress] ${textOf(item.payload.completed)} of ${textOf(item.payload.total)} steps completed. ` +
            `The latest is ${textOf(item.payload.stepId)}, with its summary at ${textOf(item.payload.summaryPath)}. The run continues.`,
        display: (item) => ({
            title: `${textOf(item.payload.completed)} of ${textOf(item.payload.total)} steps completed`,
            detail: textOf(item.payload.stepId),
        }),
    }),
    "run.step.blocked": entry({
        idOf: (payload) => `run.step.blocked:${textOf(payload.runId)}:${textOf(payload.stepId)}`,
        wakes: () => true,
        render: (item) =>
            `[run ${textOf(item.payload.runId)} step blocked] The step ${textOf(item.payload.stepId)} stopped on a blocker: ${textOf(item.payload.reason)} ` +
            "The step has no result. The other steps of the run continue.",
        display: (item) => ({ title: `${textOf(item.payload.stepId)} blocked`, detail: textOf(item.payload.reason) }),
    }),
    "run.done": entry({
        idOf: (payload) => `run.done:${textOf(payload.runId)}`,
        wakes: () => true,
        render: (item) =>
            present(item.payload.synthesisPath)
                ? `[run ${textOf(item.payload.runId)} done] The run is ${textOf(item.payload.status)}. Synthesis: ${textOf(item.payload.summary)} ` +
                  `The full synthesis is at ${textOf(item.payload.synthesisPath)}.`
                : `[run ${textOf(item.payload.runId)} done] The run is ${textOf(item.payload.status)}. It has no synthesis. inspect_run gives the summary path of each step.`,
        display: (item) => ({ title: `Run ${textOf(item.payload.status)}`, detail: textOf(item.payload.summary) }),
    }),
    "run.failed": entry({
        idOf: (payload) => `run.failed:${textOf(payload.runId)}`,
        wakes: () => true,
        render: (item) =>
            `[run ${textOf(item.payload.runId)} failed] The run failed: ${textOf(item.payload.error)} inspect_run with includeDiagnostics gives the details.`,
        display: (item) => ({ title: "Run failed", detail: textOf(item.payload.error) }),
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
