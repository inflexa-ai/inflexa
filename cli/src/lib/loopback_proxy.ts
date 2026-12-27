import { LOOPBACK_HOST } from "./env.ts";

/**
 * Make this process's proxy-bypass env cover loopback before any request to a program of
 * this machine. With `HTTP_PROXY`/`HTTPS_PROXY` set (corporate proxies) and no loopback
 * `NO_PROXY` entry, Bun's fetch routes even `http://127.0.0.1:<port>` requests through
 * the proxy (verified empirically). The local embedding server would never answer, and the
 * proxy would get the token and each request of the local Inflexa server. An empty `proxy`
 * option of fetch does not turn the proxy off.
 *
 * Both `NO_PROXY` and `no_proxy` spellings are honored by different tools and Bun may
 * consult either; a user's corp-bypass entry can live in just one. So compute the
 * UNION of entries across both spellings, add the loopback hosts, and write that same
 * union back to BOTH — mutating each spelling independently could leave one without
 * the user's corp host. Whichever spelling Bun's fetch prefers, no previously honored
 * entry is shadowed and loopback is always bypassed.
 *
 * Mutating our own process env is deliberate: it is the one channel that also reaches the
 * fetch of the harness embedding client without adding configuration surface. (lib/env.ts's
 * sole-reader convention governs config READS; this is a targeted mutation with the
 * invariant documented here.) Assignment only, never delete-then-set: after a
 * `delete process.env.NO_PROXY`, Bun (verified on 1.4.2) stops propagating later
 * NO_PROXY assignments to fetch's proxy resolution — plain read-append-assign works.
 */
export function ensureLoopbackProxyBypass(): void {
    /* oxlint-disable no-restricted-properties -- env.ts owns config READS; this is the deliberate
       loopback-bypass MUTATION of the ambient proxy env (rationale in the JSDoc above). */
    const union = new Set<string>();
    for (const name of ["NO_PROXY", "no_proxy"] as const) {
        for (const entry of (process.env[name] ?? "").split(",")) {
            const trimmed = entry.trim();
            if (trimmed.length > 0) union.add(trimmed);
        }
    }
    for (const host of [LOOPBACK_HOST, "localhost"]) union.add(host);
    const merged = [...union].join(",");
    process.env.NO_PROXY = merged;
    process.env.no_proxy = merged;
    /* oxlint-enable no-restricted-properties */
}
