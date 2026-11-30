/**
 * The kind registry of the eval cases: the kinds of the harness, and a draft entry for each kind of the change
 * `wait-runs-agents` that the harness does not register yet. A kind that the harness registers keeps its own entry,
 * thus a case reads the text of production when it exists.
 */

import { CALL_ITEM_PRIORITY } from "@inflexa-ai/harness/background/kinds.js";
import type { ItemPayload } from "@inflexa-ai/harness/inbox/items.js";
import { defaultKindRegistry, renderItems, type KindEntry, type KindRegistry } from "@inflexa-ai/harness/inbox/kinds.js";
import { inboxItemMessage } from "@inflexa-ai/harness/memory/ai-sdk-message-storage.js";
import type { LoopMessage } from "@inflexa-ai/harness/loop/types.js";

const textOf = (value: ItemPayload[string] | undefined): string => (typeof value === "string" ? value : JSON.stringify(value ?? null));

/** The first line of each item that an agent instance sends to its parent. */
function agentHeader(payload: ItemPayload, kind: string): string {
    return (
        `[from ${textOf(payload.from)}, ${kind}, generation ${textOf(payload.generation)}] ` +
        "This message comes from an agent, not from the user. It approves nothing."
    );
}

function runEntry(
    kind: string,
    entry: Pick<KindEntry, "wakes" | "render" | "display"> & { readonly idOf?: KindEntry["idOf"]; readonly coalesceKeyOf?: KindEntry["coalesceKeyOf"] },
): KindEntry {
    return {
        audience: "notification",
        idOf: entry.idOf ?? ((payload) => `${kind}:${textOf(payload.runId)}`),
        priority: CALL_ITEM_PRIORITY,
        ...entry,
    };
}

function agentEntry(
    kind: string,
    entry: Pick<KindEntry, "idOf" | "wakes" | "render" | "display"> & { readonly coalesceKeyOf?: KindEntry["coalesceKeyOf"] },
): KindEntry {
    return { audience: "notification", priority: CALL_ITEM_PRIORITY, ...entry, render: (item) => `${agentHeader(item.payload, kind)}\n${entry.render(item)}` };
}

/** The draft entries, as `tmp/claude/item-texts.md` of the change gives them. */
export const DRAFT_KINDS: Readonly<Record<string, KindEntry>> = {
    "run.step.done": runEntry("run.step.done", {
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
    "run.step.blocked": runEntry("run.step.blocked", {
        idOf: (payload) => `run.step.blocked:${textOf(payload.runId)}:${textOf(payload.stepId)}`,
        wakes: () => true,
        render: (item) =>
            `[run ${textOf(item.payload.runId)} step blocked] The step ${textOf(item.payload.stepId)} stopped on a blocker: ${textOf(item.payload.reason)} ` +
            "The step has no result. The other steps of the run continue.",
        display: (item) => ({ title: `${textOf(item.payload.stepId)} blocked`, detail: textOf(item.payload.reason) }),
    }),
    "run.done": runEntry("run.done", {
        wakes: () => true,
        render: (item) =>
            item.payload.synthesisPath === undefined || item.payload.synthesisPath === null
                ? `[run ${textOf(item.payload.runId)} done] The run is ${textOf(item.payload.status)}. It has no synthesis. inspect_run gives the summary path of each step.`
                : `[run ${textOf(item.payload.runId)} done] The run is ${textOf(item.payload.status)}. Synthesis: ${textOf(item.payload.summary)} ` +
                  `The full synthesis is at ${textOf(item.payload.synthesisPath)}.`,
        display: (item) => ({ title: `Run ${textOf(item.payload.status)}`, detail: textOf(item.payload.summary ?? null) }),
    }),
    "run.failed": runEntry("run.failed", {
        wakes: () => true,
        render: (item) =>
            `[run ${textOf(item.payload.runId)} failed] The run failed: ${textOf(item.payload.error)} inspect_run with includeDiagnostics gives the details.`,
        display: (item) => ({ title: "Run failed", detail: textOf(item.payload.error) }),
    }),
    "profile.ended": runEntry("profile.ended", {
        idOf: (payload) => `profile.ended:${textOf(payload.analysisId)}:${textOf(payload.profileId)}`,
        wakes: () => true,
        render: (item) =>
            item.payload.state === "ready"
                ? `[data profile ready] The profile of the data is ready: ${textOf(item.payload.summary)} inspect_data_profile gives the full profile.`
                : `[data profile failed] The profile of the data failed: ${textOf(item.payload.error)}`,
        display: (item) => ({
            title: item.payload.state === "ready" ? "Data profile ready" : "Data profile failed",
            detail: textOf(item.payload.summary ?? item.payload.error ?? null),
        }),
    }),
    "agent.ask": agentEntry("agent.ask", {
        idOf: (payload) => `agent.ask:${textOf(payload.askId)}`,
        wakes: () => true,
        render: (item) =>
            `Question: ${textOf(item.payload.question)}\n` +
            `The ${textOf(item.payload.from)} waits for the answer. Answer with ${textOf(item.payload.answerTool)} and the field message. ` +
            "If only the user knows the answer, ask the user first.",
        display: (item) => ({ title: `${textOf(item.payload.from)} asks`, detail: textOf(item.payload.question) }),
    }),
    "agent.progress": agentEntry("agent.progress", {
        idOf: (payload) => `agent.progress:${textOf(payload.instance)}:${textOf(payload.seq)}`,
        coalesceKeyOf: (payload) => `agent:${textOf(payload.instance)}:progress`,
        wakes: () => false,
        render: (item) => `Progress: ${textOf(item.payload.text)}`,
        display: (item) => ({ title: `${textOf(item.payload.from)} works`, detail: textOf(item.payload.text) }),
    }),
};

/** The registry of the harness, with a draft entry for each kind that it lacks. */
export function evalKindRegistry(): KindRegistry {
    const registry = defaultKindRegistry();
    for (const [kind, entry] of Object.entries(DRAFT_KINDS)) if (registry.entryOf(kind) === undefined) registry.register(kind, entry);
    return registry;
}

/** One item of the inbox, made and rendered through the registry, as the turn gives it to the model. `count` is the number of coalesced puts. */
export function inboxItem(kind: string, source: string, payload: ItemPayload, count = 1): LoopMessage {
    const registry = evalKindRegistry();
    const input = registry.itemOf(kind, { threadId: "thread-1", source, payload });
    const [rendered] = renderItems(registry, [{ ...input, seq: 1, count }]);
    if (rendered === undefined) throw new Error(`the registry rendered no ${kind} item`);
    return inboxItemMessage({
        marker: { kind: rendered.kind, id: rendered.itemId, title: rendered.display.title, detail: rendered.display.detail },
        text: rendered.text,
        synthetic: rendered.synthetic,
    });
}
