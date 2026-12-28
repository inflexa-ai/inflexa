import { errorOf, errorMessageOf } from "../../lib/thrown.js";
import { textOf } from "../../lib/unknown-text.js";
import { setTimeout as timerSleep } from "node:timers/promises";

import { z } from "zod";

export type SourceHttpOptions = {
    readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
    /**
     * Admission gate wrapped around each network attempt, the body included — a
     * rate limiter, a concurrency semaphore, or both. The request timeout is armed *inside* it,
     * so time an attempt spends queueing is never charged against the timeout.
     */
    readonly schedule?: <T>(operation: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
    readonly timeoutMs?: number;
    readonly maxRetries?: number;
    readonly retryDelayMs?: number;
    /** Ceiling on any single retry wait, including one a server asks for via `Retry-After`. */
    readonly maxRetryDelayMs?: number;
    readonly sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
};

export type SourceHttpResult<T> =
    | { readonly status: "ok"; readonly value: T }
    | { readonly status: "no_data"; readonly detail: string }
    | { readonly status: "unavailable"; readonly detail: string };

/** A `fetch` throws it for a request that no other try can repair. */
export class RefusedRequestError extends Error {}

const RETRYABLE_STATUSES = new Set([429, 503]);

function cancellationReason(signal: AbortSignal): Error {
    return errorOf(signal.reason) ?? new DOMException("The operation was aborted", "AbortError");
}

async function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
    if (signal === undefined) {
        await timerSleep(ms);
        return;
    }
    if (signal.aborted) throw cancellationReason(signal);
    // The node wait's abort rejection is a fresh AbortError instead of the signal's
    // reason under the Bun test runtime, so the catch restores this contract's reason.
    await timerSleep(ms, undefined, { signal }).catch(() => {
        throw cancellationReason(signal);
    });
}

function retryAfterMilliseconds(response: Response): number | undefined {
    const value = response.headers.get("retry-after")?.trim();
    if (!value) return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

async function request(url: string, options: SourceHttpOptions, signal: AbortSignal | undefined, init: RequestInit): Promise<SourceHttpResult<string>> {
    if (signal?.aborted) throw cancellationReason(signal);
    const timeoutMs = options.timeoutMs ?? 15_000;
    const maxRetries = options.maxRetries ?? 0;
    const retryDelayMs = options.retryDelayMs ?? 1_000;
    const maxRetryDelayMs = options.maxRetryDelayMs ?? Number.POSITIVE_INFINITY;
    const schedule = options.schedule ?? (<T>(operation: () => Promise<T>): Promise<T> => operation());
    const sleep = options.sleep ?? delay;
    const fetcher = options.fetch ?? globalThis.fetch;
    const backoff = (attempt: number): number => Math.min(maxRetryDelayMs, retryDelayMs * 2 ** attempt);

    for (let attempt = 0; ; attempt += 1) {
        let timeout: AbortSignal | undefined;
        try {
            const { response, body } = await schedule(async () => {
                timeout = AbortSignal.timeout(timeoutMs);
                const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
                const fetched = await fetcher(url, { ...init, signal: combined });
                if (fetched.ok) return { response: fetched, body: await fetched.text() };
                await fetched.body?.cancel();
                return { response: fetched, body: "" };
            }, signal);
            if (RETRYABLE_STATUSES.has(response.status) && attempt < maxRetries) {
                await sleep(Math.min(maxRetryDelayMs, retryAfterMilliseconds(response) ?? backoff(attempt)), signal);
                continue;
            }
            if (response.status === 404 || response.status === 400 || response.status === 406) {
                return { status: "no_data", detail: `HTTP ${response.status}` };
            }
            if (!response.ok) return { status: "unavailable", detail: `HTTP ${response.status}` };
            return { status: "ok", value: body };
        } catch (error) {
            if (signal?.aborted) throw cancellationReason(signal);
            if (timeout?.aborted) return { status: "unavailable", detail: `request timed out after ${timeoutMs}ms` };
            if (attempt < maxRetries && !(error instanceof RefusedRequestError)) {
                await sleep(backoff(attempt), signal);
                continue;
            }
            return { status: "unavailable", detail: errorMessageOf(error) ?? textOf(error) };
        }
    }
}

export async function requestJson<S extends z.ZodType>(
    url: string,
    schema: S,
    options: SourceHttpOptions,
    signal?: AbortSignal,
    init: RequestInit = {},
): Promise<SourceHttpResult<z.infer<S>>> {
    const response = await request(url, options, signal, init);
    if (response.status !== "ok") return response;
    try {
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the schema of the source parses the value at once.
        const parsed = schema.safeParse(JSON.parse(response.value));
        if (!parsed.success) return { status: "unavailable", detail: `response schema mismatch: ${parsed.error.issues[0]?.message ?? "unknown"}` };
        return { status: "ok", value: parsed.data };
    } catch (error) {
        return { status: "unavailable", detail: `invalid JSON response: ${errorMessageOf(error) ?? textOf(error)}` };
    }
}

export function requestText(url: string, options: SourceHttpOptions, signal?: AbortSignal, init: RequestInit = {}): Promise<SourceHttpResult<string>> {
    return request(url, options, signal, init);
}
