/**
 * The context records of the references of a message, and the guard of each record that holds content of a file or of
 * another analysis.
 *
 * A view holds names and values of its file, a list of pins holds findings of other analyses, and both stay in the thread.
 * Thus the guard decides their paths again before each request, with the session of the request: a person who lost the
 * right to one gets none of its content through the agent, also from an older message.
 */

import type { LanguageModelMiddleware, ModelMessage } from "ai";
import { z } from "zod";

import { attachedOf, type TurnReference } from "../contracts/turn-references.js";
import { LiveViewSchema, type FileView, type LiveView, type View } from "../contracts/view.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import {
    contextRecordMessage,
    contextRecordOf,
    HARNESS_PROVIDER_NAMESPACE,
    isSyntheticUserMessage,
    OPEN_VIEW_KEY,
    type ContextKind,
} from "../memory/ai-sdk-message-storage.js";
import { WITHHELD_PINS } from "../workspace/pinned-findings.js";
import type { DecisionSession, ReadAccess } from "../workspace/read-access.js";
import { formatOpenView, formatTurnReferences, pathsOfReference, pathsOfView, WITHHELD_VIEW } from "./turn-references.js";

/** The records that come after a user message: what the person attached, and what the app showed. */
export function referenceRecords(references: readonly TurnReference[], inboxItemId?: string): ModelMessage[] {
    const attached = attachedOf(references);
    const view = references.find((reference) => reference.kind === "view");
    const item = inboxItemId === undefined ? {} : { inboxItemId };
    return [
        ...(attached.length === 0 ? [] : [contextRecordMessage("turn-references", formatTurnReferences(attached), item)]),
        ...(view === undefined
            ? []
            : [contextRecordMessage("open-view", formatOpenView(view), { ...item, viewPaths: pathsOfReference(view), openView: view.active?.view })]),
    ];
}

const WITHHELD_TEXTS: Partial<Record<ContextKind, string>> = { "open-view": WITHHELD_VIEW, "pinned-findings": WITHHELD_PINS };

/** The middleware that withholds each record with a path that the session cannot read. A failed decision, and a record that names no list of paths, withhold it too. */
export function contextRecordGuard(reader: Reader): LanguageModelMiddleware {
    return {
        specificationVersion: "v4",
        transformParams: async ({ params }) => {
            const records = params.prompt.map(contextRecordOf);
            const guarded = records.filter((record) => record !== undefined && WITHHELD_TEXTS[record.kind] !== undefined);
            if (guarded.length === 0) return params;
            const readable = await readablePaths(
                reader,
                guarded.flatMap((record) => pathsOfRecord(record) ?? []),
            );
            const prompt = params.prompt.map((message, index) => {
                const record = records[index];
                const withheld = record && WITHHELD_TEXTS[record.kind];
                if (withheld === undefined || pathsOfRecord(record)?.every((path) => readable.has(path)) === true) return message;
                // The metadata of a view holds the view too.
                const { [OPEN_VIEW_KEY]: _view, ...metadata } = message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE] ?? {};
                const providerOptions = { ...message.providerOptions, [HARNESS_PROVIDER_NAMESPACE]: metadata };
                return { role: "user" as const, content: [{ type: "text" as const, text: withheld }], providerOptions };
            });
            return { ...params, prompt };
        },
    };
}

/**
 * The view of the tab that was open when the person sent the newest message, for a tool that changes it. An older message
 * does not count. The session must read each file of the record, as the model does (`contextRecordGuard`).
 */
export async function readOpenView(
    readAccess: Pick<ReadAccess, "allows">,
    { session, messages = [] }: { readonly session: DecisionSession; readonly messages?: readonly ModelMessage[] },
): Promise<View | undefined> {
    const record = newestOpenView(messages);
    const paths = pathsOfRecord(record);
    if (paths === undefined) return undefined;
    return (await canReadEach({ readAccess, session }, paths)) ? record?.openView : undefined;
}

/** What the person got from a shown card. The reply of the agent says this and no more. */
export type PersonGot = "a view that opened beside the chat" | "the open view, with your change" | "a card in the chat: nothing is open until they open it";

/** The answer to a change of a tab that does not show the file. */
export const NOT_IN_THE_OPEN_TAB = {
    reason: "not_in_the_open_tab",
    detail: 'The open tab does not show this file as this kind, thus nothing changed. Use `tab: "new"`.',
} as const;

const GOT_FROM_TAB = { new: "a view that opened beside the chat", open: "the open view, with your change" } as const;

export const personGotFrom = (tab: LiveView["tab"]): PersonGot => (tab === null ? "a card in the chat: nothing is open until they open it" : GOT_FROM_TAB[tab]);

/**
 * The tab that a card can have. An app with views sends one with each message, also when no tab is open. A client that
 * sends none has no place for a tab, thus its card goes out with none.
 */
export function shownTab(tab: LiveView["tab"] | undefined, messages: readonly ModelMessage[] = []): LiveView["tab"] {
    return tab === undefined || newestOpenView(messages) === undefined ? null : tab;
}

/** Whether the session can read each file of a view. A failed decision is a no. */
export function canReadView(reader: Reader, view: FileView): Promise<boolean> {
    return canReadEach(reader, pathsOfView(view));
}

async function canReadEach(reader: Reader, paths: readonly string[]): Promise<boolean> {
    const readable = await readablePaths(reader, paths);
    return paths.every((path) => readable.has(path));
}

/** The paths of a record, with the second side of an open tab, or `undefined` for a record that names no list. */
function pathsOfRecord(record: ReturnType<typeof contextRecordOf>): readonly string[] | undefined {
    if (record?.viewPaths === undefined) return undefined;
    return record.openView === undefined ? record.viewPaths : [...record.viewPaths, ...pathsOfView(record.openView)];
}

function newestOpenView(messages: readonly ModelMessage[]): ReturnType<typeof contextRecordOf> {
    for (const message of [...messages].reverse()) {
        const record = contextRecordOf(message);
        if (record?.kind === "open-view") return record;
        if (message.role === "user" && !isSyntheticUserMessage(message)) return undefined;
    }
    return undefined;
}

type Reader = { readonly readAccess: Pick<ReadAccess, "allows">; readonly session: DecisionSession };

/** The paths that the session can read. A failed decision gives none. */
async function readablePaths({ readAccess, session }: Reader, paths: readonly string[]): Promise<ReadonlySet<string>> {
    const asked = [...new Set(paths)];
    const decisions = asked.length === 0 ? [] : (await readAccess.allows(session, asked)).unwrapOr([]);
    return new Set(asked.filter((_path, index) => decisions[index]?.kind === "ok"));
}

const LiveCardSchema = z.looseObject({ type: z.enum(["data-presentation", "data-file-reference"]) });

/**
 * An answer to a reader, for example a frame or a page of a transcript, without each live view that has a file that the
 * reader cannot read. A live view holds more than the picture of its card, for example the values of a filter, and it
 * stays in the thread. Thus a failed decision and a form that this build cannot read take it out too.
 */
export async function withoutUnreadableViews(reader: Reader, answer: unknown): Promise<unknown> {
    const held: unknown[] = [];
    withLiveViews(answer, (liveView) => void held.push(liveView));
    if (held.length === 0) return answer;
    const pathsOf = (liveView: LiveView | undefined): string[] => (liveView === undefined ? [] : pathsOfView(liveView.view));
    const readable = await readablePaths(
        reader,
        held.flatMap((liveView) => pathsOf(LiveViewSchema.safeParse(liveView).data)),
    );
    return withLiveViews(answer, (liveView) => {
        const live = LiveViewSchema.safeParse(liveView).data;
        const paths = pathsOf(live);
        // A relative path means another file for a reader of another analysis.
        return paths.length > 0 && paths.every((path) => path.startsWith("/") && readable.has(path)) ? live : undefined;
    });
}

/** `value` with the answer of `replace` in place of each live view. Only a card holds one: a table of a card can have a column of the same name. */
function withLiveViews(value: unknown, replace: (liveView: unknown) => LiveView | undefined): unknown {
    if (isUnknownArray(value)) return value.map((item) => withLiveViews(item, replace));
    const members = parseUnknownRecord(value);
    if (members === undefined) return value;
    const ofCard = (card: Record<string, unknown>): Record<string, unknown> => {
        const { liveView, ...rest } = card;
        if (liveView === undefined) return card;
        const kept = replace(liveView);
        return kept === undefined ? rest : { ...rest, liveView: kept };
    };
    if (LiveCardSchema.safeParse(members).success) {
        const data = parseUnknownRecord(members.data);
        if (data === undefined) return ofCard(members);
        // A stored part holds the members of its card in `data`, thus a view beside it goes, whatever `replace` answers.
        const { liveView: beside, ...part } = members;
        if (beside !== undefined) replace(beside);
        return { ...part, data: ofCard(data) };
    }
    return Object.fromEntries(Object.entries(members).map(([key, member]) => [key, withLiveViews(member, replace)]));
}
