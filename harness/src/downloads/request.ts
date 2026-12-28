/**
 * The guarded requests of a download.
 *
 * Each hop must be HTTPS, and each address of its host must be public. A request resolves the name, classifies each
 * address, and then connects to a classified address. Thus a second resolution cannot give the connection a different
 * address.
 */

import { createHash, type Hash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { open, type FileHandle } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import { parseHTML } from "linkedom";
import { err, ok, type Result } from "neverthrow";

import { formatBytes } from "../input-scan/scan.js";
import { htmlNestingDepth, MAX_HTML_NESTING } from "../lib/html-nesting.js";
import { errorMessageOf } from "../lib/thrown.js";
import { HARNESS_USER_AGENT } from "../tools/lib/api-utils.js";
import { isGuardedAddress } from "../tools/research/guarded-address.js";
import { isKnownHost, withoutTrailingDot } from "./known-hosts.js";

const MAX_REDIRECTS = 5;
const IDLE_TIMEOUT_MS = 120_000;
const MAX_TRIES = 4;
const RETRY_BASE_MS = 500;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** One resolved address of a host. */
export type ResolvedAddress = { readonly address: string; readonly family: number };

/** The response of one hop: the status, the headers, and the body stream. */
export type DownloadResponse = { readonly status: number; readonly headers: IncomingHttpHeaders; readonly body: Readable };

export type DownloadRequestOptions = {
    readonly headers: Record<string, string>;
    /** The classified address that the connection must use. */
    readonly address: ResolvedAddress;
    readonly signal: AbortSignal;
};

/** How a download reaches the network. A test gives a local server, a fixed resolution, and no pause. */
export type NetworkOpts = {
    readonly resolveHost: (hostname: string) => Promise<readonly ResolvedAddress[]>;
    readonly request: (url: URL, options: DownloadRequestOptions) => Promise<DownloadResponse>;
    readonly pause: (ms: number, signal: AbortSignal) => Promise<void>;
};

function httpsGet(url: URL, options: DownloadRequestOptions): Promise<DownloadResponse> {
    const { address, family } = options.address;
    return new Promise((resolve, reject) => {
        const request = httpsRequest(url, {
            // A pooled socket can carry a connection to an address that this hop did not classify.
            agent: false,
            headers: options.headers,
            signal: options.signal,
            timeout: IDLE_TIMEOUT_MS,
            lookup: (_hostname, lookupOptions, callback) => {
                if (lookupOptions.all === true) callback(null, [{ address, family }]);
                else callback(null, address, family);
            },
        });
        request.on("timeout", () => request.destroy(new Error(`the server sent no data for ${IDLE_TIMEOUT_MS / 1000} s`)));
        request.on("error", reject);
        request.on("response", (response) => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: response }));
        request.end();
    });
}

export const DEFAULT_NETWORK_OPTS: NetworkOpts = {
    resolveHost: async (hostname) => {
        const family = isIP(hostname);
        if (family !== 0) return [{ address: hostname, family }];
        return dnsLookup(hostname, { all: true });
    },
    request: httpsGet,
    pause: (ms, signal) => sleep(ms, undefined, { signal }),
};

/** The host of a URL in the form that the list of known hosts compares. */
export function hostOf(url: URL): string {
    const bare = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
    return withoutTrailingDot(bare.toLowerCase());
}

const CREDENTIAL_NAMES = new Set(["sig", "sas", "key", "auth", "pwd", "jwt"]);
const CREDENTIAL_WORDS = ["signature", "token", "secret", "password", "credential", "authorization", "apikey", "api_key", "api-key", "access_key", "accesskey"];

function isCredentialName(name: string): boolean {
    const lower = name.toLowerCase();
    return CREDENTIAL_NAMES.has(lower) || CREDENTIAL_WORDS.some((word) => lower.includes(word));
}

/** The URL as a result, a record, and an ask show it: with no user name, no password, and no value of a credential parameter. */
export function shownUrl(url: URL): string {
    const names = new Set([...url.searchParams.keys()].filter(isCredentialName));
    if (names.size === 0 && url.username === "" && url.password === "") return url.toString();
    const shown = new URL(url);
    shown.username = "";
    shown.password = "";
    for (const name of names) shown.searchParams.set(name, "REDACTED");
    return shown.toString();
}

/** A name that can be one path segment of the download folder. */
export function isSafeSegment(segment: string): boolean {
    return segment !== "" && segment !== "." && segment !== ".." && !segment.includes("/") && !segment.includes("\\") && !segment.includes("\0");
}

/** The file name of a `Content-Disposition` header, when it names a name that can be one segment. */
export function dispositionName(header: string | undefined): string | undefined {
    if (header === undefined) return undefined;
    const params = new Map<string, string>();
    for (const part of header.split(";")) {
        const equals = part.indexOf("=");
        if (equals !== -1) params.set(part.slice(0, equals).trim().toLowerCase(), part.slice(equals + 1).trim());
    }
    let name: string | undefined;
    const extended = params.get("filename*");
    // The extended form is `charset'language'percent-encoded-name`.
    const encoded = extended?.slice(extended.lastIndexOf("'") + 1);
    if (encoded !== undefined && encoded !== "") {
        try {
            name = decodeURIComponent(encoded);
        } catch {
            name = undefined;
        }
    }
    const plain = params.get("filename");
    if (name === undefined && plain !== undefined) name = plain.length >= 2 && plain.startsWith('"') && plain.endsWith('"') ? plain.slice(1, -1) : plain;
    return name !== undefined && isSafeSegment(name) && name.length <= 255 ? name : undefined;
}

export function firstHeader(headers: IncomingHttpHeaders, name: string): string | undefined {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value;
}

/**
 * The response of the first address that connects, in the order of the resolution. A host can resolve to an address
 * that this machine has no route to, for example an IPv6 address on a network with IPv4 only, thus a failure before a
 * response tries the next address. Each address passed the guard before this call.
 */
async function requestFirstReachable(
    url: URL,
    addresses: readonly ResolvedAddress[],
    options: Omit<DownloadRequestOptions, "address">,
    network: NetworkOpts,
): Promise<DownloadResponse> {
    let failure: unknown = new Error(`the host ${hostOf(url)} has no address`);
    for (const address of addresses) {
        try {
            return await network.request(url, { ...options, address });
        } catch (cause) {
            if (options.signal.aborted) throw cause;
            failure = cause;
        }
    }
    throw failure;
}

/** Why a request gave no body. `missing` is the URL that answered 404, after the redirects. */
export type RequestFailure = { readonly reason: string; readonly status?: number; readonly missing?: URL };

type OpenedResponse = DownloadResponse & { readonly url: URL };

export type RequestHeaders = Readonly<Record<string, string>>;

/**
 * One request with its redirects. The headers of `headersOf` depend on the host of the hop, thus a credential never
 * follows a redirect to another host. A connection that fails rejects.
 */
async function openResponse(
    start: URL,
    headersOf: (host: string) => RequestHeaders,
    network: NetworkOpts,
    signal: AbortSignal,
): Promise<Result<OpenedResponse, RequestFailure>> {
    let current = start;
    for (let redirects = 0; ; redirects += 1) {
        if (current.protocol !== "https:") return err({ reason: `a redirect goes to ${shownUrl(current)}, which does not use HTTPS` });
        // The client of Node sends the user name and the password of a URL as a Basic credential.
        if (current.username !== "" || current.password !== "") return err({ reason: `a redirect to ${hostOf(current)} carries credentials` });
        const host = hostOf(current);
        const addresses = await network.resolveHost(host);
        if (addresses.length === 0) return err({ reason: `the host ${host} has no address` });
        if (addresses.some((entry) => isGuardedAddress(entry.address))) {
            return err({ reason: `the host ${host} has an internal address (loopback, private, link-local, or reserved)` });
        }
        const headers = { "user-agent": HARNESS_USER_AGENT, "accept-encoding": "identity", ...headersOf(host) };
        const response = await requestFirstReachable(current, addresses, { headers, signal }, network);
        const location = firstHeader(response.headers, "location");
        if (!REDIRECT_STATUSES.has(response.status) || location === undefined) return ok({ ...response, url: current });
        response.body.destroy();
        if (redirects >= MAX_REDIRECTS) return err({ reason: `the URL redirects more than ${MAX_REDIRECTS} times` });
        try {
            current = new URL(location, current);
        } catch {
            return err({ reason: "a redirect names an address that is not a valid URL" });
        }
    }
}

/** NCBI answers 403 for a request that it sheds, and for a folder with no index. */
function isShedding(status: number, host: string): boolean {
    return status === 429 || status >= 500 || (status === 403 && isKnownHost(host, ["nih.gov"]));
}

function statusFailure(response: OpenedResponse): RequestFailure {
    const reason = `the server answered HTTP ${response.status}`;
    return response.status === 404 ? { reason, status: 404, missing: response.url } : { reason, status: response.status };
}

/** A failure of the local disk, which no new request repairs. */
class DiskError extends Error {}

/** A failure that another try can repair, for {@link withTries}. */
type TryOutcome<T> = { readonly kind: "settled"; readonly result: Result<T, RequestFailure> } | { readonly kind: "again"; readonly failure: RequestFailure };

/** Run `attempt` at most {@link MAX_TRIES} times, with a pause that doubles. A thrown error of the network is a failure that another try can repair. */
async function withTries<T>(network: NetworkOpts, signal: AbortSignal, attempt: () => Promise<TryOutcome<T>>): Promise<Result<T, RequestFailure>> {
    for (let tries = 1; ; tries += 1) {
        let failure: RequestFailure;
        try {
            const outcome = await attempt();
            if (outcome.kind === "settled") return outcome.result;
            failure = outcome.failure;
        } catch (cause) {
            if (signal.aborted || cause instanceof DiskError) throw cause;
            failure = { reason: `the transfer broke: ${errorMessageOf(cause) ?? "unknown error"}` };
        }
        if (tries === MAX_TRIES) return err(failure);
        await network.pause(RETRY_BASE_MS * 2 ** (tries - 1), signal);
    }
}

/** The body of a page or of an API answer as text, at most `maxBytes`, with the rules of a download. */
export function readText(
    start: URL,
    maxBytes: number,
    network: NetworkOpts,
    signal: AbortSignal,
    headersOf: (host: string) => RequestHeaders = () => ({}),
): Promise<Result<{ readonly url: URL; readonly text: string; readonly whole: boolean }, RequestFailure>> {
    return withTries(network, signal, async () => {
        const opened = await openResponse(start, headersOf, network, signal);
        if (opened.isErr()) return { kind: "settled", result: err(opened.error) };
        const response = opened.value;
        if (response.status !== 200) {
            response.body.destroy();
            const failure = statusFailure(response);
            return isShedding(response.status, hostOf(response.url)) ? { kind: "again", failure } : { kind: "settled", result: err(failure) };
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response.body) {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
            chunks.push(bytes);
            size += bytes.length;
            if (size > maxBytes) break;
        }
        response.body.destroy();
        const text = Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8");
        return { kind: "settled", result: ok({ url: response.url, text, whole: size <= maxBytes }) };
    });
}

const FETCH_MAX_BYTES = 5 * 1024 * 1024;

/**
 * A `fetch` for GET requests with the rules of a download: HTTPS and a public address at each hop. A refusal rejects, and
 * it opens no connection. A body past {@link FETCH_MAX_BYTES} rejects too.
 */
export function guardedFetch(network: NetworkOpts): (url: string, init: RequestInit) => Promise<Response> {
    return async (url, { headers, signal }) => {
        const opened = await openResponse(new URL(url), () => Object.fromEntries(new Headers(headers)), network, signal ?? new AbortController().signal);
        if (opened.isErr()) throw new Error(opened.error.reason);
        const { status, body } = opened.value;
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const raw of body) {
            const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
            size += chunk.length;
            if (size > FETCH_MAX_BYTES) throw new Error(`the answer is over ${formatBytes(FETCH_MAX_BYTES)}`);
            chunks.push(chunk);
        }
        return new Response(Buffer.concat(chunks), { status });
    };
}

/** The size that the server declares for a URL, or `undefined` when it declares none or does not answer. */
export async function declaredSize(url: URL, network: NetworkOpts, signal: AbortSignal): Promise<number | undefined> {
    try {
        const opened = await openResponse(url, () => ({}), network, signal);
        if (opened.isErr()) return undefined;
        opened.value.body.destroy();
        return opened.value.status === 200 ? lengthOf(opened.value.headers) : undefined;
    } catch (cause) {
        if (signal.aborted) throw cause;
        return undefined;
    }
}

function lengthOf(headers: IncomingHttpHeaders): number | undefined {
    const length = Number.parseInt(firstHeader(headers, "content-length") ?? "", 10);
    return Number.isFinite(length) && length >= 0 ? length : undefined;
}

/** The bytes that the transfers and the extractions of one call can still add. */
export class ByteAllowance {
    private used = 0;

    constructor(
        private readonly maxFileBytes: number | undefined,
        private readonly maxCallBytes: number | undefined,
    ) {}

    /** The reason that a file of `bytes`, after `pending` bytes that do not count yet, breaks a limit, or `undefined`. */
    refusal(bytes: number, pending = 0): string | undefined {
        if (this.maxFileBytes !== undefined && bytes > this.maxFileBytes) {
            return `the file is over the limit of one file, ${formatBytes(this.maxFileBytes)}`;
        }
        if (this.maxCallBytes !== undefined && this.used + pending + bytes > this.maxCallBytes) {
            return `the download is over the ${formatBytes(this.maxCallBytes)} that the download folder can still take`;
        }
        return undefined;
    }

    take(bytes: number): void {
        this.used += bytes;
    }

    /** Give back the bytes of a file that does not stay, for example an archive after its extraction. */
    giveBack(bytes: number): void {
        this.used -= bytes;
    }
}

/** A file that a transfer or an extraction wrote. `sha256` is 64 lowercase hex digits. */
export type WrittenFile = { readonly sizeBytes: number; readonly sha256: string };

type FilePart = { readonly start: number; readonly total: number | undefined };

function countOf(text: string | undefined): number | undefined {
    const count = Number(text === "" ? undefined : text);
    return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

/** The place of a part in its file, from `bytes {start}-{end}/{total}`. A server can declare no total, as `*`. */
function partOf(headers: IncomingHttpHeaders): FilePart | undefined {
    const [unit, place = ""] = (firstHeader(headers, "content-range") ?? "").split(" ");
    const [range = "", declared] = place.split("/");
    const start = countOf(range.split("-")[0]);
    const total = countOf(declared);
    if (unit !== "bytes" || start === undefined || (total === undefined && declared !== "*")) return undefined;
    return { start, total };
}

/** The bytes of one file on disk, and what a `Range` request needs to continue them. */
class PartialFile {
    size = 0;
    private hash: Hash = createHash("sha256");
    /** The size of the complete file, when a response declared it. */
    total: number | undefined;
    /** The header that `If-Range` sends back: a strong ETag, else the modification time. */
    private validator: { readonly name: "etag" | "last-modified"; readonly value: string } | undefined;

    constructor(private readonly handle: FileHandle) {}

    resumeHeaders(): RequestHeaders {
        return this.size > 0 && this.validator !== undefined ? { range: `bytes=${this.size}-`, "if-range": this.validator.value } : {};
    }

    /**
     * Continue with a part only when it is the part that the last request asked for, of the same version of the file.
     * Each complete response starts the file again. `false`: the response is another part, and its bytes are not usable.
     */
    async begin(response: DownloadResponse): Promise<boolean> {
        if (response.status === 206) {
            const part = partOf(response.headers);
            if (part === undefined || !this.continues(response, part)) {
                await this.restart();
                return false;
            }
            this.total ??= part.total;
            return true;
        }
        await this.restart();
        this.total = lengthOf(response.headers);
        const etag = firstHeader(response.headers, "etag");
        const modified = firstHeader(response.headers, "last-modified");
        if (etag !== undefined && !etag.startsWith("W/")) this.validator = { name: "etag", value: etag };
        else if (modified !== undefined) this.validator = { name: "last-modified", value: modified };
        return true;
    }

    private continues(response: DownloadResponse, part: FilePart): boolean {
        if (this.size === 0 || this.validator === undefined || part.start !== this.size) return false;
        const version = firstHeader(response.headers, this.validator.name);
        if (version !== undefined && version !== this.validator.value) return false;
        // With no size from a response, nothing tells that the last part is the end of the file.
        if (part.total === undefined) return this.total !== undefined;
        return this.total === undefined || part.total === this.total;
    }

    async restart(): Promise<void> {
        this.size = 0;
        this.hash = createHash("sha256");
        this.total = undefined;
        this.validator = undefined;
        await this.handle.truncate(0);
    }

    async append(chunk: Buffer): Promise<void> {
        try {
            for (let offset = 0; offset < chunk.length;) {
                const { bytesWritten } = await this.handle.write(chunk, offset, chunk.length - offset, this.size + offset);
                offset += bytesWritten;
            }
        } catch (cause) {
            throw new DiskError(errorMessageOf(cause) ?? "the disk refused a write", { cause });
        }
        this.size += chunk.length;
        this.hash.update(chunk);
    }

    digest(): string {
        return this.hash.digest("hex");
    }
}

export type TransferArgs = {
    readonly url: URL;
    /** The host path of the partial file. The caller removes it after a failure. */
    readonly to: string;
    readonly allowance: ByteAllowance;
    readonly network: NetworkOpts;
    readonly signal: AbortSignal;
    readonly onBytes: (written: number, total: number | undefined) => void;
};

/**
 * Transfer one URL into a file, and hash its bytes while they arrive. A transfer that breaks continues with a `Range`
 * request. The bytes count against the allowance after the transfer completes.
 */
export async function transferFile(args: TransferArgs): Promise<Result<WrittenFile & { readonly headers: IncomingHttpHeaders }, RequestFailure>> {
    const { url, allowance, network, signal, onBytes } = args;
    const handle = await open(args.to, "w");
    try {
        const file = new PartialFile(handle);
        const headers = await withTries<IncomingHttpHeaders>(network, signal, async () => {
            const opened = await openResponse(url, () => file.resumeHeaders(), network, signal);
            if (opened.isErr()) return { kind: "settled", result: err(opened.error) };
            const response = opened.value;
            if (response.status !== 200 && response.status !== 206) {
                response.body.destroy();
                const failure = statusFailure(response);
                if (response.status !== 416) {
                    return isShedding(response.status, hostOf(response.url)) ? { kind: "again", failure } : { kind: "settled", result: err(failure) };
                }
                await file.restart();
                return { kind: "again", failure };
            }
            if (!(await file.begin(response))) {
                response.body.destroy();
                return { kind: "again", failure: { reason: "the server gave a part of the file that the request did not ask for" } };
            }
            const { total } = file;
            const declared = total === undefined ? undefined : allowance.refusal(total);
            if (declared !== undefined) {
                response.body.destroy();
                return { kind: "settled", result: err({ reason: declared }) };
            }
            onBytes(file.size, total);
            for await (const raw of response.body) {
                const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
                const refusal = allowance.refusal(file.size + chunk.length);
                if (refusal !== undefined) {
                    response.body.destroy();
                    return { kind: "settled", result: err({ reason: refusal }) };
                }
                await file.append(chunk);
                onBytes(file.size, total);
            }
            if (total !== undefined && file.size !== total) {
                return { kind: "again", failure: { reason: `the transfer ended after ${file.size} of ${total} bytes` } };
            }
            return { kind: "settled", result: ok(response.headers) };
        });
        if (headers.isErr()) return err(headers.error);
        allowance.take(file.size);
        return ok({ sizeBytes: file.size, sha256: file.digest(), headers: headers.value });
    } catch (cause) {
        if (cause instanceof DiskError) return err({ reason: `the file did not reach the disk: ${cause.message}` });
        throw cause;
    } finally {
        await handle.close();
    }
}

/**
 * The stream of a body with the rules of a download, for a tarball that is read while it arrives. A stream cannot
 * continue, thus only the request has more tries.
 */
export function openStream(
    url: URL,
    headersOf: (host: string) => RequestHeaders,
    network: NetworkOpts,
    signal: AbortSignal,
): Promise<Result<Readable, RequestFailure>> {
    return withTries(network, signal, async () => {
        const opened = await openResponse(url, headersOf, network, signal);
        if (opened.isErr()) return { kind: "settled", result: err(opened.error) };
        const response = opened.value;
        if (response.status === 200) return { kind: "settled", result: ok(response.body) };
        response.body.destroy();
        const failure = statusFailure(response);
        return isShedding(response.status, hostOf(response.url)) ? { kind: "again", failure } : { kind: "settled", result: err(failure) };
    });
}

const LISTING_MAX_BYTES = 512 * 1024;
const LISTING_MAX_NAMES = 100;

/** The entries that a folder page links to: a name, or a name with `/` for a folder. Each link that leaves the folder is out, and a page past the nesting bound gives none. */
export function listingNames(html: string): string[] {
    if (htmlNestingDepth(html) > MAX_HTML_NESTING) return [];
    const names = new Set<string>();
    const { document } = parseHTML(html);
    for (const anchor of document.querySelectorAll("a[href]")) {
        const raw = (anchor.getAttribute("href") ?? "").split("#")[0]?.split("?")[0] ?? "";
        if (raw === "" || raw.startsWith("/") || raw.startsWith("..") || raw.includes("://") || raw.startsWith("mailto:")) continue;
        let name: string;
        try {
            name = decodeURIComponent(raw);
        } catch {
            continue;
        }
        const [segment, ...rest] = name.split("/").filter((part) => part !== "");
        if (segment === undefined || rest.length > 0) continue;
        names.add(name.endsWith("/") ? `${segment}/` : segment);
    }
    return [...names];
}

/**
 * The reason of a 404 with the entries of the folder of the URL, thus a URL that is close to right corrects itself with
 * the next call. A folder that does not answer, or that lists nothing, leaves the reason as it is.
 */
export async function withFolderListing(failure: RequestFailure, network: NetworkOpts, signal: AbortSignal): Promise<string> {
    if (failure.missing === undefined) return failure.reason;
    const parent = new URL("./", failure.missing);
    parent.search = "";
    const page = await readText(parent, LISTING_MAX_BYTES, network, signal);
    if (page.isErr()) return failure.reason;
    const names = listingNames(page.value.text);
    if (names.length === 0) return failure.reason;
    const shown = names.slice(0, LISTING_MAX_NAMES);
    const more = names.length > shown.length ? `, and ${names.length - shown.length} more` : "";
    return `${failure.reason}. The folder ${shownUrl(page.value.url)} holds: ${shown.join(", ")}${more}`;
}
