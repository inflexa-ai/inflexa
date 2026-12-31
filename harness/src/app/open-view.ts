/**
 * The context records of the references of a message, and the guard of each record that holds content of a file or of
 * another analysis.
 *
 * A view holds names and values of its file, a list of pins holds findings of other analyses, and both stay in the thread.
 * Thus the guard decides their paths again before each request, with the session of the request: a person who lost the
 * right to one gets none of its content through the agent, also from an older message.
 */

import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import type { LanguageModelMiddleware, ModelMessage } from "ai";
import { z } from "zod";

import { attachedOf, MAX_VIEW_TEXT_CHARS, UNSAFE_NOTE, viewText, type TurnReference, type ViewTurnReference } from "../contracts/turn-references.js";
import { LiveViewSchema, VIEW_VERSION, viewWith, type FileView, type LiveView } from "../contracts/view.js";
import { safeParseJsonAs } from "../lib/parse-json.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import {
    BESIDE_VIEW_KEY,
    contextRecordMessage,
    contextRecordOf,
    HARNESS_PROVIDER_NAMESPACE,
    isSyntheticUserMessage,
    OPEN_VIEW_KEY,
    type ContextKind,
    type ContextRecordMeta,
} from "../memory/ai-sdk-message-storage.js";
import { WITHHELD_PINS } from "../workspace/pinned-findings.js";
import type { DecisionSession, ReadAccess } from "../workspace/read-access.js";
import { formatOpenView, formatTurnReferences, parseStoredTurnReferences, pathsOfReference, pathsOfView, WITHHELD_VIEW } from "./turn-references.js";

function viewMetadata(view: ViewTurnReference, viewPaths: readonly string[], inboxItemId?: string): ContextRecordMeta {
    return {
        inboxItemId,
        viewPaths,
        openView: view.active?.view,
        besideView: view.active?.compare?.view,
        openViewIsCut: view.cut.includes(UNSAFE_NOTE),
        showsBeside: view.showsBeside,
        newTabs: view.newTabs,
    };
}

/** The records that come after a user message: what the person attached, and what the app showed. */
export function referenceRecords(references: readonly TurnReference[], inboxItemId?: string): ModelMessage[] {
    const attached = attachedOf(references);
    const view = references.find((reference) => reference.kind === "view");
    const item = inboxItemId === undefined ? {} : { inboxItemId };
    return [
        ...(attached.length === 0 ? [] : [contextRecordMessage("turn-references", formatTurnReferences(attached), item)]),
        ...(view === undefined ? [] : [contextRecordMessage("open-view", formatOpenView(view), viewMetadata(view, pathsOfReference(view), inboxItemId))]),
    ];
}

function viewFromPrompt(body: string, record: NonNullable<ReturnType<typeof contextRecordOf>>): ViewTurnReference | undefined {
    if (body.length > MAX_VIEW_TEXT_CHARS) return undefined;
    try {
        const parsed = safeParseJsonAs(body, z.looseObject({}));
        const active = parseUnknownRecord(parsed.data?.active);
        if (active === undefined) return undefined;
        // The text can omit required null values. Restore the typed sides before validating the view.
        const beside = parseUnknownRecord(active.compare);
        const compare = beside === undefined ? active.compare : { ...beside, view: record.besideView ?? beside.view };
        const [view] =
            parseStoredTurnReferences([
                {
                    ...parsed.data,
                    kind: "view",
                    version: VIEW_VERSION,
                    showsBeside: record.showsBeside,
                    newTabs: record.newTabs,
                    active: { ...active, view: record.openView ?? active.view, compare },
                },
            ]) ?? [];
        return view?.kind === "view" ? view : undefined;
    } catch (error) {
        if (error instanceof SyntaxError) return undefined;
        throw error;
    }
}

const WITHHELD_TEXTS: Partial<Record<ContextKind, string>> = { "open-view": WITHHELD_VIEW, "pinned-findings": WITHHELD_PINS };

function viewRecordForModel(
    message: LanguageModelV4Prompt[number],
    record: NonNullable<ReturnType<typeof contextRecordOf>>,
    paths: readonly string[],
    readable: ReadonlySet<string>,
): LanguageModelV4Prompt[number] | undefined {
    if (message.role !== "user") return undefined;
    const texts = message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    if (!texts.some((text) => text.includes('"chosen":'))) return message;
    const text = texts.join("\n");
    const body = text.slice(text.lastIndexOf("\n") + 1);
    const view = viewFromPrompt(body, record);
    if (view === undefined || !pathsOfReference(view).every((path) => readable.has(path))) return undefined;
    if (body === viewText(view)) return message;
    const checked = formatOpenView(view);
    const { providerOptions } = contextRecordMessage("open-view", checked, viewMetadata(view, paths, record.inboxItemId));
    return { ...message, content: [{ type: "text", text: checked }], providerOptions: { ...message.providerOptions, ...providerOptions } };
}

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
                if (record === undefined) return message;
                const withheld = WITHHELD_TEXTS[record.kind];
                if (withheld === undefined) return message;
                const paths = pathsOfRecord(record);
                if (paths?.every((path) => readable.has(path)) === true) {
                    if (record.kind !== "open-view") return message;
                    const checked = viewRecordForModel(message, record, paths, readable);
                    if (checked !== undefined) return checked;
                }
                // The metadata of a view holds its sides too.
                const { [OPEN_VIEW_KEY]: _view, [BESIDE_VIEW_KEY]: _beside, ...metadata } = message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE] ?? {};
                const providerOptions = { ...message.providerOptions, [HARNESS_PROVIDER_NAMESPACE]: metadata };
                return { role: "user" as const, content: [{ type: "text" as const, text: withheld }], providerOptions };
            });
            return { ...params, prompt };
        },
    };
}

/** What the app showed when the person sent a message. `isCut` says that a part of the views had to go, `showsBeside` that the app opens two views next to each other, and `newTabs` how many new tabs it opens for one reply. */
export type OpenViews = { readonly views: readonly FileView[]; readonly isCut: boolean; readonly showsBeside: boolean; readonly newTabs?: number };

/**
 * The files that the person had open when they sent the newest message. An older message does not count. `undefined` says
 * that the client has no views, for example a terminal: an app with views sends its state with each message, also when no
 * tab is open. The session must read each file of the record, as the model does (`contextRecordGuard`).
 */
export async function readOpenViews(
    readAccess: Pick<ReadAccess, "allows">,
    { session, messages = [] }: { readonly session: DecisionSession; readonly messages?: readonly ModelMessage[] },
): Promise<OpenViews | undefined> {
    const record = newestOpenView(messages);
    if (record === undefined) return undefined;
    const paths = pathsOfRecord(record);
    const isReadable = paths !== undefined && (await canReadEach({ readAccess, session }, paths));
    const views = [record.openView, record.besideView].flatMap<FileView>((view) => {
        if (!isReadable || view === undefined || !("source" in view)) return [];
        if (view.kind !== "table") return [view];
        const { chosen: _chosen, ...table } = view;
        return [table];
    });
    return { views, isCut: record.openViewIsCut === true, showsBeside: record.showsBeside === true, newTabs: record.newTabs };
}

/** Whether the session can read each path. A failed decision is a no. */
async function canReadEach(reader: Reader, paths: readonly string[]): Promise<boolean> {
    const readable = await readablePaths(reader, paths);
    return paths.every((path) => readable.has(path));
}

/** The paths of a record, with the second side of an open tab, or `undefined` for a record that names no list. */
function pathsOfRecord(record: ReturnType<typeof contextRecordOf>): readonly string[] | undefined {
    if (record?.viewPaths === undefined) return undefined;
    return [...record.viewPaths, ...[record.openView, record.besideView].flatMap((view) => (view === undefined ? [] : pathsOfView(view)))];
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
    // The app puts the update over the view, thus the files of both count.
    const pathsOf = (liveView: LiveView | undefined): string[] =>
        [liveView, liveView?.beside].flatMap((side) => {
            if (side === undefined) return [];
            const { view, update = {} } = side;
            return [view, viewWith(view, update).unwrapOr(view)].flatMap(pathsOfView);
        });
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
        const { liveView: outside, ...part } = members;
        if (outside !== undefined) replace(outside);
        return { ...part, data: ofCard(data) };
    }
    return Object.fromEntries(Object.entries(members).map(([key, member]) => [key, withLiveViews(member, replace)]));
}
