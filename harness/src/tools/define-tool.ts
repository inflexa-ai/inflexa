/**
 * The harness tool primitive.
 *
 * `defineTool` packages a `Tool` and emits its AI SDK input schema
 * from the Zod `inputSchema` via Zod 4's native `z.toJSONSchema()`. It is
 * dependency-agnostic (see the harness-durable-runtime spec): a pure tool is a module-scope
 * `defineTool(...)`; a dependency-bearing tool is a factory closure that
 * captures its deps and calls `defineTool`.
 *
 * `ToolContext` carries only request-scoped values every tool may need
 * (`invocationId`, `session`, `signal`, `emit`, `ask`, `turnUsage`) — no pool, no sandbox, no
 * logger. The error contract: an expected
 * outcome ("not found", "no results") stays in the ok channel as a data
 * variant (`ok({ found: false })`); an unexpected failure is an `err(ToolError)`
 * or a throw. The tool adapter of the loop (`loop/tool-adapter.ts`) maps both
 * `err` and a thrown error to one error result.
 *
 * Each call runs as one durable step inside a workflow. Thus a tool body must be
 * safe to run again from its start, and its result must carry each fact that a
 * caller reads later.
 */

import type { AnsweredBy } from "../provenance/answered-by.js";
import type { ModelMessage } from "ai";
import type { Result } from "neverthrow";
import { z } from "zod";

import type { AgentSession } from "../auth/types.js";
import type { CallLock } from "../loop/call-lock.js";
import type { AgentRunUsage } from "../loop/metrics.js";
import type { EmitFn } from "../loop/types.js";
import type { ChildPromotion } from "../background/promote.js";
import type { AskRequest } from "./approval/contract.js";
import type { ToolCallView } from "./tool-view.js";

export type { EmitFn } from "../loop/types.js";

/**
 * The error channel of a tool's `Result`. `error` is the message surfaced to
 * the model in the `is_error` `tool_result`; `retryable` tells it whether
 * re-issuing the call could plausibly succeed; `cause` keeps the underlying
 * value for classification if the error is later rethrown. A tool rarely
 * builds one by hand — most failures stay thrown and the loop's backstop
 * derives the same shape via `classifyProviderError`.
 */
export type ToolError = {
    readonly error: string;
    readonly retryable: boolean;
    readonly cause?: unknown;
};

/** Runtime guard — does a `Result`'s error value carry the `ToolError` shape? */
export function isToolError(value: unknown): value is ToolError {
    return (
        typeof value === "object" &&
        value !== null &&
        "error" in value &&
        typeof value.error === "string" &&
        "retryable" in value &&
        typeof value.retryable === "boolean"
    );
}

/**
 * One picture that a tool ok value carries beside its JSON data. `base64` holds
 * the bytes, and `mediaType` names the IANA type, for example "image/png". The
 * loop splits each picture out of the JSON text, and it rides the tool result as
 * an image content block. Thus the model sees the picture, and the JSON text
 * holds no bytes. `label` goes to the model as a text before the picture, thus a tool of many pictures names each one.
 */
export type ToolResultImage = {
    readonly base64: string;
    readonly mediaType: string;
    readonly label?: string | undefined;
};

/** The largest image that a model provider takes, in raw bytes: 5 MB of base64 text. */
export const MODEL_IMAGE_BYTE_LIMIT = 3_750_000;

/**
 * The reserved key that carries the pictures on a tool ok value. It is a symbol,
 * thus it never collides with a data field. `JSON.stringify` also omits a symbol
 * key, thus the bytes never reach the JSON text by accident.
 */
export const toolResultImageKey: unique symbol = Symbol("toolResultImage");

/** A tool ok value that can carry one picture or an ordered list of them under the reserved key. */
export type WithToolResultImage<T> = T & { readonly [toolResultImageKey]?: ToolResultImage | readonly ToolResultImage[] };

/**
 * Attach one picture to a tool ok value. The value keeps its own fields, and the
 * picture rides under the reserved key. The loop reads the key, and it moves the
 * bytes into an image content block on the tool result.
 */
export function withToolResultImage<T extends object>(value: T, image: ToolResultImage): WithToolResultImage<T> {
    return { ...value, [toolResultImageKey]: image };
}

/**
 * Attach an ordered list of pictures to a tool ok value. The order is the order
 * that the model reads, and the loop keeps it on the wire. A tool that slices a
 * page attaches the slices in document order.
 */
export function withToolResultImages<T extends object>(value: T, images: readonly ToolResultImage[]): WithToolResultImage<T> {
    return { ...value, [toolResultImageKey]: images };
}

/** Does one entry under the reserved key carry the picture shape? */
function isToolResultImage(entry: unknown): entry is ToolResultImage {
    if (typeof entry !== "object" || entry === null) return false;
    return "base64" in entry && typeof entry.base64 === "string" && "mediaType" in entry && typeof entry.mediaType === "string";
}

/**
 * Read the pictures that a tool ok value carries, in order. A value with none
 * gives the empty list. The one-picture shape reads as a list of one, thus a
 * tool that attaches one picture and a tool that attaches a list meet the loop
 * in the same shape.
 */
export function readToolResultImages(value: unknown): ToolResultImage[] {
    if (typeof value !== "object" || value === null) return [];
    const carried = toolResultImageKey in value ? value[toolResultImageKey] : undefined;
    const entries = Array.isArray(carried) ? carried : [carried];
    return entries.filter(isToolResultImage);
}

/**
 * The reserved key that carries the call record on a tool ok value.
 *
 * A call record is what a call leaves for process-local state, for example the
 * lineage collector of a sandbox step. A replay returns the cached result of a
 * call and never runs its body, thus a side effect of the body on such state is
 * lost on recovery. The record goes into the output of the step instead, and
 * the loop hands it to `foldCallRecord` after each round, on the first run and
 * on each replay alike.
 *
 * It is a symbol, thus `JSON.stringify` omits it and the model never reads it.
 * The record itself must be plain JSON, because the step cache serializes it.
 */
export const toolCallRecordKey: unique symbol = Symbol("toolCallRecord");

/** A tool ok value that carries a call record under the reserved key. */
export type WithToolCallRecord<T, R> = T & { readonly [toolCallRecordKey]: R };

/** The type of the call record that a tool ok type carries. A variant with no record contributes nothing. */
export type ToolCallRecordOf<Output> = Output extends { readonly [toolCallRecordKey]: infer R } ? R : never;

/** Attach a call record to a tool ok value. The value keeps its own fields. */
export function withToolCallRecord<T extends object, R>(value: T, record: R): WithToolCallRecord<T, R> {
    return { ...value, [toolCallRecordKey]: record };
}

/** Put a call record on the failure of a call that changed something before it failed. The failure keeps its identity and its type. */
export function withCallRecordOnFailure<E extends object, R>(failure: E, record: R): WithToolCallRecord<E, R> {
    return Object.assign(failure, { [toolCallRecordKey]: record });
}

/** Read the call record that an ok value or a failure carries, or `undefined` when it carries none. */
export function readToolCallRecord(value: unknown): unknown {
    if (typeof value !== "object" || value === null) return undefined;
    return toolCallRecordKey in value ? value[toolCallRecordKey] : undefined;
}

/**
 * The request-scoped values passed to every tool's `execute`. No injected
 * dependencies (see the harness-durable-runtime spec) — invocation identity,
 * `session`, `signal`, `emit`, and the turn's usage accumulator a
 * sub-agent-running tool hands to its child loop.
 */
export type ToolContext = {
    /** Stable identity of this AI SDK tool call. Redelivery preserves it; a new
     * model-issued call of the turn receives a new value. A call of another turn or thread can hold the same value. */
    readonly invocationId: string;
    /** The model that wrote the call. A call of a script has the model that wrote the script. */
    readonly by: AnsweredBy;
    /** The workflow of the loop that made the call, and the start of the call. A call of a script has the workflow of the script and its own start. Absent outside a workflow. */
    readonly turn?: { readonly turnId: string; readonly atMs: number };
    readonly session: AgentSession;
    readonly signal: AbortSignal;
    readonly emit: EmitFn;
    /** The messages of the request that made the call. Absent for a call of a script. */
    readonly messages?: readonly ModelMessage[];
    /**
     * The lock of the series that dispatched the call. Each call of a tool that is not `concurrent` runs under it, thus
     * the calls of one reply that change state run one at a time. `run_script` gives it to each nested call.
     */
    readonly callLock: CallLock;
    /**
     * The turn's usage accumulator — the mutable total every loop under this
     * turn folds its LLM calls into. A tool that drives a child loop
     * passes it straight into that run's options, which is what puts the
     * child's tokens in the turn total its root loop reports. A tool that runs
     * no child agent ignores it.
     */
    readonly turnUsage?: AgentRunUsage;
    /**
     * The script that makes this call, when `run_script` makes it. A tool that records how its output was made
     * keeps the code and its one-line description, for example the derivation record of a report session. `callId` is the
     * call of `run_script`, and `run` is one execution of that call. Absent for a call of the model.
     */
    readonly script?: { readonly code: string; readonly description?: string | undefined; readonly callId: string; readonly run: string };
    /**
     * The promote of this call, when the call starts a child workflow in a turn that can move its calls to the
     * background. A sub-agent call waits for its child or for this promote. Absent: the call waits for its child.
     */
    readonly background?: ChildPromotion;
    /** True when a sub-agent call waits for the message of its child, and not for the result of its workflow. */
    readonly childReplies?: boolean;
};

/** What the approval hook of a tool reads of its call. */
export type ToolApprovalContext = {
    readonly invocationId: string;
    readonly session: AgentSession;
};

/**
 * A packaged tool: identity, the Zod input contract, the emitted AI SDK input
 * schema, the optional hooks, and the executor.
 */
export type Tool<Input = unknown, Output = unknown> = {
    readonly id: string;
    readonly description: string;
    readonly inputSchema: z.ZodType<Input>;
    readonly jsonSchema: Record<string, unknown>;
    /** See {@link ToolDefinition.outputSchema}. Absent when the tool declares none. */
    readonly outputSchema?: z.ZodType;
    /** The JSON Schema of {@link outputSchema}. */
    readonly outputJsonSchema?: Record<string, unknown>;
    /** See {@link ToolDefinition.describeCall}. Absent when the tool declares none. */
    describeCall?(input: Input): string | undefined;
    /** See {@link ToolDefinition.describeResult}. Absent when the tool declares none. */
    describeResult?(input: Input, result: Output): string | undefined;
    /** See {@link ToolDefinition.view}. Absent when the tool shows no value. */
    view?: ToolCallView<Input, Output>;
    /**
     * See {@link ToolDefinition.foldCallRecord}. The record arrives untyped: the
     * loop passes back only what the `execute` of the same tool attached.
     */
    foldCallRecord?(record: unknown, by: AnsweredBy, session: AgentSession, callId: string): void;
    /** See {@link ToolDefinition.approval}. Absent when the call of the tool never needs the decision of a user. */
    approval?(input: Input, ctx: ToolApprovalContext): AskRequest | undefined | Promise<AskRequest | undefined>;
    /** See {@link ToolDefinition.startsWorkflow}. */
    readonly startsWorkflow?: boolean;
    /** See {@link ToolDefinition.ownStep}. */
    readonly ownStep?: boolean;
    /** See {@link ToolDefinition.concurrent}. */
    readonly concurrent?: boolean;
    /** See {@link ToolDefinition.resultCap}. Absent when the tool takes the cap of the loop. */
    readonly resultCap?: number;
    /** See {@link ToolDefinition.inline}. */
    readonly inline?: boolean;
    /** See {@link ToolDefinition.backgroundable}. */
    readonly backgroundable?: boolean;
    /** See {@link ToolDefinition.quiet}. */
    readonly quiet?: boolean;
    /** See {@link ToolDefinition.summarize}. Absent when the tool takes the cut model view of its output. */
    summarize?(output: Output): BackgroundSummary;
    execute(input: Input, ctx: ToolContext): Promise<Result<Output, ToolError>>;
};

/** The text of the notification of a background call that ended, and the reference to its full output. */
export type BackgroundSummary = { readonly text: string; readonly ref?: string };

export type ToolDefinition<Schema extends z.ZodType<z.output<Schema>>, Output, OutputSchema extends z.ZodType = z.ZodType> = {
    readonly id: string;
    readonly description: string;
    readonly inputSchema: Schema;
    /**
     * The shape of the ok value. A script reads the value as data, thus `run_script` shows this type in the signature
     * of the tool. The value of `execute` must hold each field of the schema, and it can hold more.
     */
    readonly outputSchema?: OutputSchema;
    /**
     * One line that names what THIS call does — the call-time counterpart of
     * `description`. `description` self-describes the tool at attach time, so an
     * agent knows what it holds. `describeCall` self-describes one invocation, so
     * a surface can render four `read_file` calls as four distinct
     * lines instead of four identical chips.
     *
     * The decision is REQUIRED. Give a hook, or give the literal `"none"`.
     * `"none"` declares that the input of the tool cannot distinguish its calls,
     * thus a hook can only restate the name of the tool. `defineTool` consumes
     * the sentinel at construction, and the sentinel never reaches a packaged
     * tool. Thus a reader of a `Tool` sees a function, or sees nothing. A hook
     * that returns the string `"none"` is still a hook, because the discriminator
     * is `typeof`, not equality.
     *
     * A hook lives here, beside `inputSchema`, because that is the one place
     * where the compiler checks the two against each other. A host-side formatter
     * that reads `input.path` by string key breaks silently the day the schema
     * moves. This one fails to build. The tool author writes it, because the tool
     * author knows which field matters.
     *
     * A hook is synchronous and pure — no I/O, no ambient state. Dispatch is what
     * the user waits on, and a description must never fail a call: the loop
     * validates the input against `inputSchema` first, guards the call, and drops
     * the detail on any failure (see the tool-call-detail capability).
     *
     * Return whatever reads best. Normalization — one line, control characters
     * removed, secrets redacted, length capped — happens once at the emit site,
     * never here.
     *
     * The hook never reaches the model.
     */
    describeCall: ((input: z.infer<Schema>) => string | undefined) | "none";
    /**
     * One line that names what THIS call PRODUCED — the outcome-time counterpart
     * of `describeCall`. A page path, a recorded id, and a listed count are facts
     * of the result, thus no hook over the input can name one. The finished event
     * carries this line, and it carries the call detail when the hook gives
     * nothing.
     *
     * The decision is OPTIONAL, unlike `describeCall`. A call always has an input
     * to describe or an input that cannot distinguish it, thus that decision is
     * forced. A result is different: a tool whose ok value adds no fact that a
     * reader wants leaves the call detail to stand for the whole call. Thus the
     * absent key is the whole of "this tool describes no result", and the `"none"`
     * sentinel has no counterpart here.
     *
     * The hook runs on an ok outcome only. An error outcome already names itself,
     * and a hook over a failed call reads a shape that does not exist.
     *
     * A hook is synchronous and pure — no I/O, no ambient state — and a
     * description must never fail a call: the loop guards the call and drops the
     * detail on any failure (see the tool-call-detail capability). The result
     * arrives as the tool produced it, thus the hook reads a value of its own
     * declared `Output` type and no parse stands between the two.
     *
     * Return whatever reads best. Normalization — one line, control characters
     * removed, secrets redacted, length capped — happens once at the emit site,
     * never here.
     *
     * The hook never reaches the model.
     */
    readonly describeResult?: (input: z.infer<Schema>, result: Output) => string | undefined;
    /**
     * What a call of this tool shows to a host: its input, its result, and its error as values with a kind. A tool
     * shows only what it declares, thus the default of a tool is to show nothing.
     *
     * The decision is REQUIRED. Give a `ToolCallView`, or give the literal `"none"`. `"none"` declares that no call of
     * the tool shows a value. `defineTool` consumes the sentinel at construction, and the sentinel never reaches a
     * packaged tool.
     *
     * A member is synchronous and pure, like a `describeCall` hook, and it never reaches the model. A member gives a
     * string for a `text` value, any other plain value for a `json` value, or the result of `viewText`, `viewJson`,
     * `viewCode`, or `viewFields` for a value of a kind that the author chooses. The emit site then removes the control
     * characters and the listed secret forms, and it cuts a long text. The view is the control for a secret in a form
     * that no rule matches: a tool that holds such data declares a view that leaves it out.
     */
    view: ToolCallView<z.infer<Schema>, Output> | "none";
    /**
     * Fold the call record of one settled call into process-local state. The
     * record is the one that `execute` attached with `withToolCallRecord`.
     *
     * The loop runs the hook after each round, in the order of the tool
     * calls, on the first run and on each replay alike. Thus state that a
     * replay rebuilds from scratch sees the same records in the same order. A
     * call with no record never reaches it. A call that failed after it changed
     * something puts its record on the `ToolError` or on the thrown error
     * (`withCallRecordOnFailure`). `session` is the session of
     * the loop, the same one that the call got. `callId` is the id of the call,
     * and the call of a script gives its own id to each nested record. Thus a
     * tool that records a command is an `ownStep` tool, because the id names
     * one command.
     *
     * The hook is synchronous. It must never fail a call: the call has settled,
     * and its result may already be cached. The loop logs a throw and goes on.
     */
    readonly foldCallRecord?: (record: ToolCallRecordOf<Output>, by: AnsweredBy, session: AgentSession, callId: string) => void;
    /**
     * The approval that a call needs, decided from its input before `execute` runs. The hook gives the request that
     * a surface shows the user, or nothing when the call runs with no question. It can read the disk and the
     * database, and it changes nothing. `execute` checks its input again, because a file can change while the user
     * decides. A loop where no surface can answer denies each request.
     */
    readonly approval?: (input: z.infer<Schema>, ctx: ToolApprovalContext) => AskRequest | undefined | Promise<AskRequest | undefined>;
    /**
     * The call starts a child workflow, for example a sub-agent. A step cannot start a workflow, thus such a call
     * runs in the body of the workflow, and its child holds the checkpoints of its work. `execute` must start the
     * child before its first `await`, thus the parallel calls of one reply keep their order on a replay.
     */
    readonly startsWorkflow?: boolean;
    /**
     * A call of the tool can run at the same time as each other call, because it changes no state that another call
     * reads or writes. A call of a tool that is not concurrent waits until the calls before it in its series end. A tool
     * that starts a workflow must be concurrent, because it starts its child before its first `await`.
     */
    readonly concurrent?: boolean;
    /**
     * The call must be one durable step of its own, for example an exec whose id comes from its step. Each call of
     * a script runs inside the one step of the script, thus `withRunScript` refuses such a tool as a script tool.
     */
    readonly ownStep?: boolean;
    /**
     * The longest result text, in UTF-16 code units, that the model reads whole. A longer text comes back as an
     * excerpt. Give it only when the model must read the whole of a result that is longer than `TOOL_RESULT_CAP`,
     * because each character of a result stays in each later request of the conversation. Absent, the tool takes
     * `TOOL_RESULT_CAP`.
     */
    readonly resultCap?: number;
    /**
     * A call of the tool never moves to the background: it runs to its end inside its turn, also when a message of the
     * user arrives. Each other call can move. A call that needs the identity of its step must be inline, because the
     * work of a background call runs outside its step. A tool that starts a workflow cannot be inline, because its
     * child continues on its own.
     */
    readonly inline?: boolean;
    /**
     * The model can start a call of the tool in the background, with the input field `background`, in a turn that has
     * background calls. The call then gets its placeholder at once, and its end comes as a notification. The field is
     * not part of the input schema: the loop adds it to the schema that the model reads, and it removes it from the input
     * before `execute`. An inline tool and a tool that starts a workflow cannot declare it.
     */
    readonly backgroundable?: boolean;
    /**
     * A call of the tool emits no call events, thus no reader of the conversation shows it. The call runs, and the model
     * reads its result. A call that the loop refuses or denies still has its events, because the loop writes them from
     * the body of the workflow, where a write that a later release skips changes the replay. A quiet tool must be inline,
     * and it cannot ask an approval or be a script tool, because the user must see such a call.
     */
    readonly quiet?: boolean;
    /**
     * The text of the notification of a background call of the tool that ended, and the reference to its full output.
     * Absent: the notification holds the model view of the output, cut to the cap of a tool result.
     */
    readonly summarize?: (output: Output) => BackgroundSummary;
    execute(input: z.infer<Schema>, ctx: ToolContext): Promise<Result<Output, ToolError>>;
};

/** Zod writes the bounds of a safe integer into each `z.int()`. They tell a model nothing, and each request carries them. */
function withoutSafeBounds({ jsonSchema }: { readonly jsonSchema: z.core.JSONSchema.BaseSchema }): void {
    if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
    if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
}

/** The schema describes the output of the parse, where a member with a default is always present. The model writes the input, thus it can leave such a member out. */
function withOptionalDefaults({ zodSchema, jsonSchema }: { readonly zodSchema: z.core.$ZodTypes; readonly jsonSchema: z.core.JSONSchema.BaseSchema }): void {
    if (zodSchema._zod.def.type !== "object" || jsonSchema.required === undefined) return;
    const { shape } = zodSchema._zod.def;
    const required = jsonSchema.required.filter((member) => shape[member]?._zod.optin !== "optional");
    if (required.length > 0) jsonSchema.required = required;
    else delete jsonSchema.required;
}

/**
 * Package a `Tool`. The emitted JSON Schema must have a top-level
 * `"type": "object"` — model tool calling rejects anything else. A `z.discriminatedUnion`
 * emits a top-level `oneOf`; this throws at construction (fail fast — not at
 * the first LLM call). Union-shaped inputs must be modelled as a flat object
 * with a discriminator field.
 */
export function defineTool<Schema extends z.ZodType<z.output<Schema>>, Output extends z.output<OutputSchema>, OutputSchema extends z.ZodType = z.ZodType>(
    def: ToolDefinition<Schema, Output, OutputSchema>,
): Tool<z.infer<Schema>, Output> {
    const jsonSchema: Record<string, unknown> = z.toJSONSchema(def.inputSchema, {
        override: (node) => {
            withOptionalDefaults(node);
            withoutSafeBounds(node);
        },
    });
    delete jsonSchema.$schema;

    if (jsonSchema.type !== "object") {
        throw new Error(
            `defineTool("${def.id}"): inputSchema must emit a top-level JSON Schema ` +
                `'"type":"object"', got ${JSON.stringify(jsonSchema.type)}. ` +
                `Union-shaped inputs (z.discriminatedUnion) emit "oneOf" with no ` +
                `top-level "type" — model the input as a flat object with a ` +
                `discriminator field instead.`,
        );
    }

    if (def.startsWorkflow === true && def.inline === true) {
        throw new Error(`defineTool("${def.id}"): a tool that starts a workflow cannot be inline, because its child continues on its own.`);
    }
    if (def.ownStep === true && def.inline !== true) {
        throw new Error(
            `defineTool("${def.id}"): a tool that must be its own step must declare inline: true, because a background call runs outside its step.`,
        );
    }

    if (def.backgroundable === true && (def.inline === true || def.startsWorkflow === true)) {
        throw new Error(`defineTool("${def.id}"): a tool that the model can start in the background cannot be inline or start a workflow.`);
    }

    if (def.quiet === true && (def.inline !== true || typeof def.approval === "function")) {
        throw new Error(
            `defineTool("${def.id}"): a quiet tool must be inline and cannot ask an approval, because the user must see a call that moves to the background or asks.`,
        );
    }

    if (def.startsWorkflow === true && def.concurrent !== true) {
        throw new Error(`defineTool("${def.id}"): a tool that starts a workflow must declare concurrent: true, because it cannot wait for its turn.`);
    }

    let packaged: Tool<z.infer<Schema>, Output> = {
        id: def.id,
        description: def.description,
        inputSchema: def.inputSchema,
        jsonSchema,
        execute: def.execute.bind(def),
    };
    if (def.outputSchema !== undefined) packaged = { ...packaged, outputSchema: def.outputSchema, outputJsonSchema: outputJsonSchemaOf(def.outputSchema) };
    if (typeof def.foldCallRecord === "function") packaged.foldCallRecord = def.foldCallRecord.bind(def);
    if (typeof def.approval === "function") packaged.approval = def.approval.bind(def);
    // A tool that declines carries no `describeCall` key at all, so "has a
    // hook" is one property check. The test is equality with the `"none"`
    // sentinel: a function never equals it, so a hook that returns the string
    // `"none"` still packages as a hook.
    if (def.describeCall !== "none") packaged.describeCall = def.describeCall;
    // The same property-presence pattern as `describeCall`: a tool that
    // declares no result hook carries no key, thus "has a hook" is one
    // property check on either side.
    if (def.describeResult !== undefined) packaged.describeResult = def.describeResult;
    if (def.view !== "none") packaged.view = def.view;
    if (def.ownStep === true) packaged = { ...packaged, ownStep: true };
    if (def.concurrent === true) packaged = { ...packaged, concurrent: true };
    if (def.resultCap !== undefined) packaged = { ...packaged, resultCap: def.resultCap };
    if (def.inline === true) packaged = { ...packaged, inline: true };
    if (def.backgroundable === true) packaged = { ...packaged, backgroundable: true };
    if (def.quiet === true) packaged = { ...packaged, quiet: true };
    if (typeof def.summarize === "function") packaged.summarize = def.summarize.bind(def);
    if (def.startsWorkflow === true) return { ...packaged, startsWorkflow: true };
    return packaged;
}

/** The JSON Schema of an ok value, as a reader of the value sees it. */
function outputJsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
    const json: Record<string, unknown> = z.toJSONSchema(schema, { io: "output", unrepresentable: "any" });
    delete json.$schema;
    return json;
}
