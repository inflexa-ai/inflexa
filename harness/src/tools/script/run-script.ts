/**
 * `run_script` — the agent writes one JavaScript script that calls its script tools as functions.
 *
 * The script runs in QuickJS (`@earendil-works/pi-codemode`), a WASM VM in a worker thread of a child process of the host
 * (`lib/host-workers.ts`). The VM has no files, no
 * network, and no timers. Its only capability is a call of a script tool, and each call runs the `execute` of that
 * tool with the context of the `run_script` call. Only what the script prints or returns reaches the model, thus a
 * script can join and filter large lookup results and tables before the model reads them.
 *
 * The whole script is one durable step: a replay returns the cached result and runs no lookup again. A step that
 * did not complete runs the whole script again, thus a script tool that writes must accept the same write again.
 *
 * Each nested call streams its start and its end under the `run_script` call, thus a surface shows what the script
 * does while it runs. With a scratch directory, the script is saved before it runs, each derived file is shown to
 * the user in one file card with the script, and the files that the script read and wrote reach provenance.
 */

import { CodemodeSandboxBase, schemaToType, toCodemodeIdentifier, type CodemodeError, type CodemodeTool } from "@earendil-works/pi-codemode";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { ChatFrame, ChatPartFrame, EventSource } from "../../contracts/chat-events.js";
import { createSubAgentActivityTracker } from "../../contracts/subagent-activity.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import {
    acquireScriptSlot,
    createSlotQueue,
    holdOpen,
    SCRIPT_VM_MEMORY_MIB,
    ScriptWorkerAckSchema,
    startScriptWorker,
    type SlotQueue,
} from "../../lib/host-workers.js";
import { measureJson } from "../../contracts/json-size.js";
import { CredentialRefused, HostOutage, hostFailureOf, type HostFailure } from "../../catalog/sign-in.js";
import { errorMessageOf, errorNameOf } from "../../lib/thrown.js";
import type { NestedCall, TurnFiles } from "../../execution/turn-files.js";
import type { Logger } from "../../lib/logger.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { computeDetail, computeResultDetail, normalizeDetail } from "../../loop/tool-detail.js";
import { buildFileReferenceCardData, MAX_FILES } from "../../memory/card-builders.js";
import {
    defineTool,
    readToolCallRecord,
    withCallRecordOnFailure,
    readToolResultImages,
    withToolCallRecord,
    type Tool,
    type ToolContext,
    type ToolError,
    type WithToolCallRecord,
} from "../define-tool.js";
import { viewCode, viewFields, viewJson, viewText, type ViewFields } from "../tool-view.js";
import { catalogInputType, describeField, describeTool, firstSentence, type ScriptSchemas } from "./describe.js";
import { NestedFilesSchema } from "./file-tools.js";
import { recordScriptRun, type ScriptFailure } from "./metrics.js";
import type { ScratchFile, ScriptRunRecord, ScriptScratch } from "./scratch.js";
import { analysisScopeOf, type AnalysisScope } from "../../auth/types.js";
import { cutMiddle, cutText } from "../../lib/text.js";
import { writesFiles, type WritingTool } from "../../provenance/turn-call.js";
import type { WorkspaceRead } from "../../provenance/workspace-reads.js";

export const RUN_SCRIPT_TOOL_ID = "run_script" satisfies WritingTool;

/** The deadline of one script, for each lookup in it together. */
const SCRIPT_TIMEOUT_MS = 180_000;

/** The heap of the VM. A script holds lookup results and tables of up to the cell budget of a read, not datasets. */
const SCRIPT_MEMORY_BYTES = SCRIPT_VM_MEMORY_MIB * 1024 * 1024;

/**
 * The most JSON of one nested result that goes into the VM. The VM holds the text and the value that it parses from
 * it, thus the limit leaves room in its heap for both and for the work of the script.
 */
export const NESTED_RESULT_LIMIT_CHARS = 32 * 1024 * 1024;

/**
 * The most concurrent nested calls (tools and `describe`) of one script. Each slot stays held until the VM
 * acknowledges consuming its reply, applying backpressure before allocation and `JSON.stringify` serialization.
 */
export const SCRIPT_CALL_SLOTS = 4;

/** Safety ceilings on queued replies in the host launcher when driven without `callSlots`. */
const MAX_PENDING_REPLIES = SCRIPT_CALL_SLOTS + 4;
const MAX_PENDING_REPLY_CHARS = SCRIPT_CALL_SLOTS * NESTED_RESULT_LIMIT_CHARS + 1024 * 1024;

/** The text of a result that reaches the model. A longer output keeps its head and its tail. */
const MAX_RESULT_CHARS = 24_000;

/** The least time between two live copies of the nested calls of a script. */
const LIVE_ACTIVITY_INTERVAL_MS = 500;

const inputSchema = z.object({
    description: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .describe(
            "One short line that says what the script makes or finds, for example 'Top 20 genes by padj'. A person reads it as the name of the script and of its files.",
        ),
    code: z
        .string()
        .min(1)
        .describe(
            "The body of an async JavaScript function. Call a tool as `await tools.<name>({...})`, print with `text(value)` or `console.log`, and `return` a value.",
        ),
});

/**
 * Where the VM of a script comes from. A host that runs the harness from `node_modules` gives nothing, and the VM loads
 * its wasm and its worker from there. A bundled host, for example a Bun single-file binary, has no such files on disk:
 * it embeds `tools/script/quickjs.wasm` and the entry `tools/script/codemode-worker.js` of the harness, and gives their
 * embedded paths.
 */
export type ScriptRuntime = {
    readonly wasmPath?: string;
    readonly workerUrl?: string | URL;
};

/** What `run_script` needs beside its tools: the scratch directory of the session, and the logger. */
export type RunScriptOptions = {
    /** Keeps the entry of each script with a scratch directory, and each nested read of another one. Absent: no provenance log, or a step. */
    readonly turnFiles?: TurnFiles;
    /**
     * Whether an error ends the run, for example a cancel of the workflow. The loop gives it, because this module is in
     * the bundle of the script worker, which holds no DBOS.
     */
    readonly isFatal?: (failure: unknown) => boolean;
    readonly scratch?: ScriptScratch;
    /** See `AgentDefinition`. */
    readonly refuseScript?: RefuseScript;
    readonly logger?: Logger;
};

/** Gives the error of a script that must not run, or nothing. `run` is the id of this execution, which each nested call has too. */
export type RefuseScript = (ctx: ToolContext, run: string) => Promise<ToolError | undefined>;

/** One tool call of a script. `note` is the note of a result that names a limit, for example a table read cut at its budget. */
export type ScriptCall = { readonly tool: string; readonly ok: boolean; readonly note?: string };

/** A result that carries a note for the model. */
const NotedResultSchema = z.looseObject({ note: z.string() });

/** The most characters of a note that a call keeps. A note names its limit first, and a script holds the whole note. */
const CALL_NOTE_CHARS = 300;

/** The call record of one nested call, kept for a tool that folds its records. */
type NestedRecord = { readonly tool: string; readonly record: unknown };

/** The files of one nested call. `isDelivered`: the script got the result. Only such a call is in the old record of the script. */
type NestedFiles = Omit<NestedCall, "reads"> & { readonly reads: readonly WorkspaceRead[]; readonly isDelivered: boolean };

/**
 * The call record of a script: the run, for the provenance of the scratch directory, and the record of each nested
 * call whose tool folds records, in call order. A replay folds the same records in the same order, thus the state
 * that a fold rebuilds is the same as in a direct call.
 */
type RunScriptRecord = { readonly run?: ScriptRunRecord; readonly nested: readonly NestedRecord[] };

export type RunScriptOutput = {
    readonly ok: boolean;
    /** What the script printed, in order. */
    readonly output: string;
    /** The JSON of the returned value. Absent for a failed script and for a script that returned nothing. */
    readonly value?: unknown;
    /** The kind and the message of the failure of a failed script. */
    readonly error?: string;
    /** Each tool call of the script, in the order of the calls. */
    readonly calls: readonly ScriptCall[];
    /** The saved script, analysis-root-relative. Absent with no scratch directory. */
    readonly script?: string;
    /** Each file that the script derived, analysis-root-relative. */
    readonly files?: readonly string[];
};

/** The JSON form of the value that a script returned: the plain data, without the symbol keys of the loop. */
function plainJson(value: unknown): unknown {
    return value === undefined ? null : parseJsonAs(JSON.stringify(value), z.json());
}

function issuesOf(error: z.ZodError): string {
    return error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ");
}

/** What the nested calls of one script collect: the calls, and the files that the calls read and wrote. */
type ScriptState = {
    readonly code: string;
    readonly description: string;
    readonly run: string;
    readonly reserveCall: () => { readonly index: number; readonly invocationId: string };
    readonly recordCall: (index: number, call: ScriptCall) => void;
    /** Mark the files of a call whose result the script got. */
    readonly recordDelivered: (index: number) => void;
    readonly recordNested: (index: number, record: NestedRecord) => void;
    readonly recordHostFailure: (failure: HostFailure) => void;
    readonly isClosing: () => boolean;
    readonly isSettled: () => boolean;
    readonly trackPending: (invocationId: string, finalize: () => Promise<void>) => void;
    readonly untrackPending: (invocationId: string) => void;
    readonly runFinish: (body: () => Promise<void>) => Promise<void>;
    /**
     * Take a call that started, and give it back with its files recorded. The script waits for each write at its end, because nothing runs
     * a write again after the script has a result.
     */
    readonly trackCall: (index: number, tool: string, ctx: ToolContext, call: ReturnType<Tool["execute"]>) => ReturnType<Tool["execute"]>;
    readonly finalizePending: () => Promise<void>;
    readonly snapshotCalls: () => readonly ScriptCall[];
    readonly snapshotFiles: () => readonly NestedFiles[];
    readonly snapshotNested: () => readonly NestedRecord[];
    /** The source of the frames of a nested call: one level below the `run_script` call. */
    readonly source: EventSource;
    readonly observe: (frame: ChatFrame) => void;
};

type LiveActivity = {
    /** Take the newest activity part of the script. */
    update(part: ChatPartFrame): void;
    /** Send nothing more, and wait for each copy in flight. */
    close(): Promise<void>;
};

/**
 * The live copies of the activity part of one script, so a reader sees each nested call while the script runs. A copy
 * is transient, and the part that the call emits at its end is the one that a stored display keeps. Each copy holds
 * each entry so far, thus at most one copy goes in each interval. A copy that the interval holds back goes at the end
 * of the interval, thus a long nested call shows before it ends.
 */
function createLiveActivity(emit: ToolContext["emit"], log: Logger, intervalMs: number): LiveActivity {
    let latest: ChatPartFrame | null = null;
    let lastSentMs = Number.NEGATIVE_INFINITY;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const inFlight = new Set<Promise<void>>();
    const send = (): void => {
        timer = undefined;
        if (closed || latest === null) return;
        lastSentMs = Date.now();
        const part = latest;
        const sent = (async () => {
            try {
                await emit({ type: part.type, data: part, transient: true });
            } catch (err) {
                log.warn("a live copy of the nested calls did not reach the stream", log.errorFields(err));
            }
        })();
        inFlight.add(sent);
        void sent.finally(() => inFlight.delete(sent));
    };
    return {
        update(part) {
            latest = part;
            if (closed || timer !== undefined) return;
            const wait = lastSentMs + intervalMs - Date.now();
            if (wait <= 0) send();
            // oxlint-disable-next-line eslint-js/no-restricted-syntax -- `close` clears it, and the call runs `close` in its `finally`, thus it ends with the call.
            else timer = setTimeout(send, wait);
        },
        async close() {
            closed = true;
            clearTimeout(timer);
            await Promise.all(inFlight);
        },
    };
}

/** The files of the call record of one nested call. A record of another shape carries no file. */
function effectOf(outcome: unknown): Pick<NestedFiles, "reads" | "writes"> {
    const { reads = [], writes = [] } = NestedFilesSchema.safeParse(readToolCallRecord(outcome)).data ?? {};
    return { reads, writes };
}

type RunWithCallSlot = <T>(signal: AbortSignal, body: () => Promise<T> | T) => Promise<T>;

/**
 * A script tool as the VM calls it. Each call gets its own invocation id, `<id of run_script>:<n>` in call order: a
 * tool keys what it stores by its invocation id (`web_fetch` keeps the cut text of a page under it), thus two calls of
 * one script must not share it. The script is one step, thus a replay calls nothing and the ids stay as recorded.
 *
 * The script gets the JSON of a result, and the JSON has no pictures. Thus a result with pictures is a failed call: the
 * script would otherwise read the result as complete.
 */
function scriptToolOf(
    tool: Tool,
    schemas: ScriptSchemas,
    ctx: ToolContext,
    state: ScriptState,
    log: Logger,
    inCallContext: CallContext,
    runWithCallSlot: RunWithCallSlot,
    serialSlots: SlotQueue,
    scriptSignal: AbortSignal,
): CodemodeTool {
    return {
        name: tool.id,
        description: tool.description,
        inputSchema: schemas.input,
        outputSchema: schemas.output,
        execute: (args, options) =>
            inCallContext(() => runNestedCall(tool, ctx, state, log, args, AbortSignal.any([scriptSignal, options.signal]), runWithCallSlot, serialSlots)),
    };
}

/** Runs a function in the async context of the `run_script` call. See {@link createRunScriptTool}. */
type CallContext = <R>(fn: () => R) => R;

async function runNestedCall(
    tool: Tool,
    ctx: ToolContext,
    state: ScriptState,
    log: Logger,
    args: unknown,
    callSignal: AbortSignal,
    runWithCallSlot: RunWithCallSlot,
    serialSlots: SlotQueue,
): Promise<unknown> {
    // Reserve call-order index and invocationId synchronously on call entry so provenance stays in exact call order.
    const { index, invocationId } = state.reserveCall();
    const isAborted = (): boolean => callSignal.aborted;
    const invoke = (): Promise<unknown> =>
        runWithCallSlot(callSignal, async () => {
            if (state.isClosing() || isAborted()) throw new Error(`${tool.id}: the script ended before the call started`);
            const detail = computeDetail(tool, args, log);
            let started = performance.now();
            let finished = false;
            let startEmitted: Promise<void> = Promise.resolve();
            const finish = (outcome: "ok" | "error", finishedDetail: string | undefined, note?: string): Promise<void> => {
                if (finished || state.isSettled()) return Promise.resolve();
                finished = true;
                state.untrackPending(invocationId);
                return state.runFinish(async () => {
                    try {
                        await startEmitted;
                    } catch {
                        return;
                    }
                    if (state.isSettled()) return;
                    state.recordCall(index, note === undefined ? { tool: tool.id, ok: outcome === "ok" } : { tool: tool.id, ok: outcome === "ok", note });
                    const endFrame = {
                        type: "tool-finished",
                        source: state.source,
                        toolUseId: invocationId,
                        name: tool.id,
                        outcome,
                        durationMs: Math.round(performance.now() - started),
                        detail: finishedDetail,
                    } as const;
                    state.observe(endFrame);
                    await ctx.emit(endFrame);
                });
            };
            const startFrame = { type: "tool-started", source: state.source, toolUseId: invocationId, name: tool.id, detail } as const;
            state.observe(startFrame);
            state.trackPending(invocationId, () => finish("error", detail));
            startEmitted = Promise.resolve(ctx.emit(startFrame));
            try {
                await startEmitted;
            } catch (error) {
                finished = true;
                state.untrackPending(invocationId);
                state.observe({
                    type: "tool-finished",
                    source: state.source,
                    toolUseId: invocationId,
                    name: tool.id,
                    outcome: "error",
                    durationMs: Math.round(performance.now() - started),
                    detail,
                });
                throw error;
            }

            const parsed = tool.inputSchema.safeParse(args);
            if (!parsed.success) {
                await finish("error", detail);
                throw new Error(`${tool.id}: ${issuesOf(parsed.error)}`);
            }
            if (state.isClosing() || isAborted()) {
                await finish("error", detail);
                throw new Error(`${tool.id}: the script ended before the call started`);
            }
            const runTool = (): ReturnType<Tool["execute"]> => {
                if (state.isClosing() || isAborted()) return Promise.reject(new Error(`${tool.id}: the script ended before the call started`));
                started = performance.now();
                const nestedCtx: ToolContext = {
                    ...ctx,
                    invocationId,
                    turn: ctx.turn && { ...ctx.turn, atMs: Date.now() },
                    signal: callSignal,
                    script: { code: state.code, description: state.description, callId: ctx.invocationId, run: state.run },
                };
                return state.trackCall(index, tool.id, nestedCtx, tool.execute(parsed.data, nestedCtx));
            };
            let result: Awaited<ReturnType<Tool["execute"]>>;
            try {
                result = await (tool.concurrent === true ? runTool() : ctx.callLock.run(runTool));
            } catch (error) {
                const hostFailure = hostFailureOf(error);
                if (hostFailure !== undefined) state.recordHostFailure(hostFailure);
                await finish("error", detail);
                // The script can write the text of the error into a file, and the reason of the host is for the log only.
                if (hostFailure === undefined) throw error;
                throw hostFailure instanceof HostOutage ? new HostOutage() : new CredentialRefused();
            }
            if (state.isClosing() || isAborted()) {
                await finish("error", detail);
                throw new Error(`${tool.id}: the script ended before the call finished`);
            }
            const keepRecord = (outcome: unknown): void => {
                const record = tool.foldCallRecord === undefined ? undefined : readToolCallRecord(outcome);
                if (record !== undefined) state.recordNested(index, { tool: tool.id, record });
            };
            if (result.isErr()) {
                // A refusal can name a part of the file that the tool read.
                keepRecord(result.error);
                await finish("error", detail);
                throw new Error(`${tool.id}: ${result.error.error}`);
            }
            if (readToolResultImages(result.value).length > 0) {
                await finish("error", detail);
                throw new Error(`${tool.id}: the result holds pictures, and a script cannot carry pictures. Call ${tool.id} directly, not from a script.`);
            }
            state.recordDelivered(index);
            keepRecord(result.value);
            // The sandbox serializes the result for the VM. The measure bounds that text before it exists, and the value goes
            // as it is: `JSON.stringify` drops the symbol keys of the loop.
            const size = measureJson(result.value, NESTED_RESULT_LIMIT_CHARS);
            if (size.kind !== "within") {
                await finish("error", detail);
                throw new Error(
                    size.kind === "over"
                        ? `${tool.id}: the result is more than ${String(NESTED_RESULT_LIMIT_CHARS / (1024 * 1024))} MiB of JSON, the most that a script receives from one call; ask the tool for less`
                        : `${tool.id}: the result has no JSON form: ${size.detail}`,
                );
            }
            const noted = NotedResultSchema.safeParse(result.value);
            await finish(
                "ok",
                computeResultDetail(tool, parsed.data, result.value, log) ?? detail,
                noted.success ? cutText(noted.data.note, CALL_NOTE_CHARS) : undefined,
            );
            return result.value;
        });

    if (tool.concurrent === true) return invoke();
    // Serial tools serialize locally on `serialSlots` (width 1) before acquiring `callSlots`, so blocked serial calls hold
    // at most one call slot (never starving concurrent tools) and never hold shared `ctx.callLock` while waiting for `callSlots`.
    const freeSerial = await serialSlots.acquire(callSignal);
    if (freeSerial === undefined || state.isClosing() || isAborted()) {
        freeSerial?.();
        throw new Error(`${tool.id}: the script ended before the call started`);
    }
    try {
        return await invoke();
    } finally {
        freeSerial();
    }
}

/**
 * Shape one node of a JSON schema for a script. A tool can union its real shape with the empty schema to keep its
 * runtime parse permissive (`add_block` does, thus a malformed block reaches its typed refusal). The type of such a
 * union is `unknown`, which hides the real shape, thus the empty member goes. The VM only renders the schema and
 * validates nothing, and the tool still parses each input with its own schema. Without prose, the `description` and the
 * `examples` of the node go too. Zod calls this for each schema node and never for a field name, thus a field with the
 * name `description` stays.
 */
function shapeForScript(jsonSchema: z.core.JSONSchema.BaseSchema, prose: boolean): void {
    if (!prose) {
        delete jsonSchema.description;
        delete jsonSchema.examples;
    }
    const anyOf = shapedMembers(jsonSchema.anyOf);
    if (anyOf !== undefined) {
        delete jsonSchema.anyOf;
        Object.assign(jsonSchema, anyOf.length > 1 ? { anyOf } : anyOf[0]);
    }
    const oneOf = shapedMembers(jsonSchema.oneOf);
    if (oneOf !== undefined) {
        delete jsonSchema.oneOf;
        Object.assign(jsonSchema, oneOf.length > 1 ? { oneOf } : oneOf[0]);
    }
}

/** The members of a union that are not the empty schema, or `undefined` when the union keeps each member. */
function shapedMembers(members: readonly z.core.JSONSchema.JSONSchema[] | undefined): z.core.JSONSchema.JSONSchema[] | undefined {
    if (members === undefined) return undefined;
    const shaped = members.filter((member) => Object.keys(member).length > 0);
    return shaped.length === 0 || shaped.length === members.length ? undefined : shaped;
}

/** The schemas of a tool as a script reads them, built with the same options as the schemas of {@link defineTool}. */
function scriptSchemasOf(tool: Tool, prose: boolean): ScriptSchemas {
    const override = ({ jsonSchema }: { jsonSchema: z.core.JSONSchema.BaseSchema }): void => shapeForScript(jsonSchema, prose);
    const { $schema: _inputDialect, ...input } = z.toJSONSchema(tool.inputSchema, { override });
    if (tool.outputSchema === undefined) return { input };
    const { $schema: _outputDialect, ...output } = z.toJSONSchema(tool.outputSchema, { io: "output", unrepresentable: "any", override });
    return { input, output };
}

/** The longest result type that the catalog shows. A longer type shows as `unknown`, and `describe()` gives it whole. */
const MAX_CATALOG_RESULT_TYPE_CHARS = 800;

/** One catalog entry: the first sentence of the description, then the signature with no prose. */
function catalogEntry(tool: Tool): string {
    const { input, output } = scriptSchemasOf(tool, false);
    const resultType = output === undefined ? "unknown" : schemaToType(output, { maxChars: MAX_CATALOG_RESULT_TYPE_CHARS });
    const signature = `${toCodemodeIdentifier(tool.id)}(args: ${catalogInputType(tool.id, input)}): Promise<${resultType}>;`;
    return `/** ${firstSentence(tool.description)} */\n${signature}`;
}

/** The description of the tool: the script API, then one catalog entry for each script tool. */
function descriptionOf(tools: readonly Tool[]): string {
    const catalog = tools.map(catalogEntry).join("\n");
    return (
        "Run a JavaScript script that calls the tools below as functions, in a JavaScript VM on the host with no files and no network. " +
        "Use it for lookups and for light work on tables: call several tools in parallel with Promise.all, filter, join, and count their results, and print only what you need. " +
        "Only the printed output and the returned value come back to you.\n" +
        "Each file that the script writes is already shown to the user in one card with the script.\n" +
        "API: `await tools.<name>(args)` returns the JSON result of the tool and throws an Error on a failed call. " +
        '`await describe("<name>")` returns the full description of a tool, with the meaning of each argument. ' +
        "`text(value)` and `console.log` print. `return` gives a value. There are no timers, no fetch, and no modules.\n" +
        `Tools (the result is the JSON that the tool returns):\n${catalog}`
    );
}

type VmLauncher = ConstructorParameters<typeof CodemodeSandboxBase>[1];

type ScriptLaunchOpts = {
    readonly signal?: AbortSignal;
    readonly onReplyAck?: () => void;
    readonly maxPendingReplies?: number;
    readonly maxPendingReplyChars?: number;
};

const ReplyStringsSchema = z.looseObject({ payload: z.string().optional(), properties: z.string().optional() });

function replyCharsOf(message: object): number {
    const parsed = ReplyStringsSchema.safeParse(message);
    if (!parsed.success) return 0;
    return (parsed.data.payload?.length ?? 0) + (parsed.data.properties?.length ?? 0);
}

/**
 * The launcher of the VM of a script. It waits for a script slot of the process (`lib/host-workers.ts`), then it starts
 * a script worker, a child process with the V8 limits of a script worker as its own flags, and it sends the start data
 * of the VM with the bytes of its wasm module. The child relays each message to the VM in a thread of its own, and this
 * launcher owns 1-in-flight reply gating via `SCRIPT_WORKER_ACK` alongside a safety ceiling on queued replies. A heap
 * flag of the host does not reach the child, thus its limits hold. The slot is free when the child exited, also when it
 * never started. pi-codemode 1.4.0 starts its own worker with no limits and with a synchronous capacity hook only, thus
 * the harness owns the worker, with the same stop and failures as the pi launcher. `stop()` ends the child with
 * `SIGKILL`, thus the VM needs no interrupt flag: a thread that spins in wasm can outlive `terminate()` on Bun, and no
 * process outlives `SIGKILL`.
 */
function scriptVmLauncher(
    runtime: ScriptRuntime,
): (data: Parameters<VmLauncher>[0], events: Parameters<VmLauncher>[1], opts?: ScriptLaunchOpts) => ReturnType<VmLauncher> {
    /** The bytes of the module from `wasmPath`, read at the first launch and kept for the next scripts. A read that fails clears them, thus the next script reads again. */
    let wasm: Promise<Buffer> | undefined;
    const wasmBytes = (): Promise<Buffer> | undefined => {
        if (runtime.wasmPath === undefined) return undefined;
        wasm ??= readFile(runtime.wasmPath).catch((error: unknown) => {
            wasm = undefined;
            throw error;
        });
        return wasm;
    };
    return async (data, events, opts = {}) => {
        const { signal, onReplyAck, maxPendingReplies = MAX_PENDING_REPLIES, maxPendingReplyChars = MAX_PENDING_REPLY_CHARS } = opts;
        let bytes: Buffer | undefined;
        try {
            bytes = await wasmBytes();
        } catch (error) {
            throw new Error(`Failed to load QuickJS: ${errorMessageOf(error) ?? "an unknown fault"}`, { cause: error });
        }
        const free = await acquireScriptSlot(signal);
        if (signal?.aborted === true) {
            free();
            signal.throwIfAborted();
        }
        let child: ChildProcess;
        try {
            child = startScriptWorker(runtime.workerUrl);
        } catch (error) {
            free();
            throw new Error(`Failed to start the script worker: ${errorMessageOf(error) ?? "an unknown fault"}`, { cause: error });
        }
        let stopped = false;
        let inFlight = false;
        const pending: Array<{ readonly message: object; readonly chars: number }> = [];
        let pendingChars = 0;
        const terminate = (): void => {
            if (stopped) return;
            stopped = true;
            pending.length = 0;
            pendingChars = 0;
            holdOpen(child, false);
            // A child that never started, already exited, or cannot be killed sends no more `exit`, thus its slot frees here.
            if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null || !child.kill("SIGKILL")) free();
        };
        const fault = (message: string, name?: string): void => {
            if (stopped) return;
            terminate();
            events.failure({ kind: "sandbox", name, message });
        };
        const send = (message: object, what: string): void => {
            if (stopped || !child.connected) return;
            try {
                child.send(message, (error) => {
                    if (error !== null) fault(`${what}: ${errorMessageOf(error) ?? "an unknown fault"}`);
                });
            } catch (error) {
                fault(`${what}: ${errorMessageOf(error) ?? "an unknown fault"}`);
            }
        };
        const pump = (): void => {
            if (stopped || inFlight || pending.length === 0 || !child.connected) return;
            const next = pending.shift();
            if (next === undefined) return;
            pendingChars -= next.chars;
            inFlight = true;
            send(next.message, "The script worker took no message");
        };
        child.once("exit", free);
        child.on("message", (message: unknown) => {
            if (stopped) return;
            if (ScriptWorkerAckSchema.safeParse(message).success) {
                inFlight = false;
                onReplyAck?.();
                pump();
                return;
            }
            events.message(message);
        });
        child.on("error", (error) => fault(`The script worker failed: ${errorMessageOf(error) ?? "an unknown fault"}`, errorNameOf(error)));
        // The channel closes with the child, thus `close` comes after the last message of the child, and a `crash` that
        // names a fault comes before the exit.
        child.once("close", (code, signal) => {
            free();
            if (stopped) return;
            stopped = true;
            pending.length = 0;
            pendingChars = 0;
            events.failure({
                kind: "sandbox",
                message: `The script worker exited with ${typeof signal === "string" ? `signal ${signal}` : `code ${String(code)}`} before the script settled`,
            });
        });
        send({ ...data, wasm: bytes }, "The script worker took no start");
        return {
            post: (message) => {
                if (stopped || !child.connected) return;
                const chars = replyCharsOf(message);
                if (inFlight && (pending.length + 1 > maxPendingReplies || pendingChars + chars > maxPendingReplyChars)) {
                    fault(`The pending replies to the script worker exceeded ${String(maxPendingReplies)} items or ${String(maxPendingReplyChars)} characters`);
                    return;
                }
                pending.push({ message, chars });
                pendingChars += chars;
                pump();
            },
            stop: () => {
                terminate();
                return Promise.resolve();
            },
        };
    };
}

/** The launcher of the VM for a test of its transport: the start of the worker, the messages, and its end. */
export const scriptVmLauncherForTest = scriptVmLauncher;

/**
 * The failure of a script, for the metrics. The VM reports an exhausted heap as an error of the script. A script worker
 * that passes its V8 heap aborts, and its exit is a fault of the sandbox.
 */
function failureOf(error: CodemodeError): ScriptFailure {
    if (error.kind === "script") return error.message.includes("out of memory") ? "memory" : "script";
    return error.kind;
}

/** The card of the files that a script derived, with the script beside them. A card holds at most ten files. */
function filesCard(title: string, writes: readonly ScratchFile[], script: ScratchFile | undefined): ReturnType<typeof buildFileReferenceCardData> {
    const files: { path: string; caption?: string }[] = [...new Map(writes.map((write) => [write.path, { path: write.path }])).values()];
    const room = script === undefined ? MAX_FILES : MAX_FILES - 1;
    const shown = files.slice(0, room);
    if (script !== undefined) shown.push({ path: script.path, caption: "The script that derived these files." });
    return buildFileReferenceCardData({ title, files: shown });
}

/**
 * The shown result of a script. A failed script puts its failure first, because the failure is what the reader looks for.
 * The nested calls and the files stay out: the activity part and the file card of the call carry them. A script that
 * printed nothing and returned nothing gives no result.
 */
function scriptResultView(result: RunScriptOutput): ViewFields | undefined {
    const output = result.output === "" ? undefined : viewText(result.output);
    const fields = !result.ok
        ? viewFields({ error: result.error === undefined ? undefined : viewText(result.error), output })
        : viewFields({ output, value: result.value === undefined ? undefined : viewJson(result.value) });
    return fields.fields.length === 0 ? undefined : fields;
}

type RunScriptResult = RunScriptOutput | WithToolCallRecord<RunScriptOutput, RunScriptRecord>;

/** The `run_script` tool over the script tools of an agent. */
export function createRunScriptTool(
    scriptTools: readonly Tool[],
    runtime: ScriptRuntime = {},
    options: RunScriptOptions = {},
): Tool<z.infer<typeof inputSchema>, RunScriptResult> {
    return buildRunScriptTool(scriptTools, runtime, options, SCRIPT_TIMEOUT_MS);
}

/** Build `run_script` with a custom timeout for testing script deadline behavior. */
export function createRunScriptToolWithTimeoutForTest(
    scriptTools: readonly Tool[],
    timeoutMs: number,
    runtime: ScriptRuntime = {},
    options: RunScriptOptions = {},
): Tool<z.infer<typeof inputSchema>, RunScriptResult> {
    return buildRunScriptTool(scriptTools, runtime, options, timeoutMs);
}

function buildRunScriptTool(
    scriptTools: readonly Tool[],
    runtime: ScriptRuntime,
    options: RunScriptOptions,
    timeoutMs: number,
): Tool<z.infer<typeof inputSchema>, RunScriptResult> {
    const launch = scriptVmLauncher(runtime);
    const byId = new Map(scriptTools.map((tool) => [tool.id, { tool, schemas: scriptSchemasOf(tool, true) }]));
    /** The text of `describe` for the id of a tool, or for `<id>.<path>` with the path of one field. */
    const describeByName = (name: string): string | undefined => {
        const whole = byId.get(name);
        if (whole !== undefined) return describeTool({ id: name, description: whole.tool.description, schemas: whole.schemas });
        const [id = "", ...path] = name.split(".");
        const entry = byId.get(id);
        return entry === undefined || path.length === 0
            ? undefined
            : describeField({ id, description: entry.tool.description, schemas: entry.schemas }, path.join("."));
    };
    const log = (options.logger ?? createNoopLogger()).named("run-script");
    const { scratch, turnFiles } = options;
    return defineTool({
        id: RUN_SCRIPT_TOOL_ID,
        description: descriptionOf(scriptTools),
        inputSchema,
        backgroundable: true,
        concurrent: true,
        view: {
            input: ({ code }) => viewCode("javascript", code),
            result: (_input, result) => scriptResultView(result),
            error: true,
        },
        describeCall: ({ description }) => description,
        describeResult: ({ description }, result) => {
            const tools = result.calls.length === 0 ? undefined : result.calls.map((call) => call.tool).join(", ");
            return tools === undefined ? description : `${description} (${tools})`;
        },
        foldCallRecord: (record, by, session, callId) => {
            if (record.run !== undefined) scratch?.recordRun(record.run, by, session);
            for (const entry of record.nested) {
                try {
                    byId.get(entry.tool)?.tool.foldCallRecord?.(entry.record, by, session, callId);
                } catch (err) {
                    log.error("the call record of a nested call did not fold", { tool: entry.tool, ...log.errorFields(err) });
                }
            }
        },
        execute: async ({ description, code }, ctx): Promise<Result<RunScriptResult, ToolError>> => {
            const startedAt = performance.now();
            // A list, a search, and the record of a derivation show the title, thus it has the redaction of the detail of the call.
            const title = normalizeDetail(description) ?? "Script";
            const script = await scratch?.saveScript({ ctx, code });
            const keepFiles = await turnFiles?.ofScript(ctx);
            const run = randomUUID();
            const refusal = await options.refuseScript?.(ctx, run);
            if (refusal !== undefined) {
                // The entry of a script comes at its end, thus an earlier run that did not end has none. The first entry of a call
                // stays, thus a refusal that can pass later leaves the place to the run that comes then.
                if (!refusal.retryable) await keepFiles?.({ script, calls: [], tools: [], ok: false });
                return err(refusal);
            }
            const caller = ctx.session.provenance;
            const tracker = createSubAgentActivityTracker();
            // The tracker reads the call of the script first, thus each nested call belongs to it. Only a call of the
            // root agent has an activity part: the tracker keeps no root for a deeper caller.
            tracker.track(
                {
                    type: "tool-started",
                    toolUseId: ctx.invocationId,
                    name: RUN_SCRIPT_TOOL_ID,
                    source: { agentId: caller.agentId, callPath: [...caller.callPath] },
                },
                Date.now(),
            );
            const tracked: { part: ChatPartFrame | null } = { part: null };
            const live = createLiveActivity(ctx.emit, log, LIVE_ACTIVITY_INTERVAL_MS);
            let started = 0;
            let closing = false;
            let settled = false;
            const callsByIndex: Array<ScriptCall | undefined> = [];
            const nestedByIndex: Array<NestedRecord | undefined> = [];
            const filesByIndex: Array<NestedFiles | undefined> = [];
            const pendingFinishes = new Map<string, () => Promise<void>>();
            const inFlightFinishes = new Set<Promise<void>>();
            const startedWrites = new Set<Promise<unknown>>();
            const compact = <T>(entries: readonly (T | undefined)[]): T[] => {
                const out: T[] = [];
                for (const entry of entries) if (entry !== undefined) out.push(entry);
                return out;
            };
            let hostFailure: HostFailure | undefined;
            const state: ScriptState = {
                code,
                description: title,
                run,
                reserveCall: () => {
                    const index = started;
                    started += 1;
                    return { index, invocationId: `${ctx.invocationId}:${String(started)}` };
                },
                recordCall: (index, call) => {
                    if (settled) return;
                    callsByIndex[index] = call;
                },
                recordDelivered: (index) => {
                    const files = filesByIndex[index];
                    if (files !== undefined) filesByIndex[index] = { ...files, isDelivered: true };
                },
                recordNested: (index, record) => {
                    if (closing || settled) return;
                    nestedByIndex[index] = record;
                },
                recordHostFailure: (failure) => {
                    hostFailure ??= failure;
                },
                isClosing: () => closing,
                isSettled: () => settled,
                trackPending: (invocationId, finalize) => {
                    pendingFinishes.set(invocationId, finalize);
                },
                untrackPending: (invocationId) => {
                    pendingFinishes.delete(invocationId);
                },
                runFinish: (body) => {
                    const promise = body();
                    inFlightFinishes.add(promise);
                    const cleanup = (): void => {
                        inFlightFinishes.delete(promise);
                    };
                    void promise.then(cleanup, cleanup);
                    return promise;
                },
                trackCall: (index, tool, nestedCtx, call) => {
                    const ended = call.then((outcome) => {
                        const { reads, writes } = effectOf(outcome.isOk() ? outcome.value : outcome.error);
                        // A read that ends after the script gave nothing to it. A write leaves its file in each case.
                        filesByIndex[index] = { ctx: nestedCtx, tool, reads: closing ? [] : reads, writes, isDelivered: false };
                        return outcome;
                    });
                    if (writesFiles(tool)) startedWrites.add(ended);
                    const cleanup = (): void => {
                        startedWrites.delete(ended);
                    };
                    void ended.then(cleanup, cleanup);
                    return ended;
                },
                finalizePending: async () => {
                    closing = true;
                    const failures: unknown[] = [];
                    const collect = (results: readonly PromiseSettledResult<void>[]): void => {
                        for (const settledResult of results) {
                            if (settledResult.status === "rejected") failures.push(settledResult.reason);
                        }
                    };
                    try {
                        const pending = [...pendingFinishes.values()];
                        pendingFinishes.clear();
                        collect(await Promise.allSettled(pending.map((finalize) => finalize())));
                        collect(await Promise.allSettled([...inFlightFinishes]));
                        await Promise.allSettled(startedWrites);
                    } finally {
                        settled = true;
                    }
                    if (failures.length > 0) throw failures[0];
                },
                snapshotCalls: () => compact(callsByIndex),
                snapshotFiles: () => compact(filesByIndex),
                snapshotNested: () => compact(nestedByIndex),
                source: { agentId: RUN_SCRIPT_TOOL_ID, callPath: [...caller.callPath, RUN_SCRIPT_TOOL_ID], invocationId: ctx.invocationId },
                observe: (frame) => {
                    if (settled) return;
                    const part = tracker.track(frame, Date.now());
                    if (part === null) return;
                    tracked.part = part;
                    live.update(part);
                },
            };
            /**
             * Run one part of the end of the script. After a failure of the host, its failure is a warning: the work must
             * still wait for the host. A cancel and an abort end the call as always.
             */
            const unlessHostFailed = async (what: string, body: () => Promise<void>): Promise<void> => {
                try {
                    await body();
                } catch (failure) {
                    if (hostFailure === undefined || options.isFatal?.(failure) === true) throw failure;
                    log.warn(`${what} failed after a failure of the host`, log.errorFields(failure));
                }
            };
            const callSlots: SlotQueue = createSlotQueue(SCRIPT_CALL_SLOTS);
            const serialSlots: SlotQueue = createSlotQueue(1);
            const replySlotReleases: Array<() => void> = [];
            const holdSlotUntilReplyAck = (release: () => void): void => {
                replySlotReleases.push(release);
            };
            const onReplyAck = (): void => {
                replySlotReleases.shift()?.();
            };
            const runWithCallSlot: RunWithCallSlot = async (signal, body) => {
                const isAborted = (): boolean => signal.aborted;
                const freeSlot = await callSlots.acquire(signal);
                if (freeSlot === undefined || state.isClosing() || isAborted()) {
                    freeSlot?.();
                    throw new Error("the script ended before the call started");
                }
                try {
                    return await body();
                } finally {
                    if (state.isClosing() || isAborted()) freeSlot();
                    else holdSlotUntilReplyAck(freeSlot);
                }
            };
            const launchAbort = new AbortController();
            const launchSignal = AbortSignal.any([ctx.signal, launchAbort.signal]);
            // The VM calls a tool from a message event of its worker, and such an event runs outside the async context
            // of this call. A nested call runs in the snapshot of this context, thus it sees what the call sees, for
            // example the durable step of the call, which DBOS keeps in an AsyncLocalStorage.
            const inCallContext = AsyncLocalStorage.snapshot();
            const sandbox = new CodemodeSandboxBase(
                {
                    tools: [...byId.values()].map(({ tool, schemas }) =>
                        scriptToolOf(tool, schemas, ctx, state, log, inCallContext, runWithCallSlot, serialSlots, launchSignal),
                    ),
                    globals: [
                        {
                            name: "describe",
                            execute: (name, options) =>
                                runWithCallSlot(AbortSignal.any([launchSignal, options.signal]), () => {
                                    const described = typeof name === "string" ? describeByName(name) : undefined;
                                    if (described === undefined)
                                        throw new Error(`no script tool ${JSON.stringify(name)}; the tools are ${[...byId.keys()].join(", ")}`);
                                    return described;
                                }),
                        },
                    ],
                    timeoutMs,
                    memoryLimitBytes: SCRIPT_MEMORY_BYTES,
                },
                (data, events) => launch(data, events, { signal: launchSignal, onReplyAck }),
            );
            try {
                let result: Awaited<ReturnType<CodemodeSandboxBase["execute"]>>;
                let isOk = false;
                try {
                    result = await sandbox.execute(code, { signal: ctx.signal });
                    isOk = result.ok;
                } finally {
                    launchAbort.abort();
                    try {
                        await unlessHostFailed("the end of a nested call", state.finalizePending);
                    } finally {
                        // Nothing runs a script again after its result, thus its entry comes before a stop, a failure, and the result.
                        await keepFiles?.({
                            script,
                            calls: state.snapshotFiles(),
                            tools: state.snapshotCalls().map((call) => call.tool),
                            ok: isOk && hostFailure === undefined && !ctx.signal.aborted,
                        });
                    }
                }
                // A cancel of the call is no result of the script: the loop must see the abort and end the run.
                ctx.signal.throwIfAborted();
                const calls = state.snapshotCalls();
                const delivered = state.snapshotFiles().filter((files) => files.isDelivered);
                const reads = delivered.flatMap((files) =>
                    files.reads.flatMap(({ hash, size, ...read }) => (hash === null || size === undefined ? [] : [{ ...read, hash, size }])),
                );
                const writes = delivered.flatMap((files) => files.writes);
                const nested = state.snapshotNested();
                const output = cutMiddle(
                    result.output
                        .filter((item) => item.type === "text")
                        .map((item) => item.text)
                        .join("\n"),
                    MAX_RESULT_CHARS,
                );
                const failure = result.ok ? "none" : failureOf(result.error);
                recordScriptRun(caller.agentId, failure);
                log.info("a script ran", {
                    invocationId: ctx.invocationId,
                    failure,
                    durationMs: Math.round(performance.now() - startedAt),
                    calls: calls.length,
                    reads: reads.length,
                    writes: writes.length,
                });

                await live.close();
                await unlessHostFailed("the activity part of a script", async () => {
                    if (tracked.part !== null) await ctx.emit({ type: tracked.part.type, data: tracked.part });
                });
                await unlessHostFailed("the name of the files of a script", async () => {
                    const files = [...(script === undefined ? [] : [script]), ...writes.filter((write) => write.isRepeat !== true)];
                    await scratch?.nameFiles({ session: ctx.session, paths: files.map((file) => file.path), title });
                });
                await unlessHostFailed("the file card of a script", async () => {
                    if (writes.length > 0) {
                        const card = filesCard(title, writes, script);
                        if (card !== null) await ctx.emit({ type: "data-file-reference", source: caller, data: card });
                    }
                });

                const runOf = (scope: AnalysisScope): ScriptRunRecord => ({
                    analysisId: scope.analysisId,
                    threadId: scope.threadId,
                    invocationId: ctx.invocationId,
                    script,
                    reads,
                    writes,
                    tools: calls.map((call) => call.tool),
                    ok: result.ok && hostFailure === undefined,
                });
                // Only a scratch directory folds the run into provenance, thus a script with none records no run.
                const record: RunScriptRecord = { run: scratch === undefined ? undefined : runOf(analysisScopeOf(ctx.session.scope)), nested };
                // The script can catch the error of its call. The work must still wait for the host. The host can throw one
                // shared error from parallel calls, thus the record goes on an error of this call.
                if (hostFailure !== undefined) {
                    const options = { cause: hostFailure };
                    const own =
                        hostFailure instanceof HostOutage
                            ? new HostOutage(hostFailure.message, { ...options, code: hostFailure.code })
                            : new CredentialRefused(hostFailure.message, options);
                    throw withCallRecordOnFailure(own, record);
                }
                const files = writes.length === 0 ? undefined : writes.map((write) => write.path);
                const outcome: RunScriptOutput = result.ok
                    ? {
                          ok: true,
                          output,
                          value: result.value === undefined ? undefined : plainJson(result.value),
                          calls,
                          script: script?.path,
                          files,
                      }
                    : { ok: false, output, error: `${result.error.kind}: ${result.error.message}`, calls, script: script?.path, files };
                return ok(record.run === undefined && record.nested.length === 0 ? outcome : withToolCallRecord(outcome, record));
            } finally {
                for (const release of replySlotReleases.splice(0)) release();
                await live.close();
                await sandbox.close();
            }
        },
    });
}
