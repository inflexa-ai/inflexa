import type { LanguageModelMiddleware } from "ai";

import type { ChatProvider } from "../providers/types.js";
import type { LoopMessage } from "./types.js";

/** When an agent compacts its conversation: the hard cap of the input tokens that the provider reported for the last request. */
export type CompactionRules = {
    readonly hardCap: number;
};

/** The model that writes the observation log: a small model next to the chat model. */
export type ObserverModel = {
    readonly provider: ChatProvider;
    /** Model id: the provenance and the metric label. The provider owns the wire model. */
    readonly model: string;
};

/** The least count of unobserved tokens for which a cold turn start runs a pass. A smaller tail is cheap to write again. */
export const OBSERVE_MIN_TOKENS = 30_000;

/** The most tokens of messages that one observer request reads. */
export const OBSERVE_CHUNK_TOKENS = 50_000;

/** The size of the log past which a pass reflects it. */
export const REFLECT_AT_TOKENS = 40_000;

/** The most tokens of a log. A reflection that cannot reach it loses the oldest lines, thus the log and a chunk fit the observer. */
export const LOG_MAX_TOKENS = 80_000;

/** The share of a known context window that a request can fill before the loop runs a pass during a turn. */
const HARD_CAP_WINDOW_SHARE = 0.9;

/** The rules of an agent for a model with `contextWindow`: the declared hard cap, but not more than 90% of a known window. */
export function rulesForContextWindow(rules: CompactionRules, contextWindow: number | undefined): CompactionRules {
    if (contextWindow === undefined) return rules;
    return { hardCap: Math.min(rules.hardCap, Math.floor(contextWindow * HARD_CAP_WINDOW_SHARE)) };
}

/** How the loop compacts its conversation through the observation log. A pass streams no text to the surface. */
export type CompactionPolicy = CompactionRules & {
    /** The start of the turn comes after the prompt cache of the thread expired. */
    readonly cold: boolean;
    readonly observer: ObserverModel;
    /** Model middleware inside the step of each request of a pass. */
    readonly middleware?: readonly LanguageModelMiddleware[];
    /** The date of the observations of the turn, `YYYY-MM-DD`. */
    readonly date: string;
    /** Keep the first turn, the seed of a report thread, in front of each view. */
    readonly keepFirstTurn: boolean;
    /** The context records that come after a new marker, for the view that starts at the marker. */
    readonly recordsAfter: (view: readonly LoopMessage[]) => Promise<readonly LoopMessage[]>;
    /** Optional best-effort hook invoked with the newly produced observations of a pass (for silent memory extraction). */
    readonly onObserved?: (args: { readonly observations: string; readonly compactionId: string }) => Promise<void>;
};
