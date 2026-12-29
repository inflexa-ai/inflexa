/**
 * The recorded-response suite of `web_fetch`.
 *
 * The guard tests run two ways. A real local server listens on a guarded
 * address (`127.0.0.1`, `localhost`, `[::1]`), so the literal path and the
 * lookup path cross the real `node:http` client, and the server counts that no
 * request reached it. Every address a test machine owns is guarded, thus the
 * unguarded paths, the redirects, the rebinding case, and the whole body suite
 * run through an injected hop that serves recorded bodies, with an injected
 * lookup where a test needs a controlled address set. No test reaches the
 * network.
 */

import { buildInflatingPdf, buildPdf } from "../../../lib/test/pdf-fixture.js";
import { setTimeout as sleep } from "node:timers/promises";

import { createServer, type Server } from "node:http";
import { EventEmitter } from "node:events";
import { isIP } from "node:net";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";

import { makeSession } from "../../../providers/__fixtures__/session.js";
import type { ToolContext } from "../../define-tool.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { HARNESS_USER_AGENT } from "../../lib/api-utils.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { type KeptToolOutput, type ToolOutputStore } from "../../../loop/tool-output.js";
import { createReadToolOutputTool } from "../../read-tool-output.js";
import {
    createWebFetchTool,
    type WebFetchHopRequest,
    type WebFetchHopRequestHandle,
    type WebFetchHopRequestOptions,
    type WebFetchHopResponse,
    type WebFetchLookup,
    type WebFetchOutput,
    type WebFetchToolDeps,
} from "../web-fetch.js";
import { htmlNestingDepth } from "../../../lib/html-nesting.js";
import { presentAt } from "../../../lib/present.js";

type RecordedHop = {
    readonly status: number;
    readonly headers?: Record<string, string | string[] | undefined>;
    readonly body?: string | Buffer;
    readonly hang?: boolean;
    /** The request never answers, so only an abort or a timeout can end the hop. */
    readonly silent?: boolean;
};

class RecordedResponse extends EventEmitter implements WebFetchHopResponse {
    readonly statusCode: number | undefined;
    readonly headers: Record<string, string | string[] | undefined>;

    constructor(recording: RecordedHop) {
        super();
        this.statusCode = recording.status;
        this.headers = recording.headers ?? {};
        const body = recording.body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(recording.body) ? recording.body : Buffer.from(recording.body);
        setImmediate(() => {
            this.emit("data", body);
            this.emit("end");
        });
    }

    destroy(): void {}
}

class RecordedRequest extends EventEmitter implements WebFetchHopRequestHandle {
    constructor(
        private readonly recording: RecordedHop,
        private readonly hostname: string,
        private readonly lookup: WebFetchHopRequestOptions["lookup"],
    ) {
        super();
    }

    end(): void {
        setImmediate(() => {
            if (this.recording.silent) return;
            if (this.recording.hang) {
                this.emit("timeout");
                return;
            }
            // The real client resolves a name through the lookup of the hop and never
            // resolves a literal host, so the recorded hop answers the same way.
            if (this.lookup === undefined || isIP(this.hostname) !== 0) {
                this.emit("response", new RecordedResponse(this.recording));
                return;
            }
            this.lookup(this.hostname, {}, (error, address) => {
                if (error) {
                    this.emit("error", error);
                    return;
                }
                if (typeof address !== "string") {
                    this.emit("error", new Error("the lookup answered an address list where one address was asked for"));
                    return;
                }
                this.emit("response", new RecordedResponse(this.recording));
            });
        });
    }

    destroy(error?: Error): void {
        if (error !== undefined) setImmediate(() => this.emit("error", error));
    }
}

type HopLog = {
    readonly urls: string[];
    readonly options: WebFetchHopRequestOptions[];
    readonly events: string[];
};

/** One recorded hop per URL string; `*` answers every URL that holds no entry. */
function recordedHopRequest(byUrl: Record<string, RecordedHop>, log: HopLog): WebFetchHopRequest {
    return (url, options) => {
        log.urls.push(url.toString());
        log.options.push(options);
        log.events.push(`hop:${url.hostname}${url.pathname}`);
        const recording = byUrl[url.toString()] ?? byUrl["*"] ?? { status: 200, body: Buffer.alloc(0) };
        return new RecordedRequest(recording, url.hostname, options.lookup);
    };
}

function emptyHopLog(): HopLog {
    return { urls: [], options: [], events: [] };
}

/** A lookup that answers a fixed list of addresses per call, in call order. */
function lookupAnswering(perCall: ReadonlyArray<readonly { address: string; family: number }[]>): WebFetchLookup {
    let call = 0;
    return (hostname, _options, callback) => {
        const addresses = presentAt(perCall, Math.min(call, perCall.length - 1));
        call += 1;
        setImmediate(() => callback(null, [...addresses]));
    };
}

const PUBLIC = [{ address: "93.184.216.34", family: 4 }] as const;
const PRIVATE = [{ address: "10.0.0.7", family: 4 }] as const;

function makeCtx(signal?: AbortSignal): ToolContext {
    return { ...makeToolContext(signal).ctx, invocationId: "invoke-1" };
}

async function fetchUrl(url: string, deps: WebFetchToolDeps = {}, ctx: ToolContext = makeCtx()): Promise<WebFetchOutput> {
    const tool = createWebFetchTool(deps);
    const input = tool.inputSchema.parse({ url });
    return (await tool.execute(input, ctx))._unsafeUnwrap();
}

type LocalServer = {
    readonly server: Server;
    readonly port: number;
    /** The count of the requests that reached the server. */
    readonly requests: number;
    close(): Promise<void>;
};

async function startLocalServer(host: "127.0.0.1" | "localhost" | "::1"): Promise<LocalServer> {
    let requests = 0;
    const server = createServer((_request, response) => {
        requests += 1;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("local server body");
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, host, () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("expected a local address");
    const { port } = address;
    return {
        server,
        port,
        get requests() {
            return requests;
        },
        close: () => new Promise<void>((resolve, reject) => server.close((error) => (error === undefined ? resolve() : reject(error)))),
    };
}

describe("web_fetch — the tool shape", () => {
    const tool = createWebFetchTool();

    it("names the URL of a call", () => {
        expect(tool.id).toBe("web_fetch");
        expect(tool.describeCall?.({ url: "https://example.org/page" })).toBe("https://example.org/page");
    });

    it("bounds the URL input", () => {
        expect(tool.inputSchema.safeParse({}).success).toBe(false);
        expect(tool.inputSchema.safeParse({ url: "" }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ url: `https://example.org/${"a".repeat(3000)}` }).success).toBe(false);
    });
});

describe("web_fetch — the guard", () => {
    it("fetches a public URL", async () => {
        const hop = emptyHopLog();
        const output = await fetchUrl("http://example.test/page", {
            hopRequest: recordedHopRequest(
                { "http://example.test/page": { status: 200, headers: { "content-type": "text/plain" }, body: "public body" } },
                hop,
            ),
            lookup: lookupAnswering([PUBLIC]),
        });

        expect(output).toMatchObject({ status: "ok", text: "public body", finalUrl: "http://example.test/page" });
        const headers = hop.options[0]?.headers ?? {};
        expect(headers).toMatchObject({ "user-agent": HARNESS_USER_AGENT, "Accept-Encoding": "identity" });
        expect(headers.Accept).toContain("text/html");
    });

    it("asks the name resolution for every address and answers the address shape the options request", async () => {
        const askedForAll: boolean[] = [];
        const hop = emptyHopLog();
        const output = await fetchUrl("http://shape.test/a", {
            hopRequest: recordedHopRequest({ "http://shape.test/a": { status: 200, headers: { "content-type": "text/plain" }, body: "shaped" } }, hop),
            lookup: (_hostname, options, callback) => {
                askedForAll.push(options.all);
                setImmediate(() => callback(null, [...PUBLIC]));
            },
        });

        expect(output).toMatchObject({ status: "ok", text: "shaped" });
        expect(askedForAll).toEqual([true]);
    });

    it("refuses a guarded literal through the real client, and the local server gets no request", async () => {
        const local = await startLocalServer("127.0.0.1");
        try {
            const output = await fetchUrl(`http://127.0.0.1:${local.port}/page`);

            expect(output.status).toBe("refused");
            expect(output.text).toContain(`http://127.0.0.1:${local.port}`);
            expect(local.requests).toBe(0);
        } finally {
            await local.close();
        }
    });

    it("refuses a name that resolves to a guarded address, through the real lookup, and the local server gets no request", async () => {
        const local = await startLocalServer("127.0.0.1");
        try {
            const output = await fetchUrl(`http://localhost:${local.port}/page`);

            expect(output.status).toBe("refused");
            expect(output.text).toContain(`http://localhost:${local.port}`);
            expect(local.requests).toBe(0);
        } finally {
            await local.close();
        }
    });

    it("refuses the [::1] literal through the real client, and the local server gets no request", async () => {
        const local = await startLocalServer("::1");
        try {
            const output = await fetchUrl(`http://[::1]:${local.port}/page`);

            expect(output.status).toBe("refused");
            expect(local.requests).toBe(0);
        } finally {
            await local.close();
        }
    });

    it("refuses a link-local, a private, and an IPv4-mapped literal before any hop", async () => {
        const urls = ["http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/x", "http://[::ffff:169.254.169.254]/x"];
        for (const url of urls) {
            const hop = emptyHopLog();
            const output = await fetchUrl(url, { hopRequest: recordedHopRequest({}, hop) });

            expect(output.status).toBe("refused");
            expect(hop.urls).toEqual([]);
        }
    });

    it("refuses each guarded literal of the issue, and asks nothing", async () => {
        for (const url of ["http://127.0.0.1:9/x", "http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/x", "http://[::1]:9/x"]) {
            const output = await fetchUrl(url);

            expect(Object.keys(output)).toEqual(["status", "text"]);
            expect(output.status).toBe("refused");
            expect(output.text).toContain("internal address");
        }
    });

    it("refuses a guarded name through the lookup path", async () => {
        const output = await fetchUrl("http://guarded-name.test/x", { hopRequest: recordedHopRequest({}, emptyHopLog()), lookup: lookupAnswering([PRIVATE]) });

        expect(output.status).toBe("refused");
        expect(output.text).toContain("http://guarded-name.test:80");
    });

    it("refuses a rebinding name: a public first resolution passes, a private second resolution refuses", async () => {
        const hop = emptyHopLog();
        const deps = {
            hopRequest: recordedHopRequest({ "http://rebind.test/a": { status: 200, headers: { "content-type": "text/plain" }, body: "first" } }, hop),
            lookup: lookupAnswering([PUBLIC, PRIVATE]),
        };

        const first = await fetchUrl("http://rebind.test/a", deps);
        expect(first).toMatchObject({ status: "ok", text: "first" });

        const second = await fetchUrl("http://rebind.test/a", deps);
        expect(second.status).toBe("refused");
    });

    it("refuses a resolution whose second address is guarded before any connect", async () => {
        const hop = emptyHopLog();
        const output = await fetchUrl("http://twofaces.test/a", {
            hopRequest: recordedHopRequest({ "http://twofaces.test/a": { status: 200, headers: { "content-type": "text/plain" }, body: "never read" } }, hop),
            lookup: lookupAnswering([[...PUBLIC, { address: "192.168.5.5", family: 4 }]]),
        });

        expect(output.status).toBe("refused");
        expect(hop.urls).toEqual(["http://twofaces.test/a"]);
    });

    it("names the origin with its port in the refusal", async () => {
        const output = await fetchUrl("http://10.0.0.1:81/a", { hopRequest: recordedHopRequest({}, emptyHopLog()) });

        expect(output.status).toBe("refused");
        expect(output.text).toContain("http://10.0.0.1:81");
    });

    it("names no password in the refusal of a user:pass URL", async () => {
        const output = await fetchUrl("http://user:secret@127.0.0.1:9/page");

        expect(output.status).toBe("refused");
        expect(output.text).not.toContain("secret");
    });

    it("hops with a URL that holds no credentials", async () => {
        const hop = emptyHopLog();
        const output = await fetchUrl("http://user:pass@example.test/page", {
            hopRequest: recordedHopRequest({ "http://example.test/page": { status: 200, headers: { "content-type": "text/plain" }, body: "clean" } }, hop),
            lookup: lookupAnswering([PUBLIC]),
        });

        expect(output).toMatchObject({ status: "ok", text: "clean", finalUrl: "http://example.test/page" });
        expect(hop.urls).toEqual(["http://example.test/page"]);
    });

    it("refuses a redirect to a guarded address, and sends no hop to it", async () => {
        const hop = emptyHopLog();
        const output = await fetchUrl("http://public.test/start", {
            hopRequest: recordedHopRequest(
                {
                    "http://public.test/start": { status: 302, headers: { location: "http://169.254.169.254/target" } },
                    "http://169.254.169.254/target": { status: 200, headers: { "content-type": "text/plain" }, body: "redirect target body" },
                },
                hop,
            ),
            lookup: lookupAnswering([PUBLIC]),
        });

        expect(output.status).toBe("refused");
        expect(output.text).toContain("http://169.254.169.254:80");
        expect(hop.urls).toEqual(["http://public.test/start"]);
    });

    it("refuses a scheme that is not http or https, and an invalid URL", async () => {
        expect(await fetchUrl("file:///etc/passwd")).toMatchObject({ status: "unsupported_scheme", scheme: "file:" });
        expect(await fetchUrl("ftp://example.org/x")).toMatchObject({ status: "unsupported_scheme", scheme: "ftp:" });
        expect(await fetchUrl("not a url")).toMatchObject({ status: "invalid_url" });
    });

    it("returns an HTTP error status as a normal result", async () => {
        const output = await fetchUrl("https://example.test/gone", {
            hopRequest: recordedHopRequest({ "https://example.test/gone": { status: 500, body: "boom" } }, emptyHopLog()),
            lookup: lookupAnswering([PUBLIC]),
        });

        expect(output).toMatchObject({ status: "http_error", httpStatus: 500 });
    });

    it("follows five redirects and refuses the sixth with a result that names the limit", async () => {
        const chain = (count: number): Record<string, RecordedHop> => {
            const byUrl: Record<string, RecordedHop> = {};
            for (let i = 0; i < count; i++) byUrl[`http://example.test/r${i}`] = { status: 302, headers: { location: `http://example.test/r${i + 1}` } };
            byUrl[`http://example.test/r${count}`] = { status: 200, headers: { "content-type": "text/plain" }, body: "chain end" };
            return byUrl;
        };
        const deps = (byUrl: Record<string, RecordedHop>): WebFetchToolDeps => ({
            hopRequest: recordedHopRequest(byUrl, emptyHopLog()),
            lookup: lookupAnswering([PUBLIC]),
        });

        const five = await fetchUrl("http://example.test/r0", deps(chain(5)));
        expect(five).toMatchObject({ status: "ok", text: "chain end", finalUrl: "http://example.test/r5" });

        const six = await fetchUrl("http://example.test/r0", deps(chain(6)));
        expect(six.status).toBe("redirect_limit");
        expect(six.status === "redirect_limit" && six.text).toContain("5");
    });

    it("destroys the hop and fails normally on a hop timeout, with the 120 s per-hop bound", async () => {
        const hop = emptyHopLog();
        const output = await fetchUrl("http://slow.test/x", {
            hopRequest: recordedHopRequest({ "http://slow.test/x": { status: 200, hang: true } }, hop),
            lookup: lookupAnswering([PUBLIC]),
        });

        expect(output.status).toBe("request_failed");
        expect(output.status === "request_failed" && output.detail).toContain("timed out");
        expect(hop.options[0]?.timeoutMs).toBe(120_000);
    });

    it("propagates an abort of the turn", async () => {
        const controller = new AbortController();
        const promise = fetchUrl(
            "http://silent.test/x",
            { hopRequest: recordedHopRequest({ "http://silent.test/x": { status: 200, silent: true } }, emptyHopLog()), lookup: lookupAnswering([PUBLIC]) },
            makeCtx(controller.signal),
        );
        await sleep(10);
        controller.abort();

        await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    });
});

describe("web_fetch — the byte limits", () => {
    const FIVE_MB = 5 * 1024 * 1024;

    function textBody(deps: Record<string, unknown>): Record<string, RecordedHop> {
        return { "http://example.test/body": { status: 200, headers: { "content-type": "text/plain" }, ...deps } };
    }

    it("reads a body of exactly the limit", async () => {
        const body = "a".repeat(FIVE_MB);
        const output = await fetchUrl("http://example.test/body", {
            hopRequest: recordedHopRequest(textBody({ body, headers: { "content-type": "text/plain", "content-length": String(FIVE_MB) } }), emptyHopLog()),
            lookup: lookupAnswering([PUBLIC]),
        });

        expect(output).toMatchObject({ status: "ok", contentType: "text/plain" });
    });

    it("refuses a body past the limit while it is read, with no Content-Length", async () => {
        const output = await fetchUrl("http://example.test/body", {
            hopRequest: recordedHopRequest(textBody({ body: "a".repeat(FIVE_MB + 1) }), emptyHopLog()),
            lookup: lookupAnswering([PUBLIC]),
        });

        expect(output).toMatchObject({ status: "body_too_large", limitBytes: FIVE_MB });
    });

    it("refuses at once on a Content-Length over the limit", async () => {
        const overText = await fetchUrl("http://example.test/body", {
            hopRequest: recordedHopRequest(textBody({ headers: { "content-type": "text/plain", "content-length": String(FIVE_MB + 1) } }), emptyHopLog()),
            lookup: lookupAnswering([PUBLIC]),
        });
        expect(overText).toMatchObject({ status: "body_too_large", limitBytes: FIVE_MB });

        const overUnknown = await fetchUrl("http://example.test/body", {
            hopRequest: recordedHopRequest(
                textBody({ headers: { "content-type": "application/octet-stream", "content-length": String(FIVE_MB + 1) } }),
                emptyHopLog(),
            ),
            lookup: lookupAnswering([PUBLIC]),
        });
        expect(overUnknown).toMatchObject({ status: "body_too_large", limitBytes: FIVE_MB, contentType: "application/octet-stream" });
    });

    it("counts a gzip body after decoding: a body that decodes past the limit is refused", async () => {
        const compressed = gzipSync(Buffer.from("b".repeat(FIVE_MB + 1024), "utf8"));
        const output = await fetchUrl("http://example.test/body", {
            hopRequest: recordedHopRequest(
                textBody({
                    body: compressed,
                    headers: { "content-type": "text/plain", "content-encoding": "gzip", "content-length": String(compressed.length) },
                }),
                emptyHopLog(),
            ),
            lookup: lookupAnswering([PUBLIC]),
        });

        expect(output).toMatchObject({ status: "body_too_large", limitBytes: FIVE_MB });
    });

    it("decodes gzip, deflate, and brotli when a server sends them anyway", async () => {
        const cases: ReadonlyArray<[string, Buffer, string]> = [
            ["gzip", gzipSync(Buffer.from("decoded gzip body", "utf8")), "decoded gzip body"],
            ["deflate", deflateSync(Buffer.from("decoded deflate body", "utf8")), "decoded deflate body"],
            ["br", brotliCompressSync(Buffer.from("decoded brotli body", "utf8")), "decoded brotli body"],
        ];
        for (const [encoding, body, plain] of cases) {
            const output = await fetchUrl("http://example.test/body", {
                hopRequest: recordedHopRequest(
                    { "http://example.test/body": { status: 200, headers: { "content-type": "text/plain", "content-encoding": encoding }, body } },
                    emptyHopLog(),
                ),
                lookup: lookupAnswering([PUBLIC]),
            });
            expect(output).toMatchObject({ status: "ok", text: plain });
        }
    });

    it("reads a gzip body whose encoded length passes the limit while the decoded body stays under it", async () => {
        const decoded = Buffer.alloc(FIVE_MB - 64);
        let state = 0x9e3779b9;
        for (let i = 0; i + 4 <= decoded.length; i += 4) {
            state = (state ^ ((state << 13) >>> 0)) >>> 0;
            state = (state ^ (state >>> 17)) >>> 0;
            state = (state ^ ((state << 5) >>> 0)) >>> 0;
            decoded.writeUInt32BE(state, i);
        }
        const compressed = gzipSync(decoded);
        expect(compressed.length).toBeGreaterThan(FIVE_MB);

        const output = await fetchUrl("http://example.test/body", {
            hopRequest: recordedHopRequest(
                textBody({
                    body: compressed,
                    headers: { "content-type": "text/plain", "content-encoding": "gzip", "content-length": String(compressed.length) },
                }),
                emptyHopLog(),
            ),
            lookup: lookupAnswering([PUBLIC]),
        });

        expect(output).toMatchObject({ status: "ok", contentType: "text/plain" });
    });

    it("refuses an HTML body over the limit while it is read, through the injected request client", async () => {
        const html = `<!doctype html><html><body>${"word ".repeat(Math.ceil((FIVE_MB + 1024) / 5))}</body></html>`;
        const output = await fetchUrl("http://example.test/page", {
            hopRequest: recordedHopRequest(
                { "http://example.test/page": { status: 200, headers: { "content-type": "text/html" }, body: html } },
                emptyHopLog(),
            ),
            lookup: lookupAnswering([PUBLIC]),
        });

        expect(output).toMatchObject({ status: "body_too_large", limitBytes: FIVE_MB, contentType: "text/html" });
    });

    it("refuses an oversized PDF under the 20 MB PDF limit", async () => {
        const output = await fetchUrl("http://example.test/body", {
            hopRequest: recordedHopRequest(
                { "http://example.test/body": { status: 200, headers: { "content-type": "application/pdf", "content-length": String(20 * 1024 * 1024 + 1) } } },
                emptyHopLog(),
            ),
            lookup: lookupAnswering([PUBLIC]),
        });

        expect(output).toMatchObject({ status: "body_too_large", limitBytes: 20 * 1024 * 1024, contentType: "application/pdf" });
    });
});

describe("web_fetch — the extractors", () => {
    const HTML_PAGE =
        "<!doctype html><html><head><title>TP53 - example</title></head><body>" +
        "<nav>site navigation</nav>" +
        '<article><h1>The TP53 gene</h1><p>Some <b>bold</b> text with a <a href="https://example.org/x">link</a>.</p><p>Second paragraph of the article.</p></article>' +
        "</body></html>";

    function extractorDeps(byUrl: Record<string, RecordedHop>): WebFetchToolDeps {
        return { hopRequest: recordedHopRequest(byUrl, emptyHopLog()), lookup: lookupAnswering([PUBLIC]) };
    }

    it("turns an HTML page into Markdown", async () => {
        const output = await fetchUrl(
            "http://example.test/page",
            extractorDeps({ "http://example.test/page": { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: HTML_PAGE } }),
        );

        expect(output.status).toBe("ok");
        if (output.status !== "ok") return;
        expect(output.contentType).toBe("text/html");
        expect(output.text).toContain("The TP53 gene");
        expect(output.text).toContain("**bold**");
        expect(output.text).toContain("[link](https://example.org/x)");
        expect(output.text).not.toContain("site navigation");
    });

    it("falls back to the body text when the article extraction gives nothing", async () => {
        const output = await fetchUrl(
            "http://example.test/page",
            extractorDeps({
                "http://example.test/page": {
                    status: 200,
                    headers: { "content-type": "text/html" },
                    body: "<html><body><div>just a few plain words</div></body></html>",
                },
            }),
        );

        expect(output).toMatchObject({ status: "ok", text: "just a few plain words" });
    });

    it("refuses a pathologically nested page as unextractable instead of stalling the parse", async () => {
        const output = await fetchUrl(
            "http://example.test/page",
            extractorDeps({
                "http://example.test/page": {
                    status: 200,
                    headers: { "content-type": "text/html" },
                    body: `${"<div>".repeat(10_000)}deep page`,
                },
            }),
        );

        expect(output).toMatchObject({ status: "unextractable" });
        if (output.status !== "unextractable") return;
        expect(output.detail).toContain("nests deeper than");
    });

    it("extracts a page nested within the bound, with markup-looking attribute values and comments", async () => {
        const nested = `${'<div class="level">'.repeat(50)}<article><h1>deep but legal</h1><p>text of the article</p></article>${"</div>".repeat(50)}`;
        const tricky = `<html><body><div title="</div>"><!-- <div> -->${nested}</div></body></html>`;
        const output = await fetchUrl(
            "http://example.test/page",
            extractorDeps({ "http://example.test/page": { status: 200, headers: { "content-type": "text/html" }, body: tricky } }),
        );

        expect(output.status).toBe("ok");
        if (output.status !== "ok") return;
        expect(output.text).toContain("deep but legal");
    });

    it("refuses a page whose nesting hides behind a slash at the end of each tag", async () => {
        const hostile = `<html><body>${"<div/>".repeat(100_000)}${"</p>".repeat(100_000)}</body></html>`;
        const output = await fetchUrl(
            "http://example.test/page",
            extractorDeps({ "http://example.test/page": { status: 200, headers: { "content-type": "text/html" }, body: hostile } }),
        );

        expect(output.status).toBe("unextractable");
    });

    it("keeps a long unclosed list flat, so list length never trips the nesting bound", async () => {
        const list = `<html><body><ul>${"<li>item".repeat(2_000)}</ul></body></html>`;
        const output = await fetchUrl(
            "http://example.test/page",
            extractorDeps({ "http://example.test/page": { status: 200, headers: { "content-type": "text/html" }, body: list } }),
        );

        expect(output.status).toBe("ok");
        expect(htmlNestingDepth(list)).toBeLessThanOrEqual(10);
    });

    it("measures raw text and scripts as one level, not as markup structure", () => {
        const withScript = `<html><body><script>if (1 < 2) { document.write("</div>"); }</script><p>after</p></body></html>`;
        expect(htmlNestingDepth(withScript)).toBe(3);
        expect(htmlNestingDepth(`${"<section>".repeat(513)}x`)).toBe(513);
        // The raw-text close repeats the name in any letter case, and ends at whitespace or the bracket.
        expect(htmlNestingDepth(`<html><body><style>a</STYLE><div>x</div></style></body></html>`)).toBe(3);
        expect(htmlNestingDepth(`<html><body><style>a</style ><div>x</div></style></body></html>`)).toBe(3);
    });

    it("turns a PDF into text, whole when it holds at most 100 pages", async () => {
        const output = await fetchUrl(
            "http://example.test/doc.pdf",
            extractorDeps({ "http://example.test/doc.pdf": { status: 200, headers: { "content-type": "application/pdf" }, body: buildPdf(2) } }),
        );

        expect(output.status).toBe("ok");
        if (output.status !== "ok") return;
        expect(output.contentType).toBe("application/pdf");
        expect(output.text).toContain("Page 1 body text");
        expect(output.text).toContain("Page 2 body text");
        expect(output.pdfCut).toBeUndefined();
    });

    it("reads a PDF in a decode worker, thus a PDF past its memory ends as unextractable and the host reads the next", async () => {
        const bomb = await buildInflatingPdf(1024 * 1024 * 1024);
        const deps = extractorDeps({
            "http://example.test/bomb.pdf": { status: 200, headers: { "content-type": "application/pdf" }, body: bomb },
            "http://example.test/doc.pdf": { status: 200, headers: { "content-type": "application/pdf" }, body: buildPdf(1) },
        });

        const failed = await fetchUrl("http://example.test/bomb.pdf", deps);
        const next = await fetchUrl("http://example.test/doc.pdf", deps);

        expect(failed).toMatchObject({ status: "unextractable", contentType: "application/pdf", detail: "the PDF decode passed the memory limit of 512 MiB" });
        expect(next).toMatchObject({ status: "ok" });
    }, 60_000);

    it("names the fault of the PDF parser for a damaged PDF", async () => {
        const output = await fetchUrl(
            "http://example.test/broken.pdf",
            extractorDeps({
                "http://example.test/broken.pdf": { status: 200, headers: { "content-type": "application/pdf" }, body: "%PDF-1.4 not a document" },
            }),
        );

        expect(output).toMatchObject({ status: "unextractable", contentType: "application/pdf" });
        expect(output.status === "unextractable" && output.detail).toStartWith("the PDF parser failed: ");
        expect(output.status === "unextractable" && output.detail).not.toBe("the PDF parser failed: ");
    });

    it("ends the PDF decode on an abort of the turn, and propagates the abort", async () => {
        const controller = new AbortController();
        const bomb = await buildInflatingPdf(1024 * 1024 * 1024);
        const promise = fetchUrl(
            "http://example.test/bomb.pdf",
            extractorDeps({ "http://example.test/bomb.pdf": { status: 200, headers: { "content-type": "application/pdf" }, body: bomb } }),
            makeCtx(controller.signal),
        );
        await sleep(30);
        controller.abort();

        await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    }, 60_000);

    it("reads at most the first 100 pages of a PDF and names the cut", async () => {
        const output = await fetchUrl(
            "http://example.test/doc.pdf",
            extractorDeps({ "http://example.test/doc.pdf": { status: 200, headers: { "content-type": "application/pdf" }, body: buildPdf(101) } }),
        );

        expect(output.status).toBe("ok");
        if (output.status !== "ok") return;
        expect(output.pdfCut).toEqual({ totalPages: 101, pagesRead: 100 });
        expect(output.text).toContain("Page 100 body text");
        expect(output.text).not.toContain("Page 101 body text");
    });

    it("passes a text body and a JSON body through", async () => {
        const text = await fetchUrl(
            "http://example.test/a",
            extractorDeps({ "http://example.test/a": { status: 200, headers: { "content-type": "text/csv" }, body: "col1,col2\n1,2\n" } }),
        );
        expect(text).toMatchObject({ status: "ok", text: "col1,col2\n1,2" });

        const json = await fetchUrl(
            "http://example.test/b",
            extractorDeps({ "http://example.test/b": { status: 200, headers: { "content-type": "application/json" }, body: '{"gene": "TP53"}' } }),
        );
        expect(json).toMatchObject({ status: "ok", text: '{"gene": "TP53"}' });
    });

    it("names the content type of a body it cannot extract, and sniffs no magic bytes", async () => {
        const pdfBytes = buildPdf(1);
        const octet = await fetchUrl(
            "http://example.test/a",
            extractorDeps({ "http://example.test/a": { status: 200, headers: { "content-type": "application/octet-stream" }, body: pdfBytes } }),
        );
        expect(octet).toMatchObject({ status: "unextractable", contentType: "application/octet-stream" });
        expect(octet.status === "unextractable" && octet.text).toContain("application/octet-stream");

        const image = await fetchUrl(
            "http://example.test/b",
            extractorDeps({ "http://example.test/b": { status: 200, headers: { "content-type": "image/png" }, body: "not really a png" } }),
        );
        expect(image).toMatchObject({ status: "unextractable", contentType: "image/png" });
    });
});

describe("web_fetch — the returned text and the kept remainder", () => {
    const LONG_TEXT = Array.from({ length: 40_000 }, (_, i) => String(i % 10)).join("");

    function memoryStore(rows: Map<string, KeptToolOutput>): ToolOutputStore {
        return {
            put: (output) => {
                rows.set(`${output.analysisId}:${output.ref}`, output);
                return okAsync(undefined);
            },
            get: (analysisId, ref) => okAsync(rows.get(`${analysisId}:${ref}`) ?? null),
        };
    }

    function longTextDeps(store?: ToolOutputStore): WebFetchToolDeps {
        return {
            hopRequest: recordedHopRequest(
                { "http://example.test/long": { status: 200, headers: { "content-type": "text/plain" }, body: LONG_TEXT } },
                emptyHopLog(),
            ),
            lookup: lookupAnswering([PUBLIC]),
            toolOutputStore: store,
        };
    }

    it("divides no name at the end of the returned text", async () => {
        const names = Array.from({ length: 6_000 }, (_, at) => `SMG${String(1_000 + at)}`);
        const output = await fetchUrl(
            "http://example.test/names",
            {
                ...longTextDeps(),
                hopRequest: recordedHopRequest(
                    { "http://example.test/names": { status: 200, headers: { "content-type": "text/plain" }, body: names.join(" ") } },
                    emptyHopLog(),
                ),
            },
            makeCtx(),
        );

        if (output.status !== "ok") throw new Error(output.status);
        expect(output.totalLength).toBeGreaterThan(output.text.length);
        expect(
            output.text
                .trim()
                .split(" ")
                .filter((name) => !names.includes(name)),
        ).toEqual([]);
    });

    it("returns the first 30,000 characters and keeps the remainder for read_tool_output through the store", async () => {
        const rows = new Map<string, KeptToolOutput>();
        const output = await fetchUrl("http://example.test/long", longTextDeps(memoryStore(rows)), makeCtx());

        expect(output.status).toBe("ok");
        if (output.status !== "ok") return;
        expect(output.text).toBe(LONG_TEXT.slice(0, 30_000));
        expect(output.totalLength).toBe(40_000);
        expect(output.cut).toBe(true);
        expect(output.finalUrl).toBe("http://example.test/long");
        expect(output.remainderNotKept).toBeUndefined();

        const ref = output.kept?.ref;
        expect(ref).toBeDefined();
        expect(output.kept?.keptLength).toBe(40_000);
        const kept = ref !== undefined ? rows.get(`analysis-001:${ref}`) : undefined;
        expect(kept).toMatchObject({ analysisId: "analysis-001", toolName: "web_fetch", toolCallId: "invoke-1", content: LONG_TEXT, totalLength: 40_000 });

        const reader = createReadToolOutputTool(memoryStore(rows));
        const readToolCtx = makeToolContext().ctx;
        const parsedInput = reader.inputSchema.parse({ ref, offset: 30_000, limit: 10_000 });
        const page = parseUnknownRecord((await reader.execute(parsedInput, readToolCtx))._unsafeUnwrap());
        if (!page) throw new Error("expected a serialized page record");
        expect(page).toMatchObject({ status: "ok", ref, offset: 30_000, keptLength: 40_000, more: false });
        expect(page.text).toBe(LONG_TEXT.slice(30_000, 40_000));
    });

    it("records the threadId of the session when the scope carries one", async () => {
        const rows = new Map<string, KeptToolOutput>();
        const ctx: ToolContext = {
            ...makeCtx(),
            session: makeSession({ scope: { kind: "analysis", analysisId: "analysis-001", projectId: "p1", threadId: "thread-77" } }),
        };
        const output = await fetchUrl("http://example.test/long", longTextDeps(memoryStore(rows)), ctx);

        expect(output.status).toBe("ok");
        const ref = output.status === "ok" ? output.kept?.ref : undefined;
        expect(rows.get(`analysis-001:${String(ref)}`)).toMatchObject({ threadId: "thread-77" });
    });

    it("says that the remainder is not kept when no store is present", async () => {
        const output = await fetchUrl("http://example.test/long", longTextDeps());

        expect(output.status).toBe("ok");
        if (output.status !== "ok") return;
        expect(output.cut).toBe(true);
        expect(output.kept).toBeUndefined();
        expect(output.remainderNotKept).toBe(true);
    });

    it("keeps the remainder through the store even when the serialized result forces a smaller cut", async () => {
        const rows = new Map<string, KeptToolOutput>();
        const quoted = '"'.repeat(60_000);
        const output = await fetchUrl(
            "http://example.test/long",
            {
                hopRequest: recordedHopRequest(
                    { "http://example.test/long": { status: 200, headers: { "content-type": "text/plain" }, body: quoted } },
                    emptyHopLog(),
                ),
                lookup: lookupAnswering([PUBLIC]),
                toolOutputStore: memoryStore(rows),
            },
            makeCtx(),
        );

        expect(output.status).toBe("ok");
        if (output.status !== "ok") return;
        expect(output.cut).toBe(true);
        expect(output.totalLength).toBe(60_000);
        expect(output.remainderNotKept).toBeUndefined();
        expect(JSON.stringify(output).length).toBeLessThanOrEqual(32 * 1024 - 512);
        const ref = output.kept?.ref;
        expect(ref).toBeDefined();
        const kept = ref !== undefined ? rows.get(`analysis-001:${ref}`) : undefined;
        expect(kept).toMatchObject({ toolName: "web_fetch", content: quoted, totalLength: 60_000 });

        const reader = createReadToolOutputTool(memoryStore(rows));
        const parsedInput = reader.inputSchema.parse({ ref, offset: output.text.length, limit: 1_000 });
        const page = parseUnknownRecord((await reader.execute(parsedInput, makeToolContext().ctx))._unsafeUnwrap());
        if (!page) throw new Error("expected a serialized page record");
        expect(page).toMatchObject({ status: "ok", ref, keptLength: 60_000, more: true });
        expect(page.text).toBe(quoted.slice(output.text.length, output.text.length + 1_000));
    });

    it("degrades to remainderNotKept when the store put fails, instead of failing the fetch", async () => {
        const failing: ToolOutputStore = {
            put: () => errAsync({ type: "store-down" }),
            get: () => okAsync(null),
        };
        const output = await fetchUrl("http://example.test/long", longTextDeps(failing), makeCtx());

        expect(output.status).toBe("ok");
        if (output.status !== "ok") return;
        expect(output.cut).toBe(true);
        expect(output.kept).toBeUndefined();
        expect(output.remainderNotKept).toBe(true);
    });

    it("shrinks its own cut when the serialized result would cross the loop cap", async () => {
        const quoted = '"'.repeat(60_000);
        const output = await fetchUrl("http://example.test/long", {
            hopRequest: recordedHopRequest(
                { "http://example.test/long": { status: 200, headers: { "content-type": "text/plain" }, body: quoted } },
                emptyHopLog(),
            ),
            lookup: lookupAnswering([PUBLIC]),
        });

        expect(output.status).toBe("ok");
        if (output.status !== "ok") return;
        expect(output.totalLength).toBe(60_000);
        expect(JSON.stringify(output).length).toBeLessThanOrEqual(32 * 1024 - 512);
    });
});
