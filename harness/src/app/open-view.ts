/**
 * The context records of the references of a message, and the guard of the views among them.
 *
 * A view holds names and values of its file, and it stays in the thread. Thus the guard decides the file again before each
 * request, with the session of the request: a person who cannot read the file any more gets none of its content through
 * the agent, also from an older message.
 */

import type { LanguageModelMiddleware, ModelMessage } from "ai";

import { attachedOf, type TurnReference } from "../contracts/turn-references.js";
import { contextRecordMessage, contextRecordOf } from "../memory/ai-sdk-message-storage.js";
import type { DecisionSession, ReadAccess } from "../workspace/read-access.js";
import { formatOpenView, formatTurnReferences, pathsOfView, WITHHELD_VIEW } from "./turn-references.js";

/** The records that come after a user message: what the person attached, and what the app showed. */
export function referenceRecords(references: readonly TurnReference[], inboxItemId?: string): ModelMessage[] {
    const attached = attachedOf(references);
    const view = references.find((reference) => reference.kind === "view");
    const item = inboxItemId === undefined ? {} : { inboxItemId };
    return [
        ...(attached.length === 0 ? [] : [contextRecordMessage("turn-references", formatTurnReferences(attached), item)]),
        ...(view === undefined ? [] : [contextRecordMessage("open-view", formatOpenView(view), { ...item, viewPaths: pathsOfView(view) })]),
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
