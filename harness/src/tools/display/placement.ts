/**
 * Where each view of a `show` goes, and what the agent hears about it.
 *
 * The app decides how a view opens, and says it in the state that it sends with each message (`showsBeside`, `newTabs`).
 * This module applies that decision one time for the card and for the words, thus the agent never says something else than
 * what the person sees.
 */

import type { ModelMessage } from "ai";
import { z } from "zod";

import type { OpenViews } from "../../app/open-view.js";
import { safeParseJsonAs } from "../../lib/parse-json.js";
import { contextRecordOf } from "../../memory/ai-sdk-message-storage.js";

/** What the person got. The reply of the agent says this and no more. */
export type PersonGot = "they can see it" | typeof APART | typeof LINKED | typeof IN_A_TAB | typeof IN_THEIR_TAB | typeof A_CARD | typeof A_PLAIN_CARD;
/** The app changes the open tab in place, and the person can look at another one by now. */
const IN_THEIR_TAB = "it changed in the tab that they had open: say that it changed, not that it is open";
/** The app opens a new view behind the tab that the person looks at, and marks it with a dot. */
export const IN_A_TAB = "it is ready in a tab beside the chat, and another tab can be in front of it: say that it is ready, not that it is open";
const BESIDE = "the two views are ready beside each other in one tab, and another tab can be in front of it: say that they are ready, not that they are open";
export const APART = `${BESIDE}. This call links no filters, and the person can link them there`;
export const LINKED = `${BESIDE}. The filters of the two are linked`;
export const A_CARD = "a card: nothing is open until they open it";
const A_PLAIN_CARD = "a card of the plain file: nothing is open until they open it, and it shows nothing of what you set, thus do not say that it does";

/** One view of a call. A structure of AlphaFold DB is no file, and an app has only a card for it. */
export type AskedPlace =
    | { readonly kind: "structure" }
    | {
          readonly kind: "file";
          readonly path: string;
          readonly isOpen: boolean;
          readonly isPlain: boolean;
          readonly isChart: boolean;
      };

export type Placed = {
    /** Whether the agent shows the view now, thus its card carries the update that the app opens. */
    readonly opens: boolean;
    readonly ownTab: boolean;
    readonly personGot: PersonGot;
};

const CARD: Placed = { opens: false, ownTab: false, personGot: A_CARD };

type Beside = "apart" | "linked";

/** The app puts a pair into a tab that holds one of its files. The link moves filters, thus a linked pair goes only into a tab that holds the two. */
const pairTakesTab = (pair: Beside, areHeld: readonly boolean[]): boolean => !(pair === "linked" ? areHeld.every(Boolean) : areHeld.some(Boolean));

/** The pair of a call, as far as the app shows one. An app that has no room for a pair, and that opens each view in a tab, gets two views of their own. */
export const pairOf = (beside: Beside | undefined, open: OpenViews | undefined): Beside | undefined =>
    open?.newTabs !== undefined && !open.showsBeside ? undefined : beside;

type PlacementOpts = {
    /** Absent for a client with no views, for example a terminal. */
    readonly open: OpenViews | undefined;
    readonly beside?: Beside;
    /** The messages of the request, for the tabs that the earlier calls of the reply took. */
    readonly messages: readonly ModelMessage[];
    /** The canonical path of a path that the agent wrote, because the results of the earlier calls hold the latter. */
    readonly canonicalOf: (path: string) => string;
};

export function placeViews(asked: readonly AskedPlace[], { open, beside, messages, canonicalOf }: PlacementOpts): Placed[] {
    if (open === undefined) return asked.map((view, index) => ({ opens: index === 0, ownTab: false, personGot: cardWithNoApp(view) }));
    const { held, taken } = tabsOfReply(messages, open.views, canonicalOf);
    const limit = open.newTabs;
    const isHeld = (view: AskedPlace): boolean => view.kind === "file" && (view.isOpen || held.has(view.path));
    const pair = pairOf(beside, open);
    if (pair !== undefined) {
        const opens = limit === undefined || taken < limit || !pairTakesTab(pair, asked.map(isHeld));
        const together: PersonGot = pair === "linked" ? LINKED : APART;
        return asked.map((view, index) => {
            if (!opens) return CARD;
            // The live view of the first card holds the second view too.
            if (open.showsBeside) return { opens: index === 0, ownTab: false, personGot: together };
            return index === 0 ? { opens, ownTab: false, personGot: gotInApp(view) } : CARD;
        });
    }
    const inCall = new Set<string>();
    let count = taken;
    return asked.map((view, index) => {
        if (view.kind === "structure") return CARD;
        const isRepeat = inCall.has(view.path);
        inCall.add(view.path);
        const takesTab = isRepeat || !isHeld(view);
        if (limit === undefined ? index > 0 : takesTab && count >= limit) return CARD;
        if (takesTab) count += 1;
        return { opens: true, ownTab: isRepeat, personGot: isRepeat ? IN_A_TAB : gotInApp(view) };
    });
}

/** A client with no views opens the file of a card with another program. Only the picture of a chart shows there what the agent set. */
function cardWithNoApp(view: AskedPlace): PersonGot {
    return view.kind === "structure" || view.isPlain || view.isChart ? A_CARD : A_PLAIN_CARD;
}

function gotInApp(view: AskedPlace): PersonGot {
    if (view.kind === "structure") return A_CARD;
    if (!view.isOpen) return IN_A_TAB;
    // The app brings the tab of an open file to the front for a view that changes nothing.
    return view.isPlain ? "they can see it" : IN_THEIR_TAB;
}

const ShownResultSchema = z.object({ views: z.array(z.object({ path: z.string(), personGot: z.string() })) });

/** The files that the earlier calls of this reply put into tabs, and how many new tabs they took. */
function tabsOfReply(
    messages: readonly ModelMessage[],
    openViews: OpenViews["views"],
    canonicalOf: PlacementOpts["canonicalOf"],
): { readonly held: ReadonlySet<string>; readonly taken: number } {
    const start = messages.map((message) => contextRecordOf(message)?.kind).lastIndexOf("open-view");
    const open = new Set(openViews.map(({ source }) => source.path));
    const held = new Set<string>();
    let taken = 0;
    for (const message of messages.slice(start + 1)) {
        if (message.role !== "tool") continue;
        for (const part of message.content) {
            if (part.type !== "tool-result" || part.toolName !== "show") continue;
            const shown = shownIn(part.output);
            const pair = shown.some(({ personGot }) => personGot === LINKED)
                ? "linked"
                : shown.some(({ personGot }) => personGot === APART)
                  ? "apart"
                  : undefined;
            const paths = shown.flatMap(({ path, personGot }) => (pair !== undefined || personGot === IN_A_TAB ? [canonicalOf(path)] : []));
            const isHeld = (path: string): boolean => held.has(path) || open.has(path);
            if (pair !== undefined) taken += pairTakesTab(pair, paths.map(isHeld)) ? 1 : 0;
            else taken += paths.filter((path, index) => !held.has(path) || paths.indexOf(path) < index).length;
            for (const path of paths) held.add(path);
        }
    }
    return { held, taken };
}

type ToolOutput = Extract<Extract<ModelMessage, { role: "tool" }>["content"][number], { type: "tool-result" }>["output"];

/** The views of one result. A result with pictures holds its value as the text before them, and an excerpt of a long one names none. */
function shownIn(output: ToolOutput): z.infer<typeof ShownResultSchema>["views"] {
    if (output.type === "json") return ShownResultSchema.safeParse(output.value).data?.views ?? [];
    if (output.type !== "content") return [];
    const [text = "null"] = output.value.flatMap((part) => ("text" in part ? [part.text] : []));
    try {
        return safeParseJsonAs(text, ShownResultSchema).data?.views ?? [];
    } catch (error) {
        if (error instanceof SyntaxError) return [];
        throw error;
    }
}
