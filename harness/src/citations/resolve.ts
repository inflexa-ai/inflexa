import { DEFAULT_NETWORK_OPTS, guardedFetch, type NetworkOpts } from "../downloads/request.js";
import { errorMessageOf, errorOf } from "../lib/thrown.js";
import { textOf } from "../lib/unknown-text.js";
import { aggregateCitationResolution } from "./aggregate.js";
import { BoundedTtlCache } from "../lib/cache.js";
import { createArxivCitationClient } from "./clients/arxiv.js";
import { notApplicableOutcome, sourceOutcome } from "./clients/common.js";
import { createCrossrefClient } from "./clients/crossref.js";
import { createDoiRegistryClient } from "./clients/doi-registry.js";
import { createPubmedCitationClient } from "./clients/pubmed.js";
import { createSemanticScholarCitationClient } from "./clients/semantic-scholar.js";
import { DEFAULT_MATCH_CONFIG, type CitationMatchConfig } from "./match.js";
import { citationLookupKey, normalizeCitation } from "./normalize.js";
import { planCitationSources } from "./plan.js";
import { createRateLimitSchedule, type RateLimitConfig, type RateLimitRuntime } from "../lib/rate-limit.js";
import { presentAt, presentFind, presentFirst, presentGet } from "../lib/present.js";
import type { SourceHttpOptions } from "../literature/sources/http.js";
import {
    CitationInputSchema,
    type CitationInput,
    type CitationKeys,
    type CitationResolutionResult,
    type CitationResolveOptions,
    type CitationResolver,
    type CitationSource,
    type CitationSourceClient,
    type CitationSourceOutcome,
    type CitationSourceRequest,
    type RegistrationAgencyEvidence,
} from "./types.js";

const SOURCE_PLAN_VERSION = "citation-plan-v1";
const SOURCE_ORDER: readonly CitationSource[] = ["doi_registry", "crossref", "pubmed", "arxiv", "semantic_scholar"];

const DEFAULT_RATE_LIMITS: Record<CitationSource, RateLimitConfig> = {
    doi_registry: { maxConcurrency: 2, requestsPerSecond: 5, maxRetries: 2, maxRetryDelayMs: 5_000 },
    // Crossref permits one request at a time to a caller that gives no contact address.
    crossref: { maxConcurrency: 1, requestsPerSecond: 5, maxRetries: 2, maxRetryDelayMs: 5_000 },
    pubmed: { maxConcurrency: 3, requestsPerSecond: 3, maxRetries: 2, maxRetryDelayMs: 5_000 },
    arxiv: { maxConcurrency: 1, requestsPerSecond: 1, maxRetries: 2, maxRetryDelayMs: 10_000 },
    semantic_scholar: { maxConcurrency: 1, requestsPerSecond: 1, maxRetries: 2, maxRetryDelayMs: 10_000 },
};

export type CitationResolverSourceConfig = Partial<RateLimitConfig> & {
    readonly enabled?: boolean;
};

export type CitationResolverConfig = {
    readonly maxBatchSize?: number;
    readonly timeoutMs?: number;
    readonly cache?: {
        readonly maximum?: number;
        readonly positiveTtlMs?: number;
        readonly negativeTtlMs?: number;
    };
    readonly match?: Partial<CitationMatchConfig>;
    readonly sources?: Partial<Record<CitationSource, CitationResolverSourceConfig>>;
    readonly crossref?: {
        readonly mailto?: string;
        readonly userAgent?: string;
    };
};

export type CitationResolverDependencies = RateLimitRuntime & {
    readonly fetch?: typeof globalThis.fetch;
    readonly clients?: readonly CitationSourceClient[];
    /** How a request to doi.org and its redirects reach the network. Absent: the network of the downloads. */
    readonly network?: NetworkOpts;
};

type PendingCitation = {
    readonly input: CitationInput;
    readonly normalized: ReturnType<typeof normalizeCitation>;
    readonly plans: ReturnType<typeof planCitationSources>;
};

function mergedRateLimit(source: CitationSource, config: CitationResolverConfig): RateLimitConfig {
    return { ...DEFAULT_RATE_LIMITS[source], ...config.sources?.[source] };
}

function createDefaultClients(config: CitationResolverConfig, deps: CitationResolverDependencies): CitationSourceClient[] {
    const runtime: RateLimitRuntime = { now: deps.now, sleep: deps.sleep };
    const http = (source: CitationSource): SourceHttpOptions => {
        const limits = mergedRateLimit(source, config);
        return {
            fetch: deps.fetch,
            timeoutMs: config.timeoutMs,
            sleep: deps.sleep,
            schedule: createRateLimitSchedule(limits, runtime),
            maxRetries: limits.maxRetries,
            maxRetryDelayMs: limits.maxRetryDelayMs,
        };
    };
    const crossref = http("crossref");
    return [
        // The owner of a DOI selects where doi.org redirects to.
        createDoiRegistryClient({
            ...http("doi_registry"),
            fetch: deps.fetch ?? guardedFetch(deps.network ?? DEFAULT_NETWORK_OPTS),
            metadataSchedule: crossref.schedule,
        }),
        createCrossrefClient({
            ...crossref,
            mailto: config.crossref?.mailto,
            userAgent: config.crossref?.userAgent,
        }),
        createPubmedCitationClient(http("pubmed")),
        createArxivCitationClient(http("arxiv")),
        createSemanticScholarCitationClient(http("semantic_scholar")),
    ];
}

function cacheable(outcomes: readonly CitationSourceOutcome[]): "positive" | "negative" | undefined {
    if (outcomes.some((outcome) => outcome.status === "unavailable")) return undefined;
    return outcomes.some((outcome) => outcome.records.length > 0) ? "positive" : "negative";
}

function abortReason(signal: AbortSignal): Error {
    return errorOf(signal.reason) ?? new DOMException("The operation was aborted", "AbortError");
}

function withCallerSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal === undefined) return promise;
    if (signal.aborted) return Promise.reject(abortReason(signal));
    return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => reject(abortReason(signal));
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error: unknown) => {
                signal.removeEventListener("abort", onAbort);
                // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the rejection reason is the thrown value itself; the awaiter reads its identity, and a wrapper would erase it.
                reject(error);
            },
        );
    });
}

/**
 * Read the DOI registry's outcome as evidence about the registration agency.
 *
 * The registry runs first in `SOURCE_ORDER`, so every later source sees its
 * result. Only a named agency is a finding; every other shape — the registry
 * disabled, unreachable, or silent on the agency — leaves ownership unknown.
 */
function registrationAgencyEvidence(outcome: CitationSourceOutcome | undefined): RegistrationAgencyEvidence {
    if (outcome === undefined) return { status: "undetermined", detail: "the DOI registry was not consulted" };
    const evidence = outcome.identifierEvidence;
    if (evidence?.registrationAgency !== undefined) return { status: "determined", agency: evidence.registrationAgency };
    if (evidence?.exists === false) return { status: "absent" };
    return { status: "undetermined", detail: outcome.detail ?? `the DOI registry returned ${outcome.status}` };
}

/**
 * Run one source over the requests routed to it, keeping its failures its own.
 *
 * A source that throws, or that answers a batch with the wrong number of
 * outcomes, is an unavailable source — the same operational state as an HTTP
 * failure — not a failed batch. Caller cancellation still propagates.
 */
async function runSource(client: CitationSourceClient, requests: readonly CitationSourceRequest[], signal?: AbortSignal): Promise<CitationSourceOutcome[]> {
    const unavailable = (request: CitationSourceRequest, detail: string): CitationSourceOutcome =>
        sourceOutcome(client.source, request.plan.operation, "unavailable", 0, [], detail);
    const describe = (error: unknown): string => errorMessageOf(error) ?? textOf(error);

    if (client.resolveMany === undefined) {
        const settled = await Promise.allSettled(requests.map((request) => client.resolve(request, signal)));
        if (signal?.aborted) throw abortReason(signal);
        return settled.map((outcome, index) =>
            outcome.status === "fulfilled"
                ? outcome.value
                : unavailable(presentAt(requests, index, "the request for the settled outcome"), describe(outcome.reason)),
        );
    }

    try {
        const resolved = await client.resolveMany(requests, signal);
        if (resolved.length === requests.length) return [...resolved];
        return requests.map((request) => unavailable(request, `${client.source} returned ${resolved.length} outcomes for ${requests.length} requests`));
    } catch (error) {
        if (signal?.aborted) throw abortReason(signal);
        return requests.map((request) => unavailable(request, describe(error)));
    }
}

export function createCitationResolver(config: CitationResolverConfig = {}, deps: CitationResolverDependencies = {}): CitationResolver {
    const clients = new Map((deps.clients ?? createDefaultClients(config, deps)).map((client) => [client.source, client]));
    const now = deps.now ?? Date.now;
    const cacheConfig = {
        maximum: config.cache?.maximum ?? 500,
        positiveTtlMs: config.cache?.positiveTtlMs ?? 15 * 60_000,
        negativeTtlMs: config.cache?.negativeTtlMs ?? 2 * 60_000,
    };
    const cache = new BoundedTtlCache<readonly CitationSourceOutcome[]>(cacheConfig.maximum, now);
    const inFlight = new Map<string, Promise<readonly CitationSourceOutcome[]>>();
    const matchConfig: CitationMatchConfig = { ...DEFAULT_MATCH_CONFIG, ...config.match };
    const maxBatchSize = config.maxBatchSize ?? 200;

    const keyFor = (input: CitationInput): string => `${SOURCE_PLAN_VERSION}:${citationLookupKey(input)}`;

    async function resolveUncachedBatch(entries: readonly PendingCitation[], signal?: AbortSignal, keys?: CitationKeys): Promise<CitationSourceOutcome[][]> {
        const outcomes = entries.map(() => new Map<CitationSource, CitationSourceOutcome>());
        for (const source of SOURCE_ORDER) {
            const sourceConfig = config.sources?.[source];
            const client = clients.get(source);
            const requests: CitationSourceRequest[] = [];
            const requestIndices: number[] = [];
            for (let index = 0; index < entries.length; index += 1) {
                const entry = presentAt(entries, index, "the pending citation entry");
                const entryOutcomes = presentAt(outcomes, index, "the outcome map of the pending citation entry");
                const plan = presentFind(entry.plans, (candidate) => candidate.source === source, `the plan for ${source}`);
                if (!plan.applicable || sourceConfig?.enabled === false || client === undefined) {
                    entryOutcomes.set(
                        source,
                        sourceConfig?.enabled === false
                            ? notApplicableOutcome({ ...plan, applicable: false, operation: "none", reason: "source disabled by resolver configuration" })
                            : client === undefined
                              ? notApplicableOutcome({ ...plan, applicable: false, operation: "none", reason: "source client unavailable" })
                              : notApplicableOutcome(plan),
                    );
                    continue;
                }
                requests.push({
                    input: entry.input,
                    normalized: entry.normalized,
                    plan,
                    registrationAgency: registrationAgencyEvidence(entryOutcomes.get("doi_registry")),
                    keys,
                });
                requestIndices.push(index);
            }
            if (requests.length === 0 || client === undefined) continue;
            const resolved = await runSource(client, requests, signal);
            for (let requestIndex = 0; requestIndex < resolved.length; requestIndex += 1) {
                const entryIndex = presentAt(requestIndices, requestIndex, "the entry index of the request");
                presentAt(outcomes, entryIndex, "the outcome map of the pending citation entry").set(
                    source,
                    presentAt(resolved, requestIndex, "the resolved outcome"),
                );
            }
        }
        return entries.map((entry, index) =>
            SOURCE_ORDER.map(
                (source) =>
                    presentAt(outcomes, index, "the outcome map of the pending citation entry").get(source) ??
                    notApplicableOutcome(presentFind(entry.plans, (plan) => plan.source === source, `the plan for ${source}`)),
            ),
        );
    }

    async function resolveMany(inputs: readonly CitationInput[], options: CitationResolveOptions = {}): Promise<CitationResolutionResult[]> {
        if (inputs.length > maxBatchSize) throw new Error(`citation batch size ${inputs.length} exceeds configured maximum ${maxBatchSize}`);
        if (inputs.length === 0) return [];
        const parsed = inputs.map((input) => CitationInputSchema.parse(input));
        const uniqueOrder: string[] = [];
        const firstByKey = new Map<string, CitationInput>();
        for (const input of parsed) {
            const key = keyFor(input);
            if (!firstByKey.has(key)) {
                uniqueOrder.push(key);
                firstByKey.set(key, input);
            }
        }

        const pending = new Map<string, Promise<readonly CitationSourceOutcome[]>>();
        const uncached: Array<{ readonly key: string; readonly entry: PendingCitation }> = [];
        for (const key of uniqueOrder) {
            const cached = cache.get(key);
            if (cached !== undefined) {
                pending.set(key, Promise.resolve(cached));
                continue;
            }
            const running = inFlight.get(key);
            if (running !== undefined) {
                pending.set(key, running);
                continue;
            }
            const input = presentGet(firstByKey, key, "the first input for the lookup key");
            const normalized = normalizeCitation(input);
            uncached.push({ key, entry: { input, normalized, plans: planCitationSources(input, normalized) } });
        }

        if (uncached.length > 0) {
            const batch = resolveUncachedBatch(
                uncached.map(({ entry }) => entry),
                options.signal,
                options.keys,
            );
            for (let index = 0; index < uncached.length; index += 1) {
                const { key } = presentAt(uncached, index, "the uncached entry");
                const one = batch.then((results) => presentAt(results, index, "the outcome batch of the uncached entry"));
                const tracked = one.then(
                    (outcomes) => {
                        const kind = cacheable(outcomes);
                        if (kind !== undefined) cache.set(key, outcomes, kind === "positive" ? cacheConfig.positiveTtlMs : cacheConfig.negativeTtlMs);
                        inFlight.delete(key);
                        return outcomes;
                    },
                    (error: unknown) => {
                        inFlight.delete(key);
                        throw error;
                    },
                );
                inFlight.set(key, tracked);
                pending.set(key, tracked);
            }
        }

        const outcomesByKey = new Map<string, readonly CitationSourceOutcome[]>();
        await Promise.all(
            uniqueOrder.map(async (key) => {
                outcomesByKey.set(key, await withCallerSignal(presentGet(pending, key, "the pending promise for the lookup key"), options.signal));
            }),
        );
        // Aggregated per input, never per shared lookup: comparisons and the
        // verdict they drive belong to the caller's own supplied metadata.
        return parsed.map((input) =>
            aggregateCitationResolution(
                input,
                normalizeCitation(input),
                presentGet(outcomesByKey, keyFor(input), "the outcomes for the lookup key"),
                matchConfig,
            ),
        );
    }

    return {
        resolveOne: async (input, options = {}) => presentFirst(await resolveMany([input], options), "the single resolution"),
        resolveMany,
    };
}
