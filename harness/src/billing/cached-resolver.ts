/**
 * Generic single-flight LRU+TTL resolver.
 *
 * Resolves an input to a value via `fetch`, caching success only behind a
 * bounded LRU with per-entry TTL. The TTL counts from the start of the fetch,
 * thus no caller gets an answer that is older than the TTL when it asks.
 * Concurrent callers for the same key coalesce onto one in-flight fetch of that
 * age and share its outcome. An `err` is never cached:
 * a host that gates spend per caller must see every refusal again, and a
 * cached refusal or a cached transient fault would outlive its cause. A fetch
 * that rejects is a defect: it is not cached, it clears its in-flight slot,
 * and the rejection passes through. Callers supply their own key formula,
 * fetch+validate step, and (optionally) cache hit/miss metrics; this module
 * owns eviction, coalescing, and expiry — the deep, drift-prone plumbing.
 */

import { ResultAsync, ok, type Result } from "neverthrow";

export type CachedResolverMetrics = {
    onHit(): void;
    /** Recorded once per upstream fetch — coalesced callers do not count. */
    onMiss(): void;
};

export type CachedResolverConfig<In, Out, E> = {
    readonly ttlMs: number;
    readonly maxEntries: number;
    readonly keyFn: (input: In) => string;
    readonly fetch: (input: In) => ResultAsync<Out, E>;
    readonly metrics?: CachedResolverMetrics;
};

export function createCachedResolver<In, Out, E>(cfg: CachedResolverConfig<In, Out, E>): (input: In) => ResultAsync<Out, E> {
    type Entry = {
        readonly value: Out;
        readonly expiresAt: number;
    };
    // Map insertion order doubles as LRU recency: a hit re-inserts the key at
    // the tail; eviction drops the head (oldest).
    const cache = new Map<string, Entry>();
    const inflight = new Map<string, { readonly promise: Promise<Result<Out, E>>; readonly expiresAt: number }>();

    function readFresh(key: string): Entry | undefined {
        const entry = cache.get(key);
        if (!entry) return undefined;
        if (entry.expiresAt <= Date.now()) {
            cache.delete(key);
            return undefined;
        }
        cache.delete(key);
        cache.set(key, entry);
        return entry;
    }

    function store(key: string, value: Out, expiresAt: number): void {
        if ((cache.get(key)?.expiresAt ?? 0) > expiresAt) return;
        cache.delete(key);
        cache.set(key, { value, expiresAt });
        while (cache.size > cfg.maxEntries) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
        }
    }

    async function resolve(input: In): Promise<Result<Out, E>> {
        const key = cfg.keyFn(input);

        const fresh = readFresh(key);
        if (fresh !== undefined) {
            cfg.metrics?.onHit();
            return ok(fresh.value);
        }

        const pending = inflight.get(key);
        if (pending !== undefined && pending.expiresAt > Date.now()) return pending.promise;

        cfg.metrics?.onMiss();
        const expiresAt = Date.now() + cfg.ttlMs;
        const promise = (async () => {
            const fetched = await cfg.fetch(input);
            if (fetched.isOk()) store(key, fetched.value, expiresAt);
            return fetched;
        })();

        const question = { promise, expiresAt };
        inflight.set(key, question);
        try {
            return await promise;
        } finally {
            if (inflight.get(key) === question) inflight.delete(key);
        }
    }

    return (input) => new ResultAsync(resolve(input));
}
