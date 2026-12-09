import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

import { err, ok, type Result } from "neverthrow";

import { messageOf } from "./cause.ts";
import { withinDeadline } from "./timer.ts";

/**
 * `fetch` for each request that carries a credential to a model endpoint. A redirect is not followed, because `fetch`
 * keeps a custom header such as `x-api-key` on a redirect to a different host, and a redirect can name an address that
 * {@link checkEndpointHost} refuses. The 3xx is then the answer, and each caller reads it as an endpoint that did not give
 * the answer. A base URL that redirects, also from `http` to `https`, must be written as its target.
 */
export function fetchModelEndpoint(url: string, init: RequestInit = {}): Promise<Response> {
    return fetch(url, { ...init, redirect: "manual" });
}

/**
 * True for a host name of the URL parser that names this machine: `localhost` and each `*.localhost` name (RFC 6761
 * reserves them for loopback, thus no lookup decides them), `127.0.0.1`, and `[::1]`. The parser keeps the brackets of
 * an IPv6 literal.
 */
export function isLoopbackHost(hostname: string): boolean {
    return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** Why {@link checkEndpointHost} refuses a host: an address that no model endpoint uses, or a name that did not resolve. */
export type HostRefusal = { readonly type: "refused" | "unresolved"; readonly reason: string };

/** The addresses of a host name. Real: the lookup of the system resolver. */
export type ResolveHost = (name: string) => Promise<readonly string[]>;

/** The production {@link ResolveHost}: each address that the system resolver gives for `name`. */
async function resolveHost(name: string): Promise<readonly string[]> {
    const addresses = await lookup(name, { all: true });
    return addresses.map((entry) => entry.address);
}

/** A class of address that no model endpoint uses, with the phrase of a refusal and its IPv4 and IPv6 ranges. */
type RefusedClass = {
    readonly phrase: string;
    /** What the person does instead, or `null`. */
    readonly remedy: string | null;
    readonly ipv4: readonly (readonly [string, number])[];
    readonly ipv6: readonly (readonly [string, number])[];
};

// The check takes the first class that holds an address, thus broadcast comes before reserved, which holds it, and a
// refusal names the narrower class.
const REFUSED_CLASSES: readonly RefusedClass[] = [
    { phrase: "an unspecified address", remedy: null, ipv4: [["0.0.0.0", 8]], ipv6: [["::", 128]] },
    { phrase: "a link-local address", remedy: null, ipv4: [["169.254.0.0", 16]], ipv6: [] },
    // An mDNS `.local` name of a machine on the local network resolves to a link-local IPv6 address too.
    {
        phrase: "a link-local address",
        remedy: "For a machine on the local network, write its IPv4 address in the base URL.",
        ipv4: [],
        ipv6: [["fe80::", 10]],
    },
    { phrase: "a multicast address", remedy: null, ipv4: [["224.0.0.0", 4]], ipv6: [["ff00::", 8]] },
    { phrase: "the broadcast address", remedy: null, ipv4: [["255.255.255.255", 32]], ipv6: [] },
    { phrase: "a reserved address", remedy: null, ipv4: [["240.0.0.0", 4]], ipv6: [] },
    // The metadata services of the major clouds outside 169.254.0.0/16 (Alibaba Cloud, the IPv6 ones of AWS and Google
    // Cloud), in ranges that the policy permits.
    {
        phrase: "a cloud metadata address",
        remedy: null,
        ipv4: [["100.100.100.200", 32]],
        ipv6: [
            ["fd00:ec2::254", 128],
            ["fd20:ce::254", 128],
        ],
    },
];

/** The NAT64 form (`64:ff9b::/96`) of an IPv4 range, which a DNS64 resolver gives for an IPv4 address. */
function nat64(address: string, prefix: number): readonly [string, number] {
    const [a = 0, b = 0, c = 0, d = 0] = address.split(".").map(Number);
    return [`64:ff9b::${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`, 96 + prefix];
}

// A `BlockList` also matches an IPv4-mapped IPv6 address (`::ffff:a9fe:a9fe`) against an IPv4 rule.
const REFUSED: readonly (readonly [RefusedClass, BlockList])[] = REFUSED_CLASSES.map((refusedClass) => {
    const { ipv4, ipv6 } = refusedClass;
    const list = new BlockList();
    for (const [address, prefix] of ipv4) {
        list.addSubnet(address, prefix, "ipv4");
        list.addSubnet(...nat64(address, prefix), "ipv6");
    }
    for (const [address, prefix] of ipv6) list.addSubnet(address, prefix, "ipv6");
    return [refusedClass, list] as const;
});

/** The class of `address` that no model endpoint uses, `null` for an address that a request can reach, or `"not_ip"`. */
function addressClassOf(address: string): RefusedClass | null | "not_ip" {
    // A link-local IPv6 address of a lookup carries its zone (`fe80::1%en0`), which `BlockList` does not match.
    const bare = address.split("%")[0] ?? address;
    const family = isIP(bare);
    if (family === 0) return "not_ip";
    const type = family === 4 ? "ipv4" : "ipv6";
    return REFUSED.find(([, list]) => list.check(bare, type))?.[0] ?? null;
}

/** The upper bound on the lookup of a host. A lookup past it is refused. */
const LOOKUP_TIMEOUT_MS = 5_000;

/**
 * Refuse the host of `baseURL` when it is, or resolves to, an address that no model endpoint uses: link-local (the
 * cloud metadata address of most clouds), unspecified, multicast, broadcast, reserved, or a different cloud metadata
 * address. Loopback and private ranges pass, because a local Ollama and a company gateway are endpoints. A loopback
 * name ({@link isLoopbackHost}) passes with no lookup. Gives the reason of a refusal, for the client that named the host.
 *
 * The check reads the addresses of its own lookup. `fetch` resolves the name again, thus a name that answers a
 * different address to the second lookup passes. The policy is defense in depth: the same routes run a helper command
 * of the client. A URL that does not parse or names no host, an address that is not an IP address, a lookup that fails,
 * and a lookup past `lookupTimeoutMs` are refused, because a name that the check cannot read can answer the lookup of `fetch`. The
 * refusal of a lookup is `unresolved`, thus a caller that sends no request now can let it pass.
 */
export async function checkEndpointHost(
    baseURL: string,
    resolve: ResolveHost = resolveHost,
    lookupTimeoutMs: number = LOOKUP_TIMEOUT_MS,
): Promise<Result<void, HostRefusal>> {
    const url = URL.parse(baseURL);
    if (url === null || url.hostname === "") return err({ type: "refused", reason: "The base URL is not a URL with a host." });
    if (isLoopbackHost(url.hostname)) return ok(undefined);
    // `URL` keeps the brackets of an IPv6 literal.
    const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
    const refusal = (address: string, refused: RefusedClass): Result<void, HostRefusal> =>
        err({
            type: "refused",
            reason:
                `${address === host ? `The host ${host}` : `The host ${host} resolves to ${address}, which`} is ${refused.phrase}. ` +
                "The server sends no request to a link-local, unspecified, multicast, broadcast, reserved, or cloud metadata address." +
                (refused.remedy === null ? "" : ` ${refused.remedy}`),
        });
    const literal = addressClassOf(host);
    if (literal !== "not_ip") return literal === null ? ok(undefined) : refusal(host, literal);
    const unresolved = (why: string): Result<void, HostRefusal> => err({ type: "unresolved", reason: `The host ${host} did not resolve${why}.` });
    const lookedUp = resolve(host).then(
        (addresses): readonly string[] | string => (addresses.length === 0 ? "it has no address" : addresses),
        (cause: unknown) => messageOf(cause),
    );
    const looked = await withinDeadline(lookedUp, lookupTimeoutMs, { unref: true });
    if (looked.kind === "timeout") return unresolved(` within ${lookupTimeoutMs / 1000} s`);
    const addresses = looked.value;
    if (typeof addresses === "string") return unresolved(`: ${addresses}`);
    for (const address of addresses) {
        const refused = addressClassOf(address);
        if (refused === "not_ip") return unresolved(`: ${address} is not an IP address`);
        if (refused !== null) return refusal(address, refused);
    }
    return ok(undefined);
}
