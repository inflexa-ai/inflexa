/**
 * The authoring tool surface over the draft operations.
 *
 * The factory takes a session-state gateway, and it holds no draft. Each tool reads the thread id from the
 * scope of the call, loads the state of that thread, applies the pure operation, and persists the new
 * document. Thus two threads never share one draft, and a landed document outlives a host restart.
 *
 * Each tool maps its flat input onto a core operation, and it applies the pure operation. A landed
 * document persists before the tool reports `applied: true`. A refused operation returns typed data in the
 * ok channel, and the error channel stays for an unexpected failure.
 *
 * A call with no report thread in its scope, a thread with no stored state, and a gateway fault each
 * refuse as typed data too. That refusal sits beside the core refusal, and it names the absent thread
 * scope or the absent state.
 *
 * The primitive admits a flat object input only. Thus a destination is four optional fields, and not a
 * nested union. A conflict between the flat fields refuses before the core runs.
 *
 * Inside a turn, a mutation stores its result for the thread, the turn, and the call, in the
 * transaction of the document and under the lock of the row. A rerun of the call after the landing, before the
 * checkpoint of its step, gives the stored result. Thus a rerun of `add_block` does not refuse its own block id, and a
 * rerun of `remove_block` does not refuse its own removed target.
 *
 * A script is no such call: its second run reads the draft that its first run changed, and it can take another path. Thus
 * each run of a script claims the session (`refuseSecondRunOf`), and the changes of a script join the row of its claim. A
 * script whose earlier run changed the session does not run again, and a run that lost the claim changes nothing more.
 */

import { err, ok, type Result } from "neverthrow";
import { basename } from "node:path";
import { z } from "zod";

import type { AgentSession } from "../../auth/types.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import type { AlsoWrite, TransactionQuerier } from "../../lib/db-result.js";
import type { Logger } from "../../lib/logger.js";
import { capCodePoints, DETAIL_NEEDLE_MAX_LENGTH } from "../../loop/tool-detail.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { bindSessionEmit, type ProvenanceSeam, type SessionProvenanceEvent } from "../../provenance/seam.js";
import type { ProvFact } from "../../provenance/event-map.js";
import type { ProvFactKeeper } from "../../provenance/recorder.js";
import { type CallOfTool, turnCallKey, turnCallOf } from "../../provenance/turn-call.js";
import { isSafeId } from "../../workspace/paths.js";
import {
    addBlock,
    changeBlock,
    locate,
    moveBlock,
    removeBlock,
    setTitle,
    type ChangeOperation,
    type DraftDestination,
    type DraftPlace,
    type DraftRefusal,
} from "../../report-model/draft-operations.js";
import { buildOutline, childOutline, readBlock, type OutlineEntry, type ReadableBlock } from "../../report-model/draft-read.js";
import type { ReportWarning } from "../../report-model/block-walk.js";
import { finishDraft, type FinishGap } from "../../report-model/draft-finish.js";
import { AuthoringBlockSchema } from "../../report-model/authoring-grammar.js";
import type { DraftBlock, DraftDocument } from "../../report-model/draft.js";
import type { ReportSnapshot } from "../../report-model/reference-resolver.js";
import type { AuthoringCall, DerivationRecord, RenderedView, ScriptChange } from "../../state/report-session-state.js";
import { defineTool, type Tool, type ToolContext, type ToolError } from "../define-tool.js";
import type { RefuseScript } from "../script/run-script.js";

/**
 * The block payload.
 *
 * The published JSON Schema carries the whole authoring grammar, because a tool is self-describing at
 * attach time and the schema is the only place where the model learns the shape of the eight block kinds.
 * A bare `z.unknown()` emits the empty schema, which tells the model nothing and leaves it to discover each
 * required field through one refusal at a time.
 *
 * The grammar is the authoring one, thus no artifact reference of the published schema carries a hash. The
 * pinned snapshot owns that value, and the land path stamps it from the path.
 *
 * The `z.unknown()` member keeps the runtime parse permissive. Thus a malformed payload still reaches
 * the core, which parses it with the draft grammar and refuses `malformed-block` as typed data in the ok
 * channel. A strict input schema would turn that designed refusal into a hard input-validation error from
 * the loop. A payload that carries a hash rides the same arm, and the stamp drops the value before the
 * parse.
 */
const blockPayload = z.union([AuthoringBlockSchema, z.unknown()]);

/**
 * A flat field that the model can leave out.
 *
 * Nullish, and not optional. A model that must choose one of four destination fields routinely sends
 * `null` for the three it does not use, and strict function calling requires every declared key to be
 * present. Under `.optional()` each of those nulls fails the input parse, and the block never lands.
 */
const absentable = <T extends z.ZodType>(schema: T): z.ZodOptional<z.ZodNullable<T>> => schema.nullish();

/** The meaning of each flat destination field. The add and the move share it. */
const DESTINATION_NOTES = {
    parentId: "The id of the section that holds the destination. Leave it out for the root. An anchor in `before` or `after` implies its parent.",
    place: "Put the block at the `start` or the `end` of the parent. The default is `end`. Give a place or an anchor, not both.",
    before: "The id of a sibling block. The block lands directly before it.",
    after: "The id of a sibling block. The block lands directly after it.",
} as const;

/** The flat destination fields. An anchor is `before` or `after`, and a place is `start` or `end`. */
const destinationFields = {
    parentId: absentable(z.string()).describe(DESTINATION_NOTES.parentId),
    place: absentable(z.enum(["start", "end"])).describe(DESTINATION_NOTES.place),
    before: absentable(z.string()).describe(DESTINATION_NOTES.before),
    after: absentable(z.string()).describe(DESTINATION_NOTES.after),
} as const;

/** The flat destination fields of the add, plus the payload of the new block. */
const addBlockInput = z.object({
    block: blockPayload,
    ...destinationFields,
});

/**
 * The change payload is a title for a section target, or a block for an atom target, and exactly one of
 * the two. Both fields are absentable, because a section retitle names no block. Zod 4 treats a bare
 * `z.unknown()` as a required key, thus an optional marker is what makes the retitle call representable.
 */
const changeBlockInput = z.object({
    targetId: z.string().describe("The id of the block to change, as the outline gives it."),
    title: absentable(z.string()).describe("The new title of a section target. Give a title or a block, not both."),
    block: blockPayload.optional().describe("The replacement of an atom target. Give a title or a block, not both."),
});

const removeBlockInput = z.object({
    targetId: z.string().describe("The id of the block to remove, as the outline gives it."),
});

const moveBlockInput = z.object({
    targetId: z.string().describe("The id of the block to move, as the outline gives it."),
    ...destinationFields,
});

const readOutlineInput = z.object({});

/** The read names its target with the same field name as each mutation, thus one id key serves them all. */
const readBlockInput = z.object({
    targetId: z.string().describe("The id of the block to read, as the outline gives it."),
});

const setTitleInput = z.object({
    title: z.string().min(1).describe("The title of the whole report."),
});

const finishDraftInput = z.object({});

export type AddBlockInput = z.infer<typeof addBlockInput>;
export type ChangeBlockInput = z.infer<typeof changeBlockInput>;
export type RemoveBlockInput = z.infer<typeof removeBlockInput>;
export type MoveBlockInput = z.infer<typeof moveBlockInput>;
export type ReadOutlineInput = z.infer<typeof readOutlineInput>;
export type ReadBlockInput = z.infer<typeof readBlockInput>;
export type SetTitleInput = z.infer<typeof setTitleInput>;
export type FinishDraftInput = z.infer<typeof finishDraftInput>;

/** One container that an operation changed, and the child order inside it after the operation. */
export type ChangedContainer = {
    /** The section that holds the children. It is absent when the container is the root. */
    parentId?: string;
    children: OutlineEntry[];
};

/**
 * The closed set of tool-layer refusal reasons.
 *
 * `no-thread-scope` means that the scope of the call names no report thread. `absent-state` means that no
 * report session exists for the thread, and it is permanent. `wrong-thread-type` means that the thread is
 * not a report thread, and it is permanent. `scope-analysis-mismatch` means that the scope names one
 * analysis and the thread belongs to another, and it is permanent. `stale-state` means that a concurrent
 * turn landed first, and the agent must read the state again. `state-unavailable` means that the gateway
 * cannot serve or store the state, and it is transient. The set is disjoint from the core
 * `DraftRefusalReason`, thus a reader tells a core refusal from a tool-layer refusal by the reason alone.
 */
export type SessionRefusalReason = "no-thread-scope" | "absent-state" | "wrong-thread-type" | "scope-analysis-mismatch" | "stale-state" | "state-unavailable";

/**
 * A refusal that the tool layer raises before the core runs.
 *
 * The core refuses a bad edit. This layer refuses a call that names no thread, a thread with no stored
 * state, or a gateway that cannot give the state. It sits beside the core `DraftRefusal`, and it never
 * widens the closed reason set of the core.
 */
export type SessionRefusal = {
    reason: SessionRefusalReason;
    detail: string;
};

/**
 * The result of a mutation tool. A refusal carries the typed reason, from the core or from the tool layer.
 *
 * A landing carries the child order of each container that it changed, and not the whole outline. A whole
 * outline costs the size of the draft on every landing, thus composing a report of n blocks would spend
 * n-squared outline entries of agent context to author it. Only the container that the operation touched
 * can surprise the agent: it chose the id, and the rest of the tree did not move. `read_outline` stays
 * the way to read the whole draft, and it costs one call when the agent wants one.
 *
 * A move across two containers reports both. An operation that changes no child order reports none.
 */
export type MutationResult = LandedResult | { applied: false; refusal: DraftRefusal | SessionRefusal };

/** The result of a mutation that landed its document. A call of a turn stores it, and a rerun of the call gives it again. */
export type LandedResult = { applied: true; changed: ChangedContainer[] };

/** Each kind of a draft block. The record type names each kind, thus a new kind fails the build here. */
const DRAFT_BLOCK_KINDS: Record<DraftBlock["kind"], true> = {
    section: true,
    text: true,
    claim: true,
    metric: true,
    table: true,
    chart: true,
    figure: true,
    citation: true,
};

type EventOfDraft = Extract<SessionProvenanceEvent, { type: "add-block" | "change-block" | "remove-block" | "move-block" | "set-title" }>;
/** An act with no model. The call names it at the emit, on the first run and on a rerun alike. */
type DraftAct = EventOfDraft extends infer Event ? (Event extends EventOfDraft ? Omit<Event, "by"> : never) : never;

const BLOCK_ACTS = { "add-block": "add", "change-block": "change", "remove-block": "remove", "move-block": "move" } as const;

/** The act as a fact of the provenance log. */
function factOf(act: DraftAct, call: CallOfTool): ProvFact {
    const ofCall = { ...turnCallOf(call), threadId: act.threadId };
    if (act.type === "set-title") return { type: "report_title_set", ...ofCall, title: act.title };
    return { type: "report_block", ...ofCall, act: BLOCK_ACTS[act.type], blockId: act.blockId, blockKind: act.blockKind };
}

/** The act as a line of the changes of a script. */
const lineOf = (act: DraftAct): string => (act.type === "set-title" ? act.type : `${act.type} ${act.blockId}`);

/** What a stored result carries beside the landing. The harness wrote each event, thus a check of the event type is enough. */
const StoredEventsSchema = z.object({
    events: z.array(z.custom<DraftAct>((value) => z.object({ type: z.string() }).safeParse(value).success)),
});

const LandedResultSchema: z.ZodType<LandedResult> = z.object({
    applied: z.literal(true),
    changed: z.array(
        z.object({
            parentId: z.string().optional(),
            children: z.array(
                z.object({
                    id: z.string(),
                    kind: z.custom<DraftBlock["kind"]>((value) => typeof value === "string" && Object.hasOwn(DRAFT_BLOCK_KINDS, value)),
                    depth: z.number(),
                    label: z.string(),
                }),
            ),
        }),
    ),
});

/** A refusal as a script reads it: the closed reason and the prose detail. */
const RefusalOutputSchema = z.object({ reason: z.string(), detail: z.string() });

const OutlineEntryOutputSchema = z.object({ id: z.string(), kind: z.string(), depth: z.number(), label: z.string() });

/** The result of an edit, as `run_script` shows it to a script. A refused edit lands nothing. */
const MutationOutputSchema = z.union([
    z.object({
        applied: z.literal(true),
        changed: z.array(z.object({ parentId: z.string().optional(), children: z.array(OutlineEntryOutputSchema) })),
    }),
    z.object({ applied: z.literal(false), refusal: RefusalOutputSchema }),
]);

const OutlineOutputSchema = z.union([z.object({ outline: z.array(OutlineEntryOutputSchema) }), z.object({ refused: RefusalOutputSchema })]);

const ReadBlockOutputSchema = z.union([
    z.object({ found: z.literal(true), block: z.record(z.string(), z.unknown()) }),
    z.object({ found: z.literal(false) }),
    z.object({ refused: RefusalOutputSchema }),
]);

/** The result of `read_outline`. A load that gives no state refuses instead of an outline. */
export type OutlineResult = { outline: OutlineEntry[] } | { refused: SessionRefusal };

/**
 * The result of `read_block`. An absent block is an expected outcome, thus it stays in the ok channel. A
 * load that gives no state refuses instead of a block.
 */
export type ReadBlockResult = { found: true; block: ReadableBlock } | { found: false } | { refused: SessionRefusal };

/**
 * The result of `finish_draft`. A pass gives no document, because the document grows with the report and the
 * preview and the record read it themselves.
 */
export type FinishToolResult =
    | { valid: true; warnings: ReportWarning[] }
    | { valid: false; gaps: FinishGap[]; warnings: ReportWarning[] }
    | { refused: SessionRefusal };

/** The state of one report thread: the document under composition, and the frozen snapshot. */
export type ReportSessionState = {
    readonly document: DraftDocument;
    readonly snapshot: ReportSnapshot;
};

/**
 * The concurrency token that a load hands out and a persist compares against. It is the prior document
 * that the load read, or `null` before the first document lands. The persist lands only when the row still
 * holds it, thus a concurrent turn that landed first turns the next persist into a conflict.
 */
export type SessionStateToken = DraftDocument | null;

/**
 * The outcome of a gateway load. `found` carries the state, the analysis that owns the thread, the
 * concurrency token, the charts that the looks showed, and the derivations of the session. `absent`, `wrong-type`, and `other-analysis` are permanent conditions, and `failed` is a transient fault that names
 * its cause.
 *
 * `seenCharts` holds the hash of the chart that the last look at each block showed. The record compares it with the
 * charts of the current draft.
 *
 * `derivations` is the ledger of the session, in the order that the records landed. The snapshot already
 * carries each derived path as a member, thus a tool that binds reads the snapshot. The records themselves
 * carry the chain, and the finish, the appendix, and the prune each read them.
 */
export type SessionStateLoad =
    | {
          outcome: "found";
          state: ReportSessionState;
          analysisId: string;
          token: SessionStateToken;
          seenCharts: Readonly<Record<string, string>>;
          renderedHash: string | null;
          derivations: readonly DerivationRecord[];
          /** The stored result of the call that the load names, when an earlier run of that call landed. */
          landed?: unknown;
      }
    | { outcome: "absent" }
    | { outcome: "wrong-type"; detail: string }
    | { outcome: "other-analysis"; detail: string }
    | { outcome: "failed"; detail: string };

/**
 * The outcome of a gateway persist. `conflict` means that a concurrent turn landed first. `replayed` means
 * that an earlier run of the call landed, and it carries the stored result of that run. `taken-over` means that
 * the script has no claim for this run, thus the persist wrote nothing.
 */
export type SessionStatePersist =
    | { outcome: "persisted" }
    | { outcome: "conflict" }
    | { outcome: "replayed"; landed: unknown }
    | { outcome: "taken-over" }
    | { outcome: "failed"; detail: string };

/**
 * The outcome of a gateway stamp. `stamped` wrote the marker. `absent` means that no row holds the thread.
 * `failed` is a transient store fault that names its cause. Each arm is plain data, thus a stamp never
 * throws for one of them.
 */
export type StampResult = { outcome: "stamped" } | { outcome: "absent" } | { outcome: "failed"; detail: string };

/**
 * The session-state gateway that the tools read and write.
 *
 * The tool layer is the one consumer, thus the interface lives here. The interface speaks a plain
 * discriminated value, not a `Result`, because the tools read the outcome as data. The runtime realizes
 * the gateway over the durable store. A load gives the state, a typed absence, or a typed failure. A
 * persist gives success, or a typed failure.
 */
export type ReportSessionStateGateway = {
    /** `session` reads the files of the analysis when the load pins the snapshot. With `callKey`, the found load carries what an earlier run of that call stored. */
    load(threadId: string, session: AgentSession, callKey?: string): Promise<SessionStateLoad>;
    /** A persist with a `call` stores the result of the call, or the changes of a script, in the transaction of the document. */
    persist(threadId: string, document: DraftDocument, expected: SessionStateToken, call?: AuthoringCall): Promise<SessionStatePersist>;
    /**
     * Gives the session to one run of a script, and gives the changes that the earlier runs of the call `key` landed. From then on, no
     * earlier run can change the session.
     */
    claimScript(
        threadId: string,
        key: string,
        run: string,
    ): Promise<{ outcome: "claimed"; changes: readonly string[] } | { outcome: "failed"; detail: string }>;
    /**
     * Save the view of a finished draft with the hash of that draft. A draft that changed after `expected` gives `conflict`. `also`
     * runs in the transaction of the save, and its `err` rolls the save back.
     */
    saveRenderedView(threadId: string, rendered: RenderedView, expected: SessionStateToken, also?: AlsoWrite): Promise<StampResult | { outcome: "conflict" }>;
    /** Stamp the hash of the chart that a look showed, for one block. */
    stampSeenChart(threadId: string, blockId: string, hash: string): Promise<StampResult>;
};

/**
 * The thread of a call, its analysis, the loaded state, the concurrency token that the persist compares
 * against, the charts that the looks showed, and the derivations of the session.
 */
export type OpenedThread = {
    readonly threadId: string;
    readonly analysisId: string;
    readonly state: ReportSessionState;
    readonly token: SessionStateToken;
    /** The hash of the chart that the last look at each block showed, keyed by the block id. */
    readonly seenCharts: Readonly<Record<string, string>>;
    /** The hash of the draft whose view a person reads, or `null` before the first preview. */
    readonly renderedHash: string | null;
    /** The derivations of the session, in the order that the records landed. */
    readonly derivations: readonly DerivationRecord[];
    /** The stored result of an earlier run of the call that the open names. */
    readonly landed?: unknown;
};

/**
 * Resolve the report thread of a call, and load its state through the gateway.
 *
 * The report thread and its analysis ride on the analysis scope. The thread id becomes one segment of a
 * session directory, thus the safe-id check sits here beside the shape check: a scope whose id carries a
 * separator or a traversal segment names no thread that a tool can write under.
 *
 * The stored analysis of the thread must match the scope. A mismatch reads one analysis's draft and writes
 * into another analysis's workspace, thus the resolution refuses it with a permanent reason that names the
 * two ids. A scope of a different kind, an unsafe id, an absent thread, a wrong thread type, and a gateway
 * fault each refuse as a typed `SessionRefusal` too.
 *
 * The authoring tools and the preview tool share this one resolution, thus the two surfaces accept the
 * same thread id and map a load outcome onto a refusal the same way.
 */
export async function openReportThread(
    gateway: ReportSessionStateGateway,
    session: AgentSession,
    callKey?: string,
): Promise<Result<OpenedThread, SessionRefusal>> {
    const { scope } = session;
    if (scope.kind !== "analysis" || scope.threadId === undefined || !isSafeId(scope.threadId)) {
        return err({ reason: "no-thread-scope", detail: "the scope of the call names no usable report thread id" });
    }
    const { threadId, analysisId } = scope;
    const loaded = await gateway.load(threadId, session, callKey);
    if (loaded.outcome === "absent") {
        return err({ reason: "absent-state", detail: `no report session exists for the thread ${threadId}, and this condition is permanent` });
    }
    if (loaded.outcome === "wrong-type") {
        return err({ reason: "wrong-thread-type", detail: `${loaded.detail}, and this condition is permanent` });
    }
    if (loaded.outcome === "other-analysis") {
        return err({ reason: "scope-analysis-mismatch", detail: loaded.detail });
    }
    if (loaded.outcome === "failed") {
        return err({ reason: "state-unavailable", detail: loaded.detail });
    }
    if (loaded.analysisId !== analysisId) {
        return err({
            reason: "scope-analysis-mismatch",
            detail: `the scope names the analysis ${analysisId}, but the thread ${threadId} belongs to the analysis ${loaded.analysisId}`,
        });
    }
    return ok({
        threadId,
        analysisId,
        state: loaded.state,
        token: loaded.token,
        seenCharts: loaded.seenCharts,
        renderedHash: loaded.renderedHash,
        derivations: loaded.derivations,
        landed: loaded.landed,
    });
}

/** The eight authoring tools. */
export type ReportAuthoringTools = {
    readonly add_block: Tool<AddBlockInput, MutationResult>;
    readonly change_block: Tool<ChangeBlockInput, MutationResult>;
    readonly remove_block: Tool<RemoveBlockInput, MutationResult>;
    readonly move_block: Tool<MoveBlockInput, MutationResult>;
    readonly set_title: Tool<SetTitleInput, MutationResult>;
    readonly read_outline: Tool<ReadOutlineInput, OutlineResult>;
    readonly read_block: Tool<ReadBlockInput, ReadBlockResult>;
    readonly finish_draft: Tool<FinishDraftInput, FinishToolResult>;
};

/** The flat fields that name a destination. Both `add_block` and `move_block` carry them. */
type DestinationInput = {
    parentId?: string | null;
    place?: "start" | "end" | null;
    before?: string | null;
    after?: string | null;
};

/** Read an absentable field. An explicit `null` and an omitted key both mean that the model gave no value. */
function given<T>(value: T | null | undefined): T | undefined {
    return value ?? undefined;
}

/**
 * Map the flat destination fields onto the core destination.
 *
 * Two anchors, or an anchor beside a place, name two places at one time. Thus the map refuses with
 * `conflicting-destination`, and the detail names the conflict. An anchor implies its own parent, thus a
 * place beside an anchor is a contradiction and not a refinement.
 *
 * The reason is not `unknown-target`, which means that no block holds a named id. A conflict is a fault in
 * the shape of the call, and the repair is to drop one field. An agent that reads `unknown-target` instead
 * goes back to the outline for a better id, finds the ids were already correct, and sends the same
 * conflicting pair again.
 */
function toDestination(input: DestinationInput): Result<DraftDestination, DraftRefusal> {
    const parentId = given(input.parentId);
    const place = given(input.place);
    const before = given(input.before);
    const after = given(input.after);
    if (before !== undefined && after !== undefined) {
        return err({ reason: "conflicting-destination", detail: "a destination names `before` or `after`, not both" });
    }
    const hasAnchor = before !== undefined || after !== undefined;
    if (hasAnchor && place !== undefined) {
        return err({ reason: "conflicting-destination", detail: "a destination names an anchor or a `place`, not both" });
    }
    let resolvedPlace: DraftPlace | undefined;
    if (before !== undefined) {
        resolvedPlace = { before };
    } else if (after !== undefined) {
        resolvedPlace = { after };
    } else {
        resolvedPlace = place;
    }
    return ok({ parentId, place: resolvedPlace });
}

/**
 * Map the flat change fields onto the core change operation.
 *
 * A change names a title or a block, and exactly one of the two. Neither field and both fields each name
 * an ambiguous change. Thus the map refuses with `payload-kind-mismatch`.
 */
function toChangeOperation(input: ChangeBlockInput): Result<ChangeOperation, DraftRefusal> {
    const title = given(input.title);
    const block = given(input.block);
    if (title !== undefined && block !== undefined) {
        return err({ reason: "payload-kind-mismatch", detail: "a change names a `title` or a `block`, not both" });
    }
    if (title !== undefined) {
        return ok({ targetId: input.targetId, title });
    }
    if (block !== undefined) {
        return ok({ targetId: input.targetId, block: decodeBlockPayload(block) });
    }
    return err({ reason: "payload-kind-mismatch", detail: "a change names a `title` or a `block`" });
}

/**
 * Give the block payload as the core expects it, and decode a double-encoded one.
 *
 * A model routinely sends a nested object as a `JSON.stringify` string. The loop repairs that at its own
 * input boundary, but only for a schema that rejects the string, and this payload accepts any value so
 * that a malformed block can come back as a typed refusal. Thus the decode happens here. A string that is
 * not JSON passes through as it is, and the core refuses it as a malformed block.
 */
function decodeBlockPayload(block: unknown): unknown {
    if (typeof block !== "string") {
        return block;
    }
    try {
        return parseJsonAs(block, z.json());
    } catch {
        return block;
    }
}

/** Read the `kind` of an untyped block payload, or `undefined` when the payload names none. */
function readKind(block: unknown): string | undefined {
    return readStringField(block, "kind");
}

/** Read the `id` of an untyped block payload, or `undefined` when the payload names none. */
function readId(block: unknown): string | undefined {
    return readStringField(block, "id");
}

/** Read one field of an untyped payload, or `undefined` when the payload is not an object. */
function fieldOf(value: unknown, field: string): unknown {
    return parseUnknownRecord(value)?.[field];
}

function readStringField(block: unknown, field: string): string | undefined {
    const value = fieldOf(block, field);
    return typeof value === "string" ? value : undefined;
}

/** The pinned path of an untyped reference payload, or `undefined` when it names none. */
function referencePath(reference: unknown): string | undefined {
    const path = readStringField(reference, "path");
    return path === undefined || path.length === 0 ? undefined : path;
}

/**
 * The artifact path that an untyped block payload binds, or `undefined` when the kind binds no path.
 *
 * Where a reference sits differs per kind, thus the walk reads the one field of each kind and never
 * searches the payload. A claim can hold a citation first, which names no path, thus the walk takes the
 * first binding that names one. A metric holds a scalar reference, and a derivation holds its own two
 * inputs, thus the first input names the derived value. A text block, a citation block, and a section
 * bind no artifact at all.
 *
 * The payload is model-authored and unvalidated here, thus each read is a guarded read and a wrong shape
 * gives `undefined`.
 */
function boundArtifactPath(kind: string, block: unknown): string | undefined {
    if (kind === "table" || kind === "chart" || kind === "figure") {
        return referencePath(fieldOf(block, "binding"));
    }
    if (kind === "claim") {
        const bindings = fieldOf(block, "bindings");
        if (!Array.isArray(bindings)) {
            return undefined;
        }
        for (const binding of bindings) {
            const path = referencePath(binding);
            if (path !== undefined) {
                return path;
            }
        }
        return undefined;
    }
    if (kind === "metric") {
        const value = fieldOf(block, "value");
        const direct = referencePath(value);
        if (direct !== undefined) {
            return direct;
        }
        const inputs = fieldOf(value, "inputs");
        return Array.isArray(inputs) ? referencePath(inputs[0]) : undefined;
    }
    return undefined;
}

/**
 * The subject that names one added block: the title of a section in quotes, or the file name of the
 * artifact that the block binds. A block that names neither gives no subject, and the kind stands alone.
 *
 * The title is model-authored text of no fixed length, thus the needle bound cuts it before the emit-site
 * cap can cut the quote that closes it. The file name is the base name alone, because the directory
 * segments of an analysis path repeat across every block and the file name is what tells two apart.
 */
function addedSubject(kind: string, block: unknown): string | undefined {
    if (kind === "section") {
        const title = readStringField(block, "title");
        return title === undefined || title.length === 0 ? undefined : `"${capCodePoints(title, DETAIL_NEEDLE_MAX_LENGTH)}"`;
    }
    const path = boundArtifactPath(kind, block);
    return path === undefined ? undefined : basename(path);
}

/**
 * The id of the section that holds a block, or `undefined` when the block sits at the root.
 *
 * The two cases are not distinguishable from the value alone, thus a caller that needs to tell "the root"
 * from "no such block" tests the block itself first.
 */
function holderIdOf(document: DraftDocument, blockId: string): string | undefined {
    return locate(document, blockId)?.parent?.id;
}

/**
 * The event of one block act, or no event when the document holds no block of that id.
 *
 * The kind rides beside the id, thus a reader of the record sees what the act touched and it needs no
 * document of its own. The kind comes out of the document that holds the block after the act: the next
 * document for a change and a move, and the previous one for a remove.
 *
 * A lookup of a landed operation always finds its block. The absent arm keeps the read total, and it drops
 * the event rather than state a kind that no block carries.
 */
function blockActOf(
    type: "change-block" | "remove-block" | "move-block",
    scope: { analysisId: string; threadId: string },
    document: DraftDocument,
    blockId: string,
): DraftAct[] {
    const kind = locate(document, blockId)?.block.kind;
    if (kind === undefined) {
        return [];
    }
    return [{ type, analysisId: scope.analysisId, threadId: scope.threadId, blockId, blockKind: kind }];
}

/** A block and each block under it, in document order. An id that the document does not hold gives none. */
function subtreeOf(document: DraftDocument, blockId: string): DraftBlock[] {
    const located = locate(document, blockId);
    const withChildren = (block: DraftBlock): DraftBlock[] => [block, ...(block.kind === "section" ? block.blocks.flatMap(withChildren) : [])];
    return located === undefined ? [] : withChildren(located.block);
}

/**
 * The event of each block that one add landed, in document order. A section lands with its children in one
 * call, and a reader of the record places each block by its own event.
 */
function addedActsOf(scope: { analysisId: string; threadId: string }, document: DraftDocument, blockId: string): DraftAct[] {
    return subtreeOf(document, blockId).map(({ id, kind }) => ({ type: "add-block", ...scope, blockId: id, blockKind: kind }));
}

/** Read the child order of one container out of a document. */
function containerIn(document: DraftDocument, parentId: string | undefined): ChangedContainer {
    if (parentId === undefined) {
        return { children: childOutline(document.sections, 0) };
    }
    const located = locate(document, parentId);
    // A parent id reaches here only from a landed operation, which already resolved it to a section. The
    // empty fall-back keeps the read total rather than asserting that.
    const children = located !== undefined && located.block.kind === "section" ? located.block.blocks : [];
    return { parentId, children: childOutline(children, located?.path.length ?? 0) };
}

/**
 * The optional deps of the authoring surface. The gateway is the one mandatory part, thus it stays a
 * parameter of its own and this bag holds what a composition can leave out.
 */
export type ReportAuthoringToolDeps = {
    /** The provenance seam; an unbound session emit emits nothing and each tool acts the same. */
    readonly provenance?: ProvenanceSeam;
    /** Absent on a host with no provenance log. */
    readonly provRecorder?: Pick<ProvFactKeeper, "recordIn">;
    /** Operational logging seam; omitted falls back to no-op. */
    readonly logger?: Logger;
};

/** The thread of a mutation, and its call. */
type OpenedMutation = OpenedThread & { readonly ctx: ToolContext };

/**
 * The error of a change by a run of a script that a later run of the same call replaced. Each call gets an object of its own, because
 * `withCallRecordOnFailure` puts the record of the call on it.
 */
export function scriptTakenOver(): ToolError {
    return {
        error: "The host started this script again, thus this run can change nothing more. Read the report, and make in a new call only what is not there",
        retryable: false,
    };
}

/** The run of the script that makes a call. Outside a workflow nothing runs again, and there is none. */
export function scriptRunOf({ turn, script }: Pick<ToolContext, "turn" | "script">): Pick<ScriptChange, "key" | "run"> | undefined {
    const key = script && turnCallKey({ turn, invocationId: script.callId });
    return script === undefined || key === undefined ? undefined : { key, run: script.run };
}

/**
 * Claims the session for a run of a script, and refuses the run when an earlier one changed the session: an edit of the report, or a
 * derived table. A second run would read that change as if it was there before the script, thus it can take another path and leave out an
 * edit with no error. An earlier run that still lives lost its claim, thus the list of the error has each change that it made.
 */
export function refuseSecondRunOf(gateway: ReportSessionStateGateway): RefuseScript {
    const unknown = (cause: string): ToolError => ({
        error:
            "The host cannot tell whether an earlier run of this script changed the report, thus the script did not run. " +
            `Read the report before you make the script again. The cause: ${cause}`,
        retryable: true,
    });
    return async (ctx, run) => {
        const key = turnCallKey(ctx);
        if (key === undefined) return undefined;
        const opened = await openReportThread(gateway, ctx.session);
        // Each other refusal means that the thread has no draft for this session, thus no run can change one.
        if (opened.isErr()) return opened.error.reason === "state-unavailable" ? unknown(opened.error.detail) : undefined;
        const claimed = await gateway.claimScript(opened.value.threadId, key, run);
        if (claimed.outcome === "failed") return unknown(claimed.detail);
        if (claimed.changes.length === 0) return undefined;
        const error =
            "An earlier run of this script gave no result, and the report session has what that run changed. Thus the script did not run again. " +
            `Read the report, and make in a new call only what is not there. The changes of that run: ${claimed.changes.join(", ")}`;
        return { error, retryable: false };
    };
}

/**
 * Make the eight authoring tools over a session-state gateway.
 *
 * Each tool reads the thread id from the scope of the call, and it loads the state of that thread through
 * the gateway. Thus one factory serves every thread, and two threads never share one draft. A mutation
 * persists the new document before it reports `applied: true`, thus a reported landing is never lost.
 *
 * A landed mutation emits one observation, and an add emits one for each block that it landed. The emit
 * sits after the persist, thus a refused operation and a failed persist each emit nothing.
 */
export function createReportAuthoringTools(gateway: ReportSessionStateGateway, deps: ReportAuthoringToolDeps = {}): ReportAuthoringTools {
    const observe = bindSessionEmit(deps.provenance, (deps.logger ?? createNoopLogger()).named("report-authoring"));

    const refuse = (refusal: DraftRefusal | SessionRefusal): MutationResult => ({ applied: false, refusal });

    /**
     * The stored result of an earlier run of the call.
     *
     * A crash between the persist and the emit of the earlier run loses its events, thus the rerun emits the stored
     * events again. A consumer can get an act two times, never zero times. The parse of the result drops the events,
     * thus the model reads the result alone.
     */
    const replayed = (landed: unknown, { by, session }: ToolContext): Result<MutationResult, ToolError> => {
        const parsed = LandedResultSchema.safeParse(landed);
        const stored = StoredEventsSchema.safeParse(landed);
        if (!parsed.success || !stored.success) {
            return ok(refuse({ reason: "state-unavailable", detail: "the stored result of an earlier run of this call does not parse" }));
        }
        for (const observed of stored.data.events) {
            observe({ ...observed, by }, session);
        }
        return ok(parsed.data);
    };

    /**
     * Resolve the thread of a mutation, and load its state with the stored result of an earlier run of the
     * call. A rerun of a landed edit gives that result, and it never reaches the core, which would refuse
     * the landing of its own earlier run.
     */
    const openMutation = async (ctx: ToolContext): Promise<{ readonly done: Result<MutationResult, ToolError> } | { readonly opened: OpenedMutation }> => {
        const opened = await openReportThread(gateway, ctx.session, ctx.script === undefined ? turnCallKey(ctx) : undefined);
        if (opened.isErr()) return { done: ok(refuse(opened.error)) };
        if (opened.value.landed !== undefined) return { done: replayed(opened.value.landed, ctx) };
        return { opened: { ...opened.value, ctx } };
    };

    /**
     * Persist a landing, and report the containers that the operation changed.
     *
     * `holders` names them by id, and it reads the previous document and the next document, because a
     * removed block has a holder only in the first and an added block has one only in the second. The child
     * order comes out of `next` in either case. A persist fault refuses with `state-unavailable`, thus the
     * tool reports `applied: true` only after the row holds the new document.
     *
     * The persist is a compare-and-swap against the token that the load read. A concurrent turn that landed
     * first turns the persist into a conflict, and the tool refuses with `stale-state`. Inside a turn,
     * the result lands in the transaction of the document, thus a rerun of the call gives it again.
     *
     * `events` gives the observations of the operation, and they emit after the persist landed. Thus one
     * site owns the rule, and a refusal, a conflict, and a persist fault each emit nothing. It reads the two
     * documents for the same reason that `holders` does: a removed block sits in the first alone, and an
     * added block sits in the second alone. A caller that cannot name the block of its own operation gives
     * no event. On a host with a log, each act of `logged` is a fact, in the transaction of the document.
     */
    const land = async (
        opened: OpenedMutation,
        result: Result<DraftDocument, DraftRefusal>,
        holders: (previous: DraftDocument, next: DraftDocument) => (string | undefined)[],
        events: (previous: DraftDocument, next: DraftDocument) => readonly DraftAct[],
        logged = events,
    ): Promise<Result<MutationResult, ToolError>> => {
        if (result.isErr()) {
            return ok(refuse(result.error));
        }
        const { ctx } = opened;
        const previous = opened.state.document;
        const next = result.value;
        // A move inside one container names the same holder two times.
        const unique = [...new Set(holders(previous, next))];
        const landed: LandedResult = { applied: true, changed: unique.map((parentId) => containerIn(next, parentId)) };
        const observed = events(previous, next);
        const { provRecorder } = deps;
        // A call that can have no fact throws here, before its act.
        const facts = provRecorder && logged(previous, next).map((act) => factOf(act, ctx));
        const also = facts && ((client: TransactionQuerier) => provRecorder.recordIn(client, facts));
        const script = scriptRunOf(ctx);
        const key = turnCallKey(ctx);
        const ofModel = key === undefined ? undefined : { key, result: { ...landed, events: observed }, also };
        const call = script === undefined ? ofModel : { ...script, changes: observed.map(lineOf), also };
        const persisted = await gateway.persist(opened.threadId, next, opened.token, call);
        if (persisted.outcome === "conflict") {
            return ok(refuse({ reason: "stale-state", detail: "another turn changed the report since this turn read it, thus read the state again" }));
        }
        if (persisted.outcome === "failed") {
            return ok(refuse({ reason: "state-unavailable", detail: persisted.detail }));
        }
        if (persisted.outcome === "replayed") {
            return replayed(persisted.landed, ctx);
        }
        if (persisted.outcome === "taken-over") {
            return err(scriptTakenOver());
        }
        for (const event of observed) {
            observe({ ...event, by: ctx.by }, ctx.session);
        }
        return ok(landed);
    };

    const add_block = defineTool({
        id: "add_block",
        description:
            "Add one block to the draft. The block can be a section that carries its child blocks, thus one call can add a whole section with its atoms. " +
            "The `block` schema gives the eight kinds and the fields of each one. " +
            "You choose the `id` of each block, and each id must be unique in the draft. " +
            "The validation covers the block and each block under it, and the whole payload lands or no part of it lands. " +
            "Name the destination with `parentId` and one of `place`, `before`, or `after`. " +
            "The root admits a section only, and an atom needs a section as its parent. " +
            "A reference names the path of a pinned artifact, and the session stamps the hash from the pinned evidence.",
        inputSchema: addBlockInput,
        outputSchema: MutationOutputSchema,
        view: "none",
        describeCall: (input): string => {
            const block = decodeBlockPayload(input.block);
            const kind = readKind(block);
            if (kind === undefined) {
                return "add a block";
            }
            const subject = addedSubject(kind, block);
            return subject === undefined ? `add ${kind}` : `add ${kind} ${subject}`;
        },
        execute: async (input, ctx): Promise<Result<MutationResult, ToolError>> => {
            const block = decodeBlockPayload(input.block);
            const addedId = readId(block);
            const opening = await openMutation(ctx);
            if ("done" in opening) {
                return opening.done;
            }
            const { opened } = opening;
            const { threadId, analysisId, state } = opened;
            const destination = toDestination(input);
            if (destination.isErr()) {
                return ok(refuse(destination.error));
            }
            return land(
                opened,
                addBlock(state.document, { block, destination: destination.value }, state.snapshot),
                (_previous, next) => [addedId === undefined ? undefined : holderIdOf(next, addedId)],
                // The grammar requires an id on the payload, thus a landed add always names one. A
                // payload with no id reaches the core, which refuses it, and no event is due.
                (_previous, next) => (addedId === undefined ? [] : addedActsOf({ analysisId, threadId }, next, addedId)),
            );
        },
    });

    const change_block = defineTool({
        id: "change_block",
        description:
            "Change one block by its id: a `title` retitles a section, or a `block` replaces an atom, and never both. " +
            "The change keeps the id of the target, thus the `id` of the payload does not matter. A kind change is permitted. " +
            "A reference names the path of a pinned artifact, and the session stamps the hash from the pinned evidence.",
        inputSchema: changeBlockInput,
        outputSchema: MutationOutputSchema,
        view: "none",
        describeCall: (input): string => `change ${input.targetId}`,
        execute: async (input, ctx): Promise<Result<MutationResult, ToolError>> => {
            const opening = await openMutation(ctx);
            if ("done" in opening) {
                return opening.done;
            }
            const { opened } = opening;
            const { threadId, analysisId, state } = opened;
            const operation = toChangeOperation(input);
            if (operation.isErr()) {
                return ok(refuse(operation.error));
            }
            return land(
                opened,
                changeBlock(state.document, operation.value, state.snapshot),
                (_previous, next) => [holderIdOf(next, input.targetId)],
                // A change is permitted to change the kind, thus the event states the kind that the
                // document holds after the act.
                (_previous, next) => blockActOf("change-block", { analysisId, threadId }, next, input.targetId),
            );
        },
    });

    const remove_block = defineTool({
        id: "remove_block",
        description: "Remove one block by its id. A removed section takes its whole subtree with it, and the id is free for a later add.",
        inputSchema: removeBlockInput,
        outputSchema: MutationOutputSchema,
        view: "none",
        describeCall: (input): string => `remove ${input.targetId}`,
        execute: async (input, ctx): Promise<Result<MutationResult, ToolError>> => {
            const opening = await openMutation(ctx);
            if ("done" in opening) {
                return opening.done;
            }
            const { opened } = opening;
            const { threadId, analysisId, state } = opened;
            return land(
                opened,
                removeBlock(state.document, { targetId: input.targetId }, state.snapshot),
                (previous) => [holderIdOf(previous, input.targetId)],
                // The next document holds no removed block, thus the event states the kind that the
                // previous one carried.
                (previous) => blockActOf("remove-block", { analysisId, threadId }, previous, input.targetId),
                // The log has an entry for each block that went away, thus no reader needs the draft to know them.
                (previous) =>
                    subtreeOf(previous, input.targetId).map(({ id, kind }) => ({
                        type: "remove-block",
                        analysisId,
                        threadId,
                        blockId: id,
                        blockKind: kind,
                    })),
            );
        },
    });

    const move_block = defineTool({
        id: "move_block",
        description:
            "Move one block by its id to a new destination. Name the destination with `parentId` and one of `place`, `before`, or `after`. " +
            "A section cannot move into its own subtree.",
        inputSchema: moveBlockInput,
        outputSchema: MutationOutputSchema,
        view: "none",
        describeCall: (input): string => `move ${input.targetId}`,
        execute: async (input, ctx): Promise<Result<MutationResult, ToolError>> => {
            const opening = await openMutation(ctx);
            if ("done" in opening) {
                return opening.done;
            }
            const { opened } = opening;
            const { threadId, analysisId, state } = opened;
            const destination = toDestination(input);
            if (destination.isErr()) {
                return ok(refuse(destination.error));
            }
            return land(
                opened,
                moveBlock(state.document, { targetId: input.targetId, destination: destination.value }, state.snapshot),
                (previous, next) => [holderIdOf(previous, input.targetId), holderIdOf(next, input.targetId)],
                (_previous, next) => blockActOf("move-block", { analysisId, threadId }, next, input.targetId),
            );
        },
    });

    const set_title = defineTool({
        id: "set_title",
        description: "Set the title of the whole report, not the title of a section. A draft starts with no title, and a document needs one.",
        inputSchema: setTitleInput,
        outputSchema: MutationOutputSchema,
        view: "none",
        describeCall: (input): string => `title the report ${input.title}`,
        // The title sits on the document, thus no container changes its child order.
        execute: async (input, ctx): Promise<Result<MutationResult, ToolError>> => {
            const opening = await openMutation(ctx);
            if ("done" in opening) {
                return opening.done;
            }
            const { opened } = opening;
            const { threadId, analysisId, state } = opened;
            return land(
                opened,
                ok(setTitle(state.document, input.title)),
                () => [],
                () => [
                    {
                        type: "set-title",
                        analysisId,
                        threadId,
                        title: input.title,
                    },
                ],
            );
        },
    });

    const read_outline = defineTool({
        id: "read_outline",
        concurrent: true,
        description:
            "Read the outline of the draft. Each entry gives the id, the kind, the nesting depth, and a short label. " +
            "A label that ends with the character … is clipped. Use the outline as the primary view of the draft, " +
            "and read one block when the label is not enough.",
        inputSchema: readOutlineInput,
        outputSchema: OutlineOutputSchema,
        view: "none",
        // The input carries no field, thus a hook can only restate the name of the tool.
        describeCall: "none",
        execute: async (_input, ctx): Promise<Result<OutlineResult, ToolError>> => {
            const opened = await openReportThread(gateway, ctx.session);
            if (opened.isErr()) {
                return ok({ refused: opened.error });
            }
            return ok({ outline: buildOutline(opened.value.state.document) });
        },
    });

    const read_block = defineTool({
        id: "read_block",
        concurrent: true,
        description:
            "Read one block by its id. An atom gives the full block with its bindings. A binding gives its path and no hash, " +
            "because the session owns the hash. A section gives its title and the id of each child, " +
            "because the outline already names every block under it. Use it when the outline label is not enough.",
        inputSchema: readBlockInput,
        outputSchema: ReadBlockOutputSchema,
        view: "none",
        describeCall: (input): string => `read ${input.targetId}`,
        execute: async (input, ctx): Promise<Result<ReadBlockResult, ToolError>> => {
            const opened = await openReportThread(gateway, ctx.session);
            if (opened.isErr()) {
                return ok({ refused: opened.error });
            }
            return readBlock(opened.value.state.document, input.targetId).match<Result<ReadBlockResult, ToolError>>(
                (block) => ok(block !== undefined ? { found: true, block } : { found: false }),
                (refused) =>
                    err({
                        error: `the stored block ${refused.id} does not match the authoring grammar, thus it cannot be read`,
                        retryable: false,
                        cause: refused.cause,
                    }),
            );
        },
    });

    const finish_draft = defineTool({
        id: "finish_draft",
        description:
            "Finish the draft. The result gives each completeness gap, or a pass, and each advisory warning. " +
            "A pass gives back no document. " +
            "preview_report and record_report_version run the same check before they act, thus a finish directly before one of them does that check a second time. " +
            "Use it to make sure that the draft passes the whole document schema, the id rule, and the structural tier.",
        inputSchema: finishDraftInput,
        view: "none",
        // The input carries no field, thus a hook can only restate the name of the tool.
        describeCall: "none",
        execute: async (_input, ctx): Promise<Result<FinishToolResult, ToolError>> => {
            const opened = await openReportThread(gateway, ctx.session);
            if (opened.isErr()) {
                return ok({ refused: opened.error });
            }
            const finished = finishDraft(opened.value.state.document, opened.value.state.snapshot, opened.value.derivations);
            return ok(finished.valid ? { valid: true, warnings: finished.warnings } : finished);
        },
    });

    return {
        add_block,
        change_block,
        remove_block,
        move_block,
        set_title,
        read_outline,
        read_block,
        finish_draft,
    };
}
