/**
 * One sandbox exec: submit the command, then poll until it is terminal.
 *
 * The whole exec runs inside ONE durable step (`SandboxClient.exec` wraps it),
 * thus nothing here touches DBOS but the cancellation read. The polls, the
 * sleeps, and the liveness probes are plain calls. A replay returns the cached
 * result of the step and never reaches this module.
 *
 * A recovered step runs this module again from the start. The sandbox makes
 * that safe: the submit is idempotent on `execId`, and the sandbox keeps the
 * record of each exec it ran, thus a second submit attaches to the running or
 * finished exec instead of a second run. The poll then starts at cursor 0, and
 * the caller gets the events of the exec again.
 */

import { errorMessageOf } from "../lib/thrown.js";
import { textOf } from "../lib/unknown-text.js";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS, Error as DBOSErrors, StatusString } from "@dbos-inc/dbos-sdk";
import { err, ok, Result } from "neverthrow";

import { untracedFetch } from "../lib/otel-spans.js";
import { parseJsonAs } from "../lib/parse-json.js";
import { presentFirst } from "../lib/present.js";
import { readBodyUpTo } from "../lib/read-body.js";
import { toThrowable, unwrapOrThrow } from "../lib/result.js";
import { EXEC_STREAM_BYTE_CAP } from "../tools/workspace/result-bounds.js";
import { createEscalationPolicy, probeLiveness, syntheticFailureReason, syntheticFailureResult } from "./liveness.js";
import { PollResponseSchema, type ExecEmit, type ExecRequest, type ExecResult, type SandboxLiveness, type SandboxRef, type SubmitExecBody } from "./types.js";

const SUBMIT_HTTP_TIMEOUT_MS = 30_000;
const POLL_HTTP_TIMEOUT_MS = 10_000;

const MIB = 1024 * 1024;
/**
 * The most that the host reads of the answer to one poll. A command decides how many files its answer names, and all
 * commands share the memory of the host. A list of 100,000 reads and 100,000 writes has about 37 MB.
 */
const MAX_ANSWER_BYTES = 64 * MIB;
/** The most that the host reads of an answer that carries no result. */
const MAX_NOTE_BYTES = 64 * 1024;

/**
 * Two-phase poll cadence: 1.5 s for the first 40 polls (about the first minute
 * of the exec) keeps a short command prompt, and 10 s after that bounds the
 * request rate of an exec that runs for hours.
 */
const FAST_POLL_INTERVAL_MS = 1_500;
const FAST_POLL_ATTEMPTS = 40;
const SLOW_POLL_INTERVAL_MS = 10_000;

/**
 * The minimum gap between two reads of the workflow status. A step does not see
 * a cancel on its own, thus the exec reads the status of its workflow and stops
 * when the workflow is cancelled.
 */
const CANCEL_CHECK_INTERVAL_MS = 10_000;

const systemClock = {
    now: Date.now,
    wait: (ms: number, signal?: AbortSignal): Promise<void> => sleep(ms, undefined, { signal }),
};

export class ExecTimeoutError extends Error {
    readonly execId: string;
    constructor(execId: string) {
        super(`exec[${execId}]: deadline exceeded before a terminal result`);
        this.execId = execId;
    }
}

const failuresOfStarted = new WeakSet<Error>();

/** Whether the command of a failed exec started. The host never got its end, thus nobody knows what it did, and it can run on. */
export function hasCommandStarted(failure: Error): boolean {
    return failuresOfStarted.has(failure);
}

/** The effects of one exec. Each member has a default, and a test replaces it. */
export type ExecDeps = {
    /** Defaults to `globalThis.fetch`. */
    readonly fetch?: typeof fetch;
    /**
     * The clock of the deadline, of the cancel reads, and of the pause between
     * two polls. Defaults to the system clock and a timer.
     */
    readonly clock?: {
        now(): number;
        wait(ms: number, signal?: AbortSignal): Promise<void>;
    };
    /**
     * Sink for advisory warnings: events that the sandbox ring shed. Defaults to
     * `DBOS.logger.warn`. The terminal result, not the event stream, is the
     * outcome of the exec.
     */
    readonly warn?: (message: string) => void;
    /**
     * Backend inspect for the liveness escalation (`liveness.ts`). Absent, the
     * exec never probes and only the deadline bounds it. A throw is an
     * inconclusive probe, never a failed exec.
     */
    readonly isAlive?: (ref: SandboxRef) => Promise<SandboxLiveness>;
    /** True once the owning workflow is cancelled. Defaults to a read of the DBOS workflow status. */
    readonly isCancelled?: () => Promise<boolean>;
    /** Per-stream retention budget sent with the submit. Defaults to `EXEC_STREAM_BYTE_CAP`. */
    readonly execStreamByteCap?: number;
};

/** How long a confirmation of the host is good. */
export const ACCESS_VALID_MS = 30_000;

/** The access of one exec, as the host confirms it (`ConfirmAccess`). A refusal is a throw of each member. */
export type ExecAccess = {
    /** The time of the question that the host confirmed before the submit. */
    readonly confirmedAtMs: number;
    /** Ask the host one time. False: the host does not answer. */
    readonly check: () => Promise<boolean>;
    /** Wait until the host confirms. */
    readonly wait: () => Promise<void>;
};

/**
 * The id of the exec that runs in the current durable step: the workflow id
 * and the function id of the step. Both are stable across a replay, and DBOS
 * makes the pair unique, thus no caller mints an exec id.
 */
export function stepExecId(): string {
    const workflowId = DBOS.workflowID;
    const stepId = DBOS.stepID;
    if (workflowId === undefined || stepId === undefined) {
        throw new Error("a sandbox exec runs inside a DBOS workflow, and none is active");
    }
    return `${workflowId}:${stepId}`;
}

/**
 * The exec id of a step on a lease. The id is the same on each run of the step. No machine receives the id of its lease,
 * thus the ids that a command can read in the exec records do not give the id of a later exec.
 */
export function leaseStepExecId(leaseId: string): string {
    return createHash("sha256").update(`${leaseId}:${stepExecId()}`).digest("hex");
}

/**
 * Run one exec to its terminal result.
 *
 * `deadlineMs` is an absolute unix-ms timestamp. A machine that the liveness
 * probe finds dead ends the exec with a synthetic-failure result. A cancel of
 * the owning workflow throws `DBOSWorkflowCancelledError`.
 */
export async function runExec(
    ref: SandboxRef,
    execId: string,
    request: ExecRequest,
    emit: ExecEmit,
    deadlineMs: number,
    deps: ExecDeps = {},
    access?: ExecAccess,
): Promise<ExecResult> {
    const fetchImpl = deps.fetch ?? fetch;
    const cap = deps.execStreamByteCap ?? EXEC_STREAM_BYTE_CAP;
    const body: SubmitExecBody = {
        command: [...request.command],
        execId,
        stdoutByteCap: cap,
        stderrByteCap: cap,
    };
    if (request.cwd !== undefined) body.cwd = request.cwd;
    if (request.env !== undefined) body.env = { ...request.env };
    if (request.timeoutSeconds !== undefined) body.timeoutSeconds = request.timeoutSeconds;
    // A machine from before the exec token refuses each request of this host, or it takes each request of each local
    // process. Neither is a machine to run on, thus the exec fails before a request leaves the host.
    const { execToken } = ref;
    if (execToken === undefined) return { ...syntheticFailureResult(execId, "sandbox-no-exec-token"), hasStarted: false };
    const authorization = `Bearer ${execToken}`;
    const submitted = await submitExec(fetchImpl, ref, body, authorization);
    if (submitted.kind === "unreachable") {
        // A machine that died between two execs, for example in a restart of the engine, refuses the submit. Only a
        // dead verdict gives the synthetic failure, thus the lease clears the machine and the next exec gets a new one.
        // No command of this exec ran, thus a passed limit of the machine comes from an earlier command, and the
        // failure is a dead machine.
        const verdict = deps.isAlive === undefined ? undefined : await probeLiveness(deps.isAlive, ref);
        if (verdict?.kind === "dead") return { ...syntheticFailureResult(execId, syntheticFailureReason(undefined)), hasStarted: false };
        throw submitted.cause;
    }
    const output = holdableOutput(execId, emit, deps, access);
    try {
        const end = await pollExec(ref, execId, output, deadlineMs, deps, authorization);
        await output.settle();
        return unwrapOrThrow(end);
    } catch (cause) {
        const failure = toThrowable(cause);
        failuresOfStarted.add(failure);
        throw failure;
    }
}

/** The most characters of poll answers whose events an exec holds during an outage of the host. */
const MAX_HELD_CHARS = 16 * 1024 * 1024;

/** The new events of one poll, and the size of its answer. */
type PolledEvents = { readonly payloads: readonly unknown[]; readonly chars: number };

/** What an exec gives its caller. During an outage of the host it holds each event. A refusal is a throw, and what it holds is then lost. */
type HoldableOutput = {
    /** Ask the host, when its last confirmation is no longer good. */
    readonly confirm: () => Promise<void>;
    /** The time to the next question. */
    readonly validForMs: () => number;
    readonly give: (polled: PolledEvents) => Promise<void>;
    /** Wait until the host confirms, and give the held events. The end of the command goes out after it. */
    readonly settle: () => Promise<void>;
};

function holdableOutput(execId: string, emit: ExecEmit, deps: ExecDeps, access: ExecAccess | undefined): HoldableOutput {
    const { now } = deps.clock ?? systemClock;
    let askedAtMs = access?.confirmedAtMs ?? 0;
    let confirmed = true;
    let held: PolledEvents[] = [];
    let heldChars = 0;
    let dropped = 0;

    const giveHeld = async (): Promise<void> => {
        if (dropped > 0) {
            const warn = deps.warn ?? ((message: string) => DBOS.logger.warn(message));
            warn(`exec[${execId}]: ${dropped} progress event(s) dropped during an outage of the host; the terminal result is unaffected`);
        }
        const polls = held;
        held = [];
        heldChars = 0;
        dropped = 0;
        for (const { payloads } of polls) for (const payload of payloads) await emit(payload);
    };

    return {
        confirm: async () => {
            if (access === undefined || now() - askedAtMs < ACCESS_VALID_MS) return;
            askedAtMs = now();
            confirmed = await access.check();
            if (confirmed) await giveHeld();
        },
        validForMs: () => (access === undefined ? Infinity : Math.max(0, askedAtMs + ACCESS_VALID_MS - now())),
        give: async (polled) => {
            if (confirmed) {
                for (const payload of polled.payloads) await emit(payload);
                return;
            }
            if (polled.payloads.length === 0) return;
            held.push(polled);
            heldChars += polled.chars;
            while (heldChars > MAX_HELD_CHARS) {
                const oldest = presentFirst(held, "the oldest held poll");
                held.shift();
                heldChars -= oldest.chars;
                dropped += oldest.payloads.length;
            }
        },
        settle: async () => {
            if (confirmed) return;
            await access?.wait();
            confirmed = true;
            await giveHeld();
        },
    };
}

/** A submit that got no answer: the request did not reach sandbox-server, or the answer did not come back. */
type SubmitOutcome = { readonly kind: "accepted" } | { readonly kind: "unreachable"; readonly cause: unknown };

/**
 * POST the command to `/exec` and return after the 202 ack. A non-202 throws.
 * The server dedups on `execId`: a submit of an exec that it already holds
 * returns 202 with the stored status and runs nothing.
 */
async function submitExec(fetchImpl: typeof fetch, ref: SandboxRef, body: SubmitExecBody, authorization: string): Promise<SubmitOutcome> {
    const controller = new AbortController();
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- a deadline guard, not a wait: it aborts the controller of the in-flight submit, and the finally clears it.
    const timer = setTimeout(() => controller.abort(), SUBMIT_HTTP_TIMEOUT_MS);
    try {
        let res: Response;
        try {
            res = await untracedFetch(fetchImpl, `http://${ref.host}:${ref.port}/exec`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization },
                body: JSON.stringify(body),
                signal: controller.signal,
            });
        } catch (cause) {
            return { kind: "unreachable", cause };
        }
        if (res.status !== 202) {
            const { text } = await readBodyUpTo(res, MAX_NOTE_BYTES).catch(() => ({ text: "" }));
            throw Object.assign(new Error(`submitExec: sandbox-server returned ${res.status} for execId=${body.execId}: ${text}`), { statusCode: res.status });
        }
        // Read and discard the ack, so the socket is released.
        await readBodyUpTo(res, MAX_NOTE_BYTES).catch(() => undefined);
        return { kind: "accepted" };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * One poll of `GET /exec/{execId}?since={cursor}`.
 *
 * Never throws: a failed poll is not a failed exec, thus every failure but a
 * 401 is `unavailable` and the loop keeps waiting (bounded by the deadline).
 * A 401 is `refused`: the server refused the exec token.
 */
type PolledSnapshot =
    | { readonly kind: "ok"; readonly raw: string; readonly whole: boolean }
    /** The answer has more than the limit, and events were asked for. It keeps no text: the next request can need the same memory. */
    | { readonly kind: "cut" }
    | { readonly kind: "unavailable"; readonly detail: string }
    | { readonly kind: "refused" };

async function pollOnce(fetchImpl: typeof fetch, ref: SandboxRef, execId: string, cursor: number, authorization: string): Promise<PolledSnapshot> {
    const controller = new AbortController();
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- a deadline guard, not a wait: it aborts the controller of the in-flight poll, and the finally clears it.
    const timer = setTimeout(() => controller.abort(), POLL_HTTP_TIMEOUT_MS);
    try {
        const res = await untracedFetch(fetchImpl, `http://${ref.host}:${ref.port}/exec/${encodeURIComponent(execId)}?since=${cursor}`, {
            method: "GET",
            headers: { authorization },
            signal: controller.signal,
        });
        if (res.status === 401) {
            await readBodyUpTo(res, MAX_NOTE_BYTES).catch(() => undefined);
            return { kind: "refused" };
        }
        if (!res.ok) {
            await readBodyUpTo(res, MAX_NOTE_BYTES).catch(() => undefined);
            return { kind: "unavailable", detail: `status ${res.status}` };
        }
        const { text, whole } = await readBodyUpTo(res, MAX_ANSWER_BYTES);
        if (!whole && cursor !== PAST_EACH_EVENT) return { kind: "cut" };
        return { kind: "ok", raw: text, whole };
    } catch (cause) {
        return { kind: "unavailable", detail: errorMessageOf(cause) ?? textOf(cause) };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Poll until the exec is terminal. Each poll reads
 * `{ status, events, cursor, result? }`, forwards the events past the local
 * cursor through `emit`, and returns `result` once it is there.
 *
 * Consecutive `unavailable` polls arm a backend probe (`liveness.ts`). Only an
 * observably dead machine fails the exec, because the result lives in that
 * machine and nowhere else.
 *
 * Each end of the command is a value, because the caller holds it until the host
 * confirms. A cancel and a refusal of the host end the exec at once, thus they are throws.
 */
async function pollExec(
    ref: SandboxRef,
    execId: string,
    output: HoldableOutput,
    deadlineMs: number,
    deps: ExecDeps,
    authorization: string,
): Promise<Result<ExecResult, Error>> {
    const fetchImpl = deps.fetch ?? fetch;
    const now = deps.clock?.now.bind(deps.clock) ?? systemClock.now.bind(systemClock);
    const wait = deps.clock?.wait.bind(deps.clock) ?? systemClock.wait.bind(systemClock);
    const warn = deps.warn ?? ((message: string) => DBOS.logger.warn(message));
    const isCancelled = deps.isCancelled ?? workflowCancelled;

    let cursor = 0;
    let pollAttempt = 0;
    let lastCancelCheckMs = now();
    const escalation = createEscalationPolicy();

    for (;;) {
        pollAttempt += 1;
        let polled = await pollOnce(fetchImpl, ref, execId, cursor, authorization);
        // The events come before the result and can push it past the limit. The second request asks for no event, and the
        // warning about a hole in the sequence then reports them.
        if (polled.kind === "cut") {
            await output.confirm();
            polled = await pollOnce(fetchImpl, ref, execId, PAST_EACH_EVENT, authorization);
        }
        await output.confirm();
        // The token of a machine does not change, thus a refusal does not pass with time.
        if (polled.kind === "refused") return err(new Error(`exec[${execId}]: sandbox-server refused the exec token of machine ${ref.sandboxId}`));

        if (polled.kind === "ok") {
            const raw = polled.whole ? polled.raw : withoutFileList(polled.raw);
            if (raw === undefined) return err(new Error(`exec[${execId}]: the answer of the sandbox passed ${MAX_ANSWER_BYTES / MIB} MiB before its result`));
            if (!polled.whole) warn(`exec[${execId}]: the list of the files of the command passed ${MAX_ANSWER_BYTES / MIB} MiB and is dropped`);
            const parsed = parsePoll(raw);
            if (parsed.isErr()) return err(parsed.error);
            const resp = parsed.value;
            // Each event is emitted at most once, whatever `since` the server applied.
            const newEvents = resp.events.filter((ev) => ev.seq > cursor);
            // Sequence numbers are contiguous per exec, thus a hole between the local
            // cursor and the next delivered (or high-water) seq proves that the ring
            // shed events before the host saw them.
            const nextSeq = newEvents.length > 0 ? presentFirst(newEvents, "the new sandbox event").seq : resp.cursor > cursor ? resp.cursor + 1 : cursor + 1;
            const lost = nextSeq - cursor - 1;
            if (lost > 0) {
                warn(`exec[${execId}]: ${lost} progress event(s) (seq ${cursor + 1}-${cursor + lost}) lost before delivery; the terminal result is unaffected`);
            }
            // Forwarded before the return, thus trailing progress lands ahead of the result.
            await output.give({ payloads: newEvents.map((ev) => ev.payload), chars: polled.raw.length });
            if (resp.cursor > cursor) cursor = resp.cursor;
            if (resp.result !== undefined) return ok(resp.result.lost === undefined ? resp.result : syntheticFailureResult(execId, "sandbox-replaced"));
        }

        if (deps.isAlive && escalation.onPoll(polled.kind === "ok" ? "ok" : "unavailable")) {
            const verdict = await probeLiveness(deps.isAlive, ref);
            // `alive` (a slow exec) and `inconclusive` (a backend
            // API error) both resume the poll, bounded by the deadline.
            if (verdict.kind === "dead") {
                return ok(syntheticFailureResult(execId, syntheticFailureReason(verdict.passedLimit)));
            }
        }

        // The deadline gate sits AFTER the poll, thus the loop always asks once more
        // before it declares a timeout: a missed poll window is not a slow command.
        const nowMs = now();
        const remainingMs = deadlineMs - nowMs;
        if (remainingMs <= 0) return err(new ExecTimeoutError(execId));

        if (nowMs - lastCancelCheckMs >= CANCEL_CHECK_INTERVAL_MS) {
            lastCancelCheckMs = nowMs;
            if (await isCancelled()) throw new DBOSErrors.DBOSWorkflowCancelledError(DBOS.workflowID ?? execId);
        }

        const intervalMs = pollAttempt <= FAST_POLL_ATTEMPTS ? FAST_POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;
        await wait(Math.min(intervalMs, remainingMs, output.validForMs()));
    }
}

/** The cursor of a request that asks for no event. */
const PAST_EACH_EVENT = Number.MAX_SAFE_INTEGER;

const FILE_LIST_FIELD = ',"provenance":';

/**
 * The start of a poll answer, as a whole answer with no list of files. The server writes the list after the exit code and
 * the output, and JSON escapes each quote of a text, thus the last field name outside a text is the one of the list.
 * `undefined`: the answer was cut before the list.
 */
function withoutFileList(start: string): string | undefined {
    const at = start.lastIndexOf(FILE_LIST_FIELD);
    return at === -1 ? undefined : `${start.slice(0, at)}${FILE_LIST_FIELD}{"truncated":true}}}`;
}

const parsePoll = Result.fromThrowable((raw: string) => parseJsonAs(raw, PollResponseSchema), toThrowable);

/** Read the status of the workflow that runs this exec. Outside a workflow, nothing can cancel it. */
async function workflowCancelled(): Promise<boolean> {
    const workflowId = DBOS.workflowID;
    if (workflowId === undefined) return false;
    const status = await DBOS.getWorkflowStatus(workflowId);
    return status?.status === StatusString.CANCELLED;
}
