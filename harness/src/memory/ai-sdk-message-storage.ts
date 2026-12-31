import { textOf } from "../lib/unknown-text.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { createHash } from "node:crypto";

import { modelMessageSchema, type AssistantModelMessage, type ModelMessage, type UserContent } from "ai";
import { isJSONValue, type JSONValue, type LanguageModelV4Prompt } from "@ai-sdk/provider";
import type { ProviderOptions } from "@ai-sdk/provider-utils";
import { z } from "zod";
import { AttachedReferencesSchema, type AttachedReference } from "../contracts/turn-references.js";
import { ViewSchema, type View } from "../contracts/view.js";
import { parseJsonAs } from "../lib/parse-json.js";

export const SUPPORTED_AI_SDK_MAJOR = 7;

export const StoredMessageEnvelopeSchema = z.object({
    kind: z.literal("ai-sdk-model-message"),
    aiSdkMajor: z.literal(SUPPORTED_AI_SDK_MAJOR),
    message: modelMessageSchema,
});

export type StoredMessageEnvelope = z.infer<typeof StoredMessageEnvelopeSchema>;

export function envelopeMessage(message: ModelMessage): StoredMessageEnvelope {
    return {
        kind: "ai-sdk-model-message",
        aiSdkMajor: SUPPORTED_AI_SDK_MAJOR,
        message,
    };
}

export function parseStoredMessageEnvelope(value: unknown, identity: string): StoredMessageEnvelope {
    const parsed = StoredMessageEnvelopeSchema.safeParse(value);
    if (!parsed.success) {
        throw new Error(`Invalid stored AI SDK message envelope at ${identity}: ${parsed.error.message}`);
    }
    return parsed.data;
}

/**
 * The `providerOptions` namespace the harness stamps its OWN message metadata into.
 *
 * A provider SDK reads only its own namespace (`anthropic`, `openai`, …) and ignores every other key, so
 * a harness-owned namespace rides to the wire and back untouched; `modelMessageSchema` validates
 * `providerOptions` structurally rather than against a list of known namespaces, so it also survives the
 * storage envelope round-trip. That round-trip is the whole reason the marker lives here rather than on
 * the envelope: readers of STORED rows need it, and `ModelMessage` offers no other field able to carry a
 * harness fact from the loop, through `appendTurn`, into a row.
 */
export const HARNESS_PROVIDER_NAMESPACE = "cortex";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key marking a message the loop or host synthesized rather than one a human sent. */
export const SYNTHETIC_MESSAGE_KEY = "synthetic";

/**
 * The {@link HARNESS_PROVIDER_NAMESPACE} key marking a synthetic message that is a RECORD OF FACT
 * the reader is meant to see, as opposed to loop machinery they are not.
 *
 * Always accompanies {@link SYNTHETIC_MESSAGE_KEY} — a record is synthetic in the sense that matters
 * to every turn-boundary reader, and must never open a turn. This key answers the one question
 * `synthetic` alone cannot: whether the message should be RENDERED. The loop's truncation nudge must
 * not be (it would show words nobody typed); an embedder's out-of-band record must be (it is the
 * only trace in the conversation that the work happened at all).
 */
export const SYNTHETIC_RECORD_KEY = "syntheticRecord";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key marking an assistant message whose production a client abort cut off. */
export const INTERRUPTED_MESSAGE_KEY = "interrupted";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the kind of a context record. */
export const CONTEXT_KIND_KEY = "contextKind";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the SHA-256 hex hash of the text of a context record. */
export const CONTEXT_HASH_KEY = "contextHash";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the high-water memory entry seq of a memory context record. */
export const MEMORY_CURSOR_KEY = "memoryCursor";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the entry ids already rendered in the current view. */
export const MEMORY_SEEN_IDS_KEY = "memorySeenIds";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the organization id whose preferences were rendered into a `memory-card`. */
export const MEMORY_ORG_ID_KEY = "memoryOrgId";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key pairing a `turn-references` record with its inbox item id. */
export const CONTEXT_INBOX_ITEM_ID_KEY = "inboxItemId";

const CONTEXT_KINDS = [
    "turn-references",
    "open-view",
    // No turn adds this kind. Stored threads hold records of it, and `contextRecordOf` must still read them.
    "analysis-context",
    "project-map",
    "pinned-findings",
    "agent-roster",
    "working-memory",
    "memory-card",
    "memory-delta",
] as const;

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the paths that a reader of a record must be able to read: the files of an `open-view` record, and the trees of the other analyses of a `pinned-findings` record. */
export const VIEW_PATHS_KEY = "viewPaths";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the view of the open tab of an `open-view` record. */
export const OPEN_VIEW_KEY = "openView";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the second side of the open tab, when it compares two views. */
export const BESIDE_VIEW_KEY = "besideView";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that says that a part of the open view had to go, because it was not safe. */
const OPEN_VIEW_CUT_KEY = "openViewIsCut";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that says that the app opens two views next to each other. */
const SHOWS_BESIDE_KEY = "showsBeside";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the most new tabs that the app opens for one reply. */
const NEW_TABS_KEY = "newTabs";

const ContextKindSchema = z.enum(CONTEXT_KINDS);

/** The kinds of per-turn context that a chat turn stores after its user message. */
export type ContextKind = (typeof CONTEXT_KINDS)[number];

export type ContextRecordMeta = {
    readonly memoryCursor?: number;
    readonly seenEntryIds?: readonly string[];
    readonly memoryOrgId?: string;
    readonly inboxItemId?: string;
    readonly viewPaths?: readonly string[];
    readonly openView?: View;
    readonly besideView?: View;
    readonly openViewIsCut?: boolean;
    readonly showsBeside?: boolean;
    readonly newTabs?: number;
};

/**
 * A context record: a synthetic `user` message, and no host record, thus it opens no turn and the
 * display does not show it.
 */
export function contextRecordMessage(kind: ContextKind, text: string, meta?: ContextRecordMeta): ModelMessage {
    const hash = createHash("sha256").update(text).digest("hex");
    const harness: Record<string, JSONValue> = { [SYNTHETIC_MESSAGE_KEY]: true, [CONTEXT_KIND_KEY]: kind, [CONTEXT_HASH_KEY]: hash };
    if (meta?.memoryCursor !== undefined) harness[MEMORY_CURSOR_KEY] = meta.memoryCursor;
    if (meta?.seenEntryIds !== undefined && meta.seenEntryIds.length > 0) harness[MEMORY_SEEN_IDS_KEY] = [...meta.seenEntryIds];
    if (meta?.memoryOrgId !== undefined && meta.memoryOrgId.trim().length > 0) harness[MEMORY_ORG_ID_KEY] = meta.memoryOrgId.trim();
    if (meta?.inboxItemId !== undefined && meta.inboxItemId.length > 0) harness[CONTEXT_INBOX_ITEM_ID_KEY] = meta.inboxItemId;
    if (meta?.viewPaths !== undefined) harness[VIEW_PATHS_KEY] = [...meta.viewPaths];
    if (meta?.openView !== undefined) harness[OPEN_VIEW_KEY] = parseJsonAs(JSON.stringify(meta.openView), z.json());
    if (meta?.besideView !== undefined) harness[BESIDE_VIEW_KEY] = parseJsonAs(JSON.stringify(meta.besideView), z.json());
    if (meta?.openViewIsCut === true) harness[OPEN_VIEW_CUT_KEY] = true;
    if (meta?.showsBeside === true) harness[SHOWS_BESIDE_KEY] = true;
    if (meta?.newTabs !== undefined) harness[NEW_TABS_KEY] = meta.newTabs;
    return {
        role: "user",
        content: text,
        providerOptions: { [HARNESS_PROVIDER_NAMESPACE]: harness },
    };
}

/** The kind, hash, and optional memory cursor metadata of a context record, or `undefined` for a message that is no record. */
export function contextRecordOf(message: ModelMessage | LanguageModelV4Prompt[number]):
    | {
          readonly kind: ContextKind;
          readonly hash: string;
          readonly memoryCursor?: number;
          readonly seenEntryIds?: readonly string[];
          readonly memoryOrgId?: string;
          readonly inboxItemId?: string;
          readonly viewPaths?: readonly string[];
          readonly openView?: View;
          readonly besideView?: View;
          readonly openViewIsCut?: boolean;
          readonly showsBeside?: boolean;
          readonly newTabs?: number;
      }
    | undefined {
    const harness = message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE];
    const kind = ContextKindSchema.safeParse(harness?.[CONTEXT_KIND_KEY]);
    const hash = harness?.[CONTEXT_HASH_KEY];
    if (typeof hash !== "string" || !kind.success) return undefined;
    const rawCursor = harness?.[MEMORY_CURSOR_KEY];
    const memoryCursor = typeof rawCursor === "number" && Number.isFinite(rawCursor) ? rawCursor : undefined;
    const parsedSeen = z.array(z.string()).safeParse(harness?.[MEMORY_SEEN_IDS_KEY]);
    const rawOrgId = harness?.[MEMORY_ORG_ID_KEY];
    const memoryOrgId = typeof rawOrgId === "string" && rawOrgId.trim().length > 0 ? rawOrgId.trim() : undefined;
    const rawInboxItemId = harness?.[CONTEXT_INBOX_ITEM_ID_KEY];
    const inboxItemId = typeof rawInboxItemId === "string" && rawInboxItemId.length > 0 ? rawInboxItemId : undefined;
    const viewPaths = z.array(z.string()).safeParse(harness?.[VIEW_PATHS_KEY]);
    const openView = ViewSchema.safeParse(harness?.[OPEN_VIEW_KEY]);
    const besideView = ViewSchema.safeParse(harness?.[BESIDE_VIEW_KEY]);
    const record: {
        kind: ContextKind;
        hash: string;
        memoryCursor?: number;
        seenEntryIds?: readonly string[];
        memoryOrgId?: string;
        inboxItemId?: string;
        viewPaths?: readonly string[];
        openView?: View;
        besideView?: View;
        openViewIsCut?: boolean;
        showsBeside?: boolean;
        newTabs?: number;
    } = {
        kind: kind.data,
        hash,
    };
    if (memoryCursor !== undefined) record.memoryCursor = memoryCursor;
    if (parsedSeen.success) record.seenEntryIds = parsedSeen.data;
    if (memoryOrgId !== undefined) record.memoryOrgId = memoryOrgId;
    if (inboxItemId !== undefined) record.inboxItemId = inboxItemId;
    // Without each of its views, nobody can say that the list of the files is complete. A record with no list is withheld.
    const hasEachView = (openView.success || harness?.[OPEN_VIEW_KEY] === undefined) && (besideView.success || harness?.[BESIDE_VIEW_KEY] === undefined);
    if (viewPaths.success && hasEachView) record.viewPaths = viewPaths.data;
    if (openView.success) record.openView = openView.data;
    if (besideView.success) record.besideView = besideView.data;
    if (harness?.[OPEN_VIEW_CUT_KEY] === true) record.openViewIsCut = true;
    if (harness?.[SHOWS_BESIDE_KEY] === true) record.showsBeside = true;
    const newTabs = harness?.[NEW_TABS_KEY];
    if (typeof newTabs === "number") record.newTabs = newTabs;
    return record;
}

/**
 * Return a copy of `message` carrying the interruption marker in the harness namespace.
 *
 * The marker lives in {@link HARNESS_PROVIDER_NAMESPACE} for the same reason the synthetic marker does:
 * it is the only field of a `ModelMessage` that survives the loop → {@link envelopeMessage} → stored-row
 * round trip, so a reader of stored rows can still tell an interrupted reply apart. It rides the
 * **assistant** role, which is not a turn boundary, so no boundary reader (`isGenuineUserStart`, the
 * tail-retract predicate, window snapping) can observe it. Any existing `providerOptions` namespace is
 * preserved — a signed thinking signature or cache directive on the same message must not be dropped — so
 * this merges into the harness namespace rather than replacing the whole `providerOptions`.
 */
export function markInterruptedMessage(message: ModelMessage): ModelMessage {
    const existingOptions = message.providerOptions ?? {};
    const existingHarness = existingOptions[HARNESS_PROVIDER_NAMESPACE] ?? {};
    return {
        ...message,
        providerOptions: {
            ...existingOptions,
            [HARNESS_PROVIDER_NAMESPACE]: { ...existingHarness, [INTERRUPTED_MESSAGE_KEY]: true },
        },
    };
}

/** Whether a client abort cut off this message's production (see {@link markInterruptedMessage}); an absent key reads as not interrupted. */
export function isInterruptedMessage(message: ModelMessage): boolean {
    return message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE]?.[INTERRUPTED_MESSAGE_KEY] === true;
}

/**
 * Build a `user` message the LOOP synthesized rather than a human typing it — the nudge that
 * continues a reply the model truncated at its output-token limit, and the message that carries a
 * tool picture that the tool result cannot carry.
 *
 * It has to carry the `user` role because the wire format requires a user turn after a truncated
 * assistant message, but it is not user input, and the difference is load-bearing: a `user` message is
 * what OPENS a conversation turn, so an unmarked synthetic one reads as a spurious turn boundary —
 * splitting one turn into two for the view and, worse, giving a tail-turn removal a cut point in
 * the middle of a turn. Marking it is what lets {@link isSyntheticUserMessage} keep those readers honest.
 *
 * `content` takes prose or the parts of a user message, because a picture rides a file part and no
 * string can carry one. The marker is the same either way: what makes a message synthetic is who wrote
 * it, not what it holds.
 *
 * This one is loop MACHINERY and is not rendered: showing it would put words on screen nobody typed.
 * An embedder recording out-of-band work — an analysis run's outcome — wants
 * {@link syntheticRecordMessage} instead, which is equally non-turn-opening but IS displayed.
 */
export function syntheticUserMessage(content: UserContent): ModelMessage {
    return {
        role: "user",
        content,
        providerOptions: { [HARNESS_PROVIDER_NAMESPACE]: { [SYNTHETIC_MESSAGE_KEY]: true } },
    };
}

/**
 * Build a record of out-of-band work for an embedder to append between turns — an analysis run's
 * outcome, which the model should read on its next turn but which nobody said.
 *
 * Synthetic in every sense that matters to a turn-boundary reader ({@link isSyntheticUserMessage} is
 * true of it), so it cannot split a turn for the view nor hand a tail retraction a mid-turn
 * cut point. It differs from {@link syntheticUserMessage} in exactly one respect, and it is the
 * decisive one: this is a fact the reader is entitled to see, so the display reconstruction emits it
 * — as a `system` message, which is what it is — rather than dropping it as loop machinery.
 *
 * A host MUST build these here rather than assembling the `providerOptions` markers itself: the keys
 * and namespace are shared with the turn-boundary and display predicates, and a hand-rolled copy
 * would fork them silently — the message would store fine and then be read as a genuine turn start,
 * or be dropped from the transcript with no indication why.
 */
export function syntheticRecordMessage(text: string): ModelMessage {
    return {
        role: "user",
        content: text,
        providerOptions: { [HARNESS_PROVIDER_NAMESPACE]: { [SYNTHETIC_MESSAGE_KEY]: true, [SYNTHETIC_RECORD_KEY]: true } },
    };
}

/** Whether the loop or the host synthesized this message (see {@link syntheticUserMessage}) rather than a human sending it. */
export function isSyntheticUserMessage(message: ModelMessage): boolean {
    return message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE]?.[SYNTHETIC_MESSAGE_KEY] === true;
}

/** Whether this is a host-appended record of out-of-band work (see {@link syntheticRecordMessage}) — synthetic, but displayed. */
export function isSyntheticRecordMessage(message: ModelMessage): boolean {
    return message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE]?.[SYNTHETIC_RECORD_KEY] === true;
}

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that marks the first row of a turn. It holds the origin of the turn. */
export const TURN_START_KEY = "turnStart";

const TURN_ORIGINS = ["user", "notification"] as const;

/** What started a turn: a message of a person, or an item of the inbox. */
export type TurnOrigin = (typeof TURN_ORIGINS)[number];

/** A copy of `message` that opens a turn of `origin`. The marker keeps each other namespace and key. */
export function withTurnStart(message: ModelMessage, origin: TurnOrigin): ModelMessage {
    const existingOptions = message.providerOptions ?? {};
    return {
        ...message,
        providerOptions: { ...existingOptions, [HARNESS_PROVIDER_NAMESPACE]: { ...existingOptions[HARNESS_PROVIDER_NAMESPACE], [TURN_START_KEY]: origin } },
    };
}

/**
 * The origin of the turn that `message` opens, or `undefined` for a row that carries no turn-start marker. An origin
 * that this build does not know still opens a turn, because the stored column of the boundary reads holds it too.
 */
export function turnStartOf(message: ModelMessage): string | undefined {
    const origin = message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE]?.[TURN_START_KEY];
    return typeof origin === "string" ? origin : undefined;
}

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the item of the inbox that a row renders: its kind, its id, and its display. */
export const INBOX_ITEM_KEY = "inboxItem";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds who sent a user message that a turn took after its opening. */
export const MESSAGE_AUTHOR_KEY = "author";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds typed references attached to a user message taken from the inbox. */
export const MESSAGE_REFERENCES_KEY = "references";

const InboxItemMarkerSchema = z.object({ kind: z.string(), id: z.string(), title: z.string(), detail: z.string().optional() });

/** The item of the inbox that a row renders, with the display descriptor of its kind. */
export type InboxItemMarker = z.infer<typeof InboxItemMarkerSchema>;

/**
 * The message of one item of the inbox. A message of a person is a genuine user message with its author. Each other
 * item is a synthetic user message, thus it opens no turn unless it carries the turn-start marker.
 */
export function inboxItemMessage(item: {
    readonly marker: InboxItemMarker;
    readonly text: string;
    readonly synthetic: boolean;
    readonly author?: string;
    readonly references?: readonly AttachedReference[];
}): ModelMessage {
    const marker: Record<string, JSONValue> = { kind: item.marker.kind, id: item.marker.id, title: item.marker.title };
    if (item.marker.detail !== undefined) marker.detail = item.marker.detail;
    const harness: Record<string, JSONValue> = { [INBOX_ITEM_KEY]: marker };
    if (item.synthetic) harness[SYNTHETIC_MESSAGE_KEY] = true;
    if (item.author !== undefined) harness[MESSAGE_AUTHOR_KEY] = item.author;
    if (item.references !== undefined && item.references.length > 0) harness[MESSAGE_REFERENCES_KEY] = structuredClone([...item.references]);
    return { role: "user", content: item.text, providerOptions: { [HARNESS_PROVIDER_NAMESPACE]: harness } };
}

/** The item of the inbox that `message` renders, or `undefined` for a row of no item. */
export function inboxItemOf(message: ModelMessage): InboxItemMarker | undefined {
    const parsed = InboxItemMarkerSchema.safeParse(message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE]?.[INBOX_ITEM_KEY]);
    return parsed.success ? parsed.data : undefined;
}

/** Who sent a user message that a turn took after its opening, or `undefined` when the message names nobody. */
export function messageAuthorOf(message: ModelMessage): string | undefined {
    const author = message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE]?.[MESSAGE_AUTHOR_KEY];
    return typeof author === "string" ? author : undefined;
}

/** Typed references attached to a user message taken from the inbox, or `undefined` when absent. */
export function messageReferencesOf(message: ModelMessage): AttachedReference[] | undefined {
    const raw = message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE]?.[MESSAGE_REFERENCES_KEY];
    if (raw === undefined) return undefined;
    const parsed = AttachedReferencesSchema.safeParse(raw);
    return parsed.success && parsed.data.length > 0 ? parsed.data : undefined;
}

/**
 * The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the compaction id on each message of an exchange, which the view
 * rule skips. Only an older harness wrote an exchange.
 */
export const COMPACTION_EXCHANGE_KEY = "compactionExchange";

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the figures of a compaction marker, which the view rule reads. */
export const COMPACTION_MARKER_KEY = "compactionMarker";

const COMPACTION_TRIGGERS = ["turn-start", "mid-turn"] as const;

/** Where a compaction started: before the user message of a turn, or before a later request. */
export type CompactionTrigger = (typeof COMPACTION_TRIGGERS)[number];

// A row from before the trigger has none.
const compactionFigures = { id: z.string(), tokensBefore: z.number(), durationMs: z.number(), trigger: z.enum(COMPACTION_TRIGGERS).optional() };

// An older harness wrote `summary` and `drop`. This harness writes `observation`.
const CompactionMarkerSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("observation"), ...compactionFigures }),
    z.object({ kind: z.literal("summary"), ...compactionFigures }),
    z.object({ kind: z.literal("drop"), ...compactionFigures, keptTurns: z.number() }),
]);

export type CompactionMarker = z.infer<typeof CompactionMarkerSchema>;

/** The {@link HARNESS_PROVIDER_NAMESPACE} key that holds the input tokens that the provider reported for the request of an assistant message. */
export const REQUEST_INPUT_TOKENS_KEY = "requestInputTokens";

/** A copy of `message` whose harness namespace holds the input tokens of its request. The mark keeps each other namespace. */
export function withRequestInputTokens(message: AssistantModelMessage, tokens: number): AssistantModelMessage {
    const existingOptions = message.providerOptions ?? {};
    return {
        ...message,
        providerOptions: {
            ...existingOptions,
            [HARNESS_PROVIDER_NAMESPACE]: { ...existingOptions[HARNESS_PROVIDER_NAMESPACE], [REQUEST_INPUT_TOKENS_KEY]: tokens },
        },
    };
}

/** The input tokens of the request of an assistant message, or `undefined` when the provider reported none. */
export function requestInputTokensOf(message: ModelMessage): number | undefined {
    if (message.role !== "assistant") return undefined;
    const tokens = message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE]?.[REQUEST_INPUT_TOKENS_KEY];
    return typeof tokens === "number" && Number.isFinite(tokens) ? tokens : undefined;
}

export function compactionExchangeOf(message: ModelMessage): string | undefined {
    const id = message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE]?.[COMPACTION_EXCHANGE_KEY];
    return typeof id === "string" ? id : undefined;
}

// A marker is synthetic, thus it opens no turn. It is no host record, because its divider shows it.
function compactionMarkerMessage(text: string, marker: CompactionMarker): ModelMessage {
    return {
        role: "user",
        content: text,
        providerOptions: { [HARNESS_PROVIDER_NAMESPACE]: { [SYNTHETIC_MESSAGE_KEY]: true, [COMPACTION_MARKER_KEY]: marker } },
    };
}

const OBSERVATION_LOG_HEADER = "[Observation Log]\n";

/** The marker of a pass: the header, then the full observation log of the thread. */
export function observationMarkerMessage(log: string, marker: Extract<CompactionMarker, { kind: "observation" }>): ModelMessage {
    return compactionMarkerMessage(`${OBSERVATION_LOG_HEADER}${log}`, marker);
}

/**
 * The log that a marker carries into the next pass: the log of an observation marker, or the whole text of a summary
 * marker of an older harness. Each other message gives `undefined`.
 */
export function markerLogOf(message: ModelMessage): string | undefined {
    const kind = compactionMarkerOf(message)?.kind;
    if ((kind !== "observation" && kind !== "summary") || typeof message.content !== "string") return undefined;
    return kind === "observation" && message.content.startsWith(OBSERVATION_LOG_HEADER)
        ? message.content.slice(OBSERVATION_LOG_HEADER.length)
        : message.content;
}

export function compactionMarkerOf(message: ModelMessage): CompactionMarker | undefined {
    const value = message.providerOptions?.[HARNESS_PROVIDER_NAMESPACE]?.[COMPACTION_MARKER_KEY];
    if (value === undefined) return undefined;
    const parsed = CompactionMarkerSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
}

type LegacyContent = string | Array<Record<string, unknown>>;

export type LegacyMessageRow = {
    readonly threadId: string;
    readonly seq: number;
    readonly role: string;
    readonly content: LegacyContent;
};

function providerOptionsFromLegacy(block: Record<string, unknown>): ProviderOptions | undefined {
    // A block may carry both a signed thinking signature and cache_control;
    // both are required for valid continuation, so both must survive.
    const anthropic: Record<string, JSONValue> = {};
    if (typeof block.signature === "string") anthropic.signature = block.signature;
    const cacheControl = block.cache_control;
    if (cacheControl !== null && isJSONValue(cacheControl) && parseUnknownRecord(cacheControl) !== undefined) {
        anthropic.cacheControl = cacheControl;
    }
    return Object.keys(anthropic).length > 0 ? { anthropic } : undefined;
}

export function legacyAnthropicToModelMessage(row: LegacyMessageRow): ModelMessage {
    const content = row.content;
    if (row.role === "user") {
        if (typeof content === "string") return { role: "user", content };
        const toolResults = content.filter((block) => block.type === "tool_result");
        if (toolResults.length > 0) {
            // An AI SDK tool message carries only tool-result parts; a legacy row
            // mixing tool_result with other blocks cannot become one message and
            // must fail the row rather than drop the extra blocks.
            if (toolResults.length !== content.length) {
                throw new Error(`Legacy user row ${row.threadId}/${row.seq} mixes tool_result with other content blocks and cannot be represented losslessly`);
            }
            return {
                role: "tool",
                content: toolResults.map((block) => {
                    const toolCallId = block.tool_use_id;
                    if (typeof toolCallId !== "string") throw new Error(`Legacy tool_result row ${row.threadId}/${row.seq} is missing tool_use_id`);
                    const raw = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? null);
                    return {
                        type: "tool-result",
                        toolCallId,
                        toolName: typeof block.name === "string" ? block.name : "legacy_tool",
                        output: block.is_error === true ? { type: "error-text", value: raw } : { type: "text", value: raw },
                    };
                }),
            };
        }
        const unrepresentable = content.find((block) => !(block.type === "text" && typeof block.text === "string"));
        if (unrepresentable !== undefined) {
            throw new Error(
                `Legacy user row ${row.threadId}/${row.seq} contains unrepresentable block type "${textOf(unrepresentable.type)}"; failing rather than writing a lossy envelope`,
            );
        }
        const userContent = content.map((block) => ({ type: "text" as const, text: textOf(block.text), providerOptions: providerOptionsFromLegacy(block) }));
        return {
            role: "user",
            content: userContent,
        };
    }

    if (row.role === "assistant") {
        if (typeof content === "string") return { role: "assistant", content };
        const assistantContent: Extract<ModelMessage, { role: "assistant" }>["content"] = [];
        for (const block of content) {
            if (block.type === "text" && typeof block.text === "string") {
                assistantContent.push({ type: "text" as const, text: block.text, providerOptions: providerOptionsFromLegacy(block) });
                continue;
            }
            if (block.type === "thinking" && typeof block.thinking === "string") {
                assistantContent.push({ type: "reasoning" as const, text: block.thinking, providerOptions: providerOptionsFromLegacy(block) });
                continue;
            }
            if (block.type === "tool_use") {
                if (typeof block.id !== "string" || typeof block.name !== "string") {
                    throw new Error(`Legacy tool_use row ${row.threadId}/${row.seq} is missing id/name`);
                }
                assistantContent.push({
                    type: "tool-call" as const,
                    toolCallId: block.id,
                    toolName: block.name,
                    input: block.input ?? {},
                    providerOptions: providerOptionsFromLegacy(block),
                });
                continue;
            }
            // Any other block (e.g. redacted_thinking) may carry signed provider
            // data required for continuation; fail the row instead of dropping it.
            throw new Error(
                `Legacy assistant row ${row.threadId}/${row.seq} contains unrepresentable block type "${textOf(block.type)}"; failing rather than writing a lossy envelope`,
            );
        }
        return {
            role: "assistant",
            content: assistantContent,
        };
    }

    if (row.role === "system") {
        if (typeof content !== "string") throw new Error(`Legacy system row ${row.threadId}/${row.seq} must contain string content`);
        return { role: "system", content };
    }

    throw new Error(`Unsupported legacy message role at ${row.threadId}/${row.seq}: ${row.role}`);
}
