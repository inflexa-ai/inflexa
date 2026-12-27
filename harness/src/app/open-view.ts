/**
 * The context records of the references of a message, and the guard of the views among them.
 *
 * A view holds names and values of its file, and it stays in the thread. Thus the guard decides the file again before each
 * request, with the session of the request: a person who cannot read the file any more gets none of its content through
 * the agent, also from an older message.
 */

import type { LanguageModelMiddleware, ModelMessage } from "ai";

import { attachedOf, type TurnReference } from "../contracts/turn-references.js";
import { LiveViewSchema, type View } from "../contracts/view.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { contextRecordMessage, contextRecordOf, isSyntheticUserMessage } from "../memory/ai-sdk-message-storage.js";
import type { DecisionSession, ReadAccess } from "../workspace/read-access.js";
import { formatOpenView, formatTurnReferences, pathsOfReference, pathsOfView, readOpenView, WITHHELD_VIEW } from "./turn-references.js";

/** The records that come after a user message: what the person attached, and what the app showed. */
export function referenceRecords(references: readonly TurnReference[], inboxItemId?: string): ModelMessage[] {
    const attached = attachedOf(references);
    const view = references.find((reference) => reference.kind === "view");
    const item = inboxItemId === undefined ? {} : { inboxItemId };
    return [
        ...(attached.length === 0 ? [] : [contextRecordMessage("turn-references", formatTurnReferences(attached), item)]),
        ...(view === undefined ? [] : [contextRecordMessage("open-view", formatOpenView(view), { ...item, viewPaths: pathsOfReference(view) })]),
    ];
}

/** The middleware that withholds each view whose files the session cannot read. A failed decision, and a record that names no list of files, withhold the view too. */
export function openViewGuard(args: { readonly readAccess: Pick<ReadAccess, "allows">; readonly session: DecisionSession }): LanguageModelMiddleware {
    const { readAccess, session } = args;
    return {
        specificationVersion: "v4",
        transformParams: async ({ params }) => {
            const records = params.prompt.map(contextRecordOf);
            const views = records.filter((record) => record?.kind === "open-view");
            if (views.length === 0) return params;
            const paths = [...new Set(views.flatMap((view) => view?.viewPaths ?? []))];
            const decisions = paths.length === 0 ? [] : (await readAccess.allows(session, paths)).unwrapOr([]);
            const readable = new Set(paths.filter((_path, index) => decisions[index]?.kind === "ok"));
            const prompt = params.prompt.map((message, index) => {
                const record = records[index];
                if (record?.kind !== "open-view" || record.viewPaths?.every((path) => readable.has(path)) === true) return message;
                return { role: "user" as const, content: [{ type: "text" as const, text: WITHHELD_VIEW }], providerOptions: message.providerOptions };
            });
            return { ...params, prompt };
        },
    };
}

/** The view of the tab that was open when the person sent the newest message. An older message does not count. */
export function openViewIn(messages: readonly ModelMessage[]): View | undefined {
    for (const message of [...messages].reverse()) {
        if (contextRecordOf(message)?.kind === "open-view") return typeof message.content === "string" ? readOpenView(message.content) : undefined;
        if (message.role === "user" && !isSyntheticUserMessage(message)) return undefined;
    }
    return undefined;
}

const LIVE_VIEW_KEY = "liveView";

/**
 * An answer to a reader, for example a frame or a page of a transcript, without each live view that has a file that the
 * reader cannot read. A live view holds more than the picture of its card, for example the values of a filter, and it
 * stays in the thread. Thus a failed decision and a form that this build cannot read take it out too.
 */
export async function withoutUnreadableViews(
    args: { readonly readAccess: Pick<ReadAccess, "allows">; readonly session: DecisionSession },
    answer: unknown,
): Promise<unknown> {
    const pathsOf = new Map<unknown, readonly string[]>();
    collectLiveViews(answer, pathsOf);
    if (pathsOf.size === 0) return answer;
    const paths = [...new Set([...pathsOf.values()].flat())];
    const decisions = paths.length === 0 ? [] : (await args.readAccess.allows(args.session, paths)).unwrapOr([]);
    const readable = new Set(paths.filter((_path, index) => decisions[index]?.kind === "ok"));
    const isReadable = (view: unknown): boolean => {
        const files = pathsOf.get(view) ?? [];
        return files.length > 0 && files.every((path) => readable.has(path));
    };
    return withLiveViews(answer, isReadable);
}

function collectLiveViews(value: unknown, pathsOf: Map<unknown, readonly string[]>): void {
    if (isUnknownArray(value)) {
        for (const item of value) collectLiveViews(item, pathsOf);
        return;
    }
    for (const [key, member] of Object.entries(parseUnknownRecord(value) ?? {})) {
        if (key !== LIVE_VIEW_KEY) collectLiveViews(member, pathsOf);
        else if (member !== undefined) {
            const live = LiveViewSchema.safeParse(member);
            pathsOf.set(member, live.success ? pathsOfView(live.data.view) : []);
        }
    }
}

function withLiveViews(value: unknown, isKept: (view: unknown) => boolean): unknown {
    if (isUnknownArray(value)) return value.map((item) => withLiveViews(item, isKept));
    const members = parseUnknownRecord(value);
    if (members === undefined) return value;
    return Object.fromEntries(
        Object.entries(members).flatMap(([key, member]) => {
            if (key !== LIVE_VIEW_KEY) return [[key, withLiveViews(member, isKept)]];
            return isKept(member) ? [[key, member]] : [];
        }),
    );
}
