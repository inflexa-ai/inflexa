/**
 * Embedding provider.
 *
 * The ONLY file in the harness that imports `openai`. The SDK client is
 * pointed at the gateway base URL of the host; the optional request headers
 * hook of the host gives the headers of each attempt. Embeds with OpenAI
 * `text-embedding-3-small`.
 */

import OpenAI from "openai";
import { ResultAsync, err, ok, okAsync, type Result } from "neverthrow";
import { z } from "zod";

import { scopeWorkloadId, type ResolvableSession } from "../auth/types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { createRetry, failureOf, headersForAttempt, type HookCall } from "./ai-sdk.js";
import { DEFAULT_SUSPEND_ON, type ProviderError, type SuspendOn } from "./errors.js";
import type { ResolveRequestHeaders } from "./request-headers.js";
import type { EmbeddingProvider, FetchLike } from "./types.js";

const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";
/** Vector width of the default model — `text-embedding-3-small` emits 1536-dim vectors. */
const DEFAULT_EMBEDDING_DIMENSIONS = 1536;
/**
 * The {@link EmbeddingProvider.minSimilarity} of `text-embedding-3-small`. In a measurement, 16 of 18 right files were at
 * 0.318 or higher, two were at 0.269 and 0.289, and the searches with no right file reached 0.47. The value is the middle
 * of the gap at 0.289 to 0.318, because a lost file is worse than a weak hit. A host that serves the model under another
 * id, for example with the prefix of a gateway, gives this value itself.
 */
export const TEXT_EMBEDDING_3_SMALL_MIN_SIMILARITY = 0.3;
/**
 * The retries of one embed call: the default count of the OpenAI client. The
 * harness envelope owns them, and the client makes one attempt, thus the
 * request headers hook runs before each attempt and a mapped status is never
 * retried.
 */
const EMBEDDING_MAX_RETRIES = 2;
/** The most bytes of one answer: about 1,000 vectors of 1536 numbers. A caller sends far fewer texts in one call. */
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;

export type EmbeddingProviderDeps = {
    /** Gateway base URL — all embedding traffic is routed through it. */
    readonly baseURL: string;
    /** API token presented to the gateway. */
    readonly token: string;
    /** Embedding model id. Defaults to `text-embedding-3-small`. */
    readonly model?: string;
    /**
     * Vector width the configured model emits, advertised on the returned
     * provider (see {@link EmbeddingProvider.dimensions}). Defaults to the
     * default model's 1536 — a host wiring a non-default `model` supplies
     * the matching width.
     */
    readonly dimensions?: number;
    /**
     * The measured value of the configured model (see {@link EmbeddingProvider.minSimilarity}). Only
     * `text-embedding-3-small` has a default, because the value of one model says nothing about another.
     */
    readonly minSimilarity?: number;
    readonly resolveRequestHeaders?: ResolveRequestHeaders;
    /** Absent, the provider uses `DEFAULT_SUSPEND_ON`. */
    readonly suspendOn?: SuspendOn;
    /** Diagnostics sink for the retry envelope. Defaults to a no-op. */
    readonly logger?: Logger;
    /**
     * `fetch` override. Production omits it (the SDK's default is used);
     * tests inject a fake to feed a recorded response.
     */
    readonly fetch?: FetchLike;
};

/** An answer that the provider refuses before the client reads it. Its text is fixed, thus nothing of the answer picks its class. */
class RefusedAnswer extends Error {}

/**
 * `send` with no redirect, thus the texts and the token go to the configured endpoint only, and with a limit on the answer.
 * It reads the whole answer itself: the client hides a failure of the body of an error status behind that status, and the
 * envelope would then retry it.
 */
function boundedFetch(send: FetchLike): FetchLike {
    return async (input, init) => {
        const response = await send(input, { ...init, redirect: "manual" });
        const { status, statusText, body } = response;
        if (status >= 300 && status < 400) {
            void body?.cancel().catch(() => undefined);
            throw new RefusedAnswer(`the endpoint answered with a redirect (HTTP ${status})`);
        }
        if (body === null) return response;
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        for await (const chunk of body) {
            bytes += chunk.byteLength;
            if (bytes > MAX_ANSWER_BYTES) throw new RefusedAnswer(`the answer is larger than ${MAX_ANSWER_BYTES} bytes`);
            chunks.push(chunk);
        }
        // `fetch` decoded the body, thus these two headers describe bytes that are gone.
        const headers = new Headers(response.headers);
        headers.delete("content-encoding");
        headers.delete("content-length");
        return new Response(Buffer.concat(chunks), { status, statusText, headers });
    };
}

const AnswerSchema = z.object({ data: z.array(z.object({ index: z.number(), embedding: z.array(z.number()) })) });

/** The vectors of an answer in the order of the texts: one of `dimensions` numbers for each of the `count` texts. */
function vectorsOf(answer: unknown, count: number, dimensions: number): Result<number[][], ProviderError> {
    const refusal = (message: string): Extract<ProviderError, { type: "provider" }> => ({ type: "provider", retryable: false, message });
    const parsed = AnswerSchema.safeParse(answer);
    if (!parsed.success) return err(refusal("the embedding endpoint gave an answer that is not a list of vectors"));
    const { data } = parsed.data;
    const incomplete = refusal(`the embedding endpoint did not give one vector for each of ${count} texts`);
    if (data.length !== count) return err(incomplete);
    // The API does not guarantee the order of the answer.
    const byIndex = new Map(data.map(({ index, embedding }) => [index, embedding]));
    const vectors = Array.from({ length: count }, (_, index) => byIndex.get(index)).filter((vector) => vector !== undefined);
    if (vectors.length !== count) return err(incomplete);
    const widths = new Set(vectors.map((vector) => vector.length));
    if (widths.size > 1) return err(refusal("the embedding endpoint gave vectors of different widths"));
    const [width = dimensions] = widths;
    if (width === dimensions) return ok(vectors);
    return err({ ...refusal(`the embedding model gives vectors of ${width} numbers, and the provider declares ${dimensions}`), vectorWidth: width });
}

export function createEmbeddingProvider(deps: EmbeddingProviderDeps): EmbeddingProvider {
    const client = new OpenAI({
        baseURL: deps.baseURL,
        apiKey: deps.token,
        maxRetries: 0,
        fetch: boundedFetch(deps.fetch ?? fetch),
    });
    const model = deps.model ?? DEFAULT_EMBEDDING_MODEL;
    const dimensions = deps.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
    const minSimilarity = deps.minSimilarity ?? (model === DEFAULT_EMBEDDING_MODEL ? TEXT_EMBEDDING_3_SMALL_MIN_SIMILARITY : undefined);
    const suspendOn = deps.suspendOn ?? DEFAULT_SUSPEND_ON;
    const logger = deps.logger ?? createNoopLogger();

    function embed(texts: readonly string[], session: ResolvableSession, signal?: AbortSignal): ResultAsync<number[][], ProviderError> {
        if (texts.length === 0) return okAsync([]);

        const { scope } = session;
        const workload = `${scope.kind}:${scope.kind === "project" ? scope.projectId : scopeWorkloadId(scope)}`;
        const run = async (): Promise<Result<number[][], ProviderError>> => {
            const hookCall: HookCall = { unsettled: false };
            const retry = createRetry(signal, logger, EMBEDDING_MAX_RETRIES, suspendOn, hookCall);
            try {
                signal?.throwIfAborted();
                const response = await retry(async () => {
                    const headers = await headersForAttempt(deps.resolveRequestHeaders, session, hookCall);
                    try {
                        return await client.embeddings.create({ model, input: [...texts], encoding_format: "float" }, { headers, signal });
                    } catch (e) {
                        // The client reports each error of `fetch` as a lost connection, which the envelope retries.
                        throw e instanceof OpenAI.APIConnectionError && e.cause instanceof RefusedAnswer ? e.cause : e;
                    }
                });
                return vectorsOf(response, texts.length, dimensions);
            } catch (e) {
                // A rejection of the hook is a defect of the host, and it passes through with no change.
                if (hookCall.unsettled) throw e;
                // The reason of an abort can be a timeout, which reads as an outage. The caller stopped this call, thus no retry helps.
                if (signal?.aborted === true)
                    return err({ type: "provider", retryable: false, message: `the caller stopped the embedding for ${workload}`, cause: e });
                return err(failureOf(e, workload, suspendOn));
            }
        };
        return new ResultAsync(run());
    }

    return { embed, dimensions, minSimilarity };
}
