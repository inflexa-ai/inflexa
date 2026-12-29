import { describe, expect, it } from "bun:test";

import { APICallError } from "@ai-sdk/provider";

import {
    classifyProviderError,
    extractStatus,
    findSuspendError,
    isProviderError,
    modelFailureClass,
    modelFailureOf,
    RequestTimeoutError,
    toProviderError,
} from "../errors.js";
import { headersRefusalError } from "../request-headers.js";
import { presentAt } from "../../lib/present.js";

/** Build a synthetic API error carrying an HTTP status, SDK-shaped. */
function apiError(status: number): Error {
    return Object.assign(new Error(`HTTP ${status}`), { status });
}

/**
 * The shape the AI SDK actually hands over when a 4xx body fails to parse
 * against the configured provider's error schema: the message degrades to
 * `response.statusText`, while the raw bytes survive on `responseBody`.
 */
function nonConformingApiError(status: number, reasonPhrase: string, responseBody?: string): Error {
    return Object.assign(new Error(reasonPhrase), { status, responseBody });
}

describe("classifyProviderError", () => {
    it("classifies a 401 as a non-retryable auth error", () => {
        // The field failure: an expired OAuth access token reached a step as a
        // bare non-retryable 4xx, indistinguishable from a malformed request, so
        // nothing downstream could say "re-authenticate".
        expect(classifyProviderError(apiError(401))).toEqual({
            kind: "auth",
            retryable: false,
        });
    });

    it("reads a 401 nested on the cause chain (the AI SDK wraps it)", () => {
        const wrapped = Object.assign(new Error("AI_APICallError"), { cause: apiError(401) });
        expect(classifyProviderError(wrapped)).toEqual({ kind: "auth", retryable: false });
    });

    it("classifies a thrown primitive and a primitive cause as provider errors instead of raising", () => {
        // A gate upstream can throw anything, and the SDK can wrap a primitive as the cause. The cause
        // walk refuses a link that is not an object instead of reading a field of it.
        expect(classifyProviderError("boom")).toEqual({ kind: "provider", retryable: false });
        expect(classifyProviderError(new Error("wrapped a thrown text", { cause: "boom" }))).toEqual({
            kind: "provider",
            retryable: false,
        });
        expect(classifyProviderError(new Error("wrapped a thrown number", { cause: 42 }))).toEqual({
            kind: "provider",
            retryable: false,
        });
    });

    it("classifies a 402 as a non-retryable suspend error with the reason of the default map", () => {
        expect(classifyProviderError(apiError(402))).toEqual({
            kind: "suspend",
            retryable: false,
            reason: "payment_required",
            status: 402,
        });
    });

    it("classifies a 403 that the map does not hold as a non-retryable provider error", () => {
        expect(classifyProviderError(apiError(403))).toEqual({
            kind: "provider",
            retryable: false,
        });
    });

    it("classifies a status of the map before each other status rule, with the reason of the host", () => {
        const suspendOn = { 429: "quota_exhausted", 401: "seat_expired" };
        expect(classifyProviderError(apiError(429), suspendOn)).toEqual({ kind: "suspend", retryable: false, reason: "quota_exhausted", status: 429 });
        expect(classifyProviderError(apiError(401), suspendOn)).toEqual({ kind: "suspend", retryable: false, reason: "seat_expired", status: 401 });
    });

    it("replaces the default map with a map from the host", () => {
        expect(classifyProviderError(apiError(402), { 429: "quota_exhausted" })).toEqual({ kind: "provider", retryable: false });
    });

    it("classifies 429 as a retryable provider error", () => {
        expect(classifyProviderError(apiError(429))).toEqual({
            kind: "provider",
            retryable: true,
        });
    });

    it("classifies 503 as a retryable provider error", () => {
        expect(classifyProviderError(apiError(503))).toEqual({
            kind: "provider",
            retryable: true,
        });
    });

    // The field failure: the proxy stopped while it streamed a reply. The status of the response was 200, and the
    // body broke with a reset connection.
    it("classifies a stream that broke after a 200 as a retryable provider error", () => {
        const broken = Object.assign(new Error("Failed to process successful response"), {
            status: 200,
            cause: Object.assign(new Error("ECONNRESET: The socket connection was closed unexpectedly."), { code: "ECONNRESET" }),
        });
        expect(classifyProviderError(broken)).toEqual({ kind: "provider", retryable: true });
    });

    it("classifies a 200 with no connection failure as a non-retryable provider error", () => {
        expect(classifyProviderError(Object.assign(new Error("Failed to process successful response"), { status: 200 }))).toEqual({
            kind: "provider",
            retryable: false,
        });
    });

    it("classifies a connection-refused error as a retryable provider error", () => {
        const connErr = new TypeError("fetch failed", {
            cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8181"), {
                code: "ECONNREFUSED",
            }),
        });
        expect(classifyProviderError(connErr)).toEqual({
            kind: "provider",
            retryable: true,
        });
    });

    // The shape that Bun gives when nothing listens at the endpoint: the AI SDK wraps a fetch TypeError whose code is
    // not a Node code, and the error has no status.
    it("classifies a connection that Bun refuses as a retryable provider error, and its failure as an outage", () => {
        const refused = new APICallError({
            message: "Cannot connect to API: Unable to connect. Is the computer able to access the url?",
            url: "http://127.0.0.1:8181/v1/messages",
            requestBodyValues: {},
            isRetryable: true,
            cause: Object.assign(new TypeError("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" }),
        });
        expect(classifyProviderError(refused)).toEqual({ kind: "provider", retryable: true });
        expect(modelFailureOf(toProviderError(refused, "a test call"))).toEqual({ kind: "outage" });
    });

    it("classifies a connection that Bun resets as a retryable provider error", () => {
        const reset = Object.assign(
            new TypeError("The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()"),
            { code: "ECONNRESET" },
        );
        expect(classifyProviderError(reset)).toEqual({ kind: "provider", retryable: true });
    });

    it("classifies 400 as a non-retryable provider error", () => {
        expect(classifyProviderError(apiError(400))).toEqual({
            kind: "provider",
            retryable: false,
        });
    });

    it("treats a parse/unknown error with no status as non-retryable", () => {
        expect(classifyProviderError(new SyntaxError("Unexpected token < in JSON"))).toEqual({
            kind: "provider",
            retryable: false,
        });
    });

    it("reads a status nested on the cause chain", () => {
        const wrapped = new Error("wrapped", { cause: apiError(402) });
        expect(classifyProviderError(wrapped)).toEqual({
            kind: "suspend",
            retryable: false,
            reason: "payment_required",
            status: 402,
        });
    });

    it("reads a status carried on a null-prototype cause link", () => {
        // A gate or a proxy can throw a bare object with no prototype; the cause walk
        // must still reach its fields.
        const link: Record<string, unknown> = { statusCode: 503 };
        Object.setPrototypeOf(link, null);
        const wrapped = new Error("wrapped", { cause: link });
        expect(extractStatus(wrapped)).toBe(503);
        expect(classifyProviderError(wrapped)).toEqual({ kind: "provider", retryable: true });
    });

    it("never classifies a suspension from the text of a message", () => {
        const phrased = nonConformingApiError(400, "Bad Request", '{"error":"budget exceeded"}');
        expect(classifyProviderError(phrased)).toEqual({ kind: "provider", retryable: false });
        expect(findSuspendError(new Error("budget_exceeded"))).toBeUndefined();
    });
});

describe("the request-timeout sentinel", () => {
    it("classifies a bare sentinel as a retryable provider timeout", () => {
        expect(classifyProviderError(new RequestTimeoutError(30_000))).toEqual({ kind: "provider", retryable: true });
    });

    it("reads the sentinel nested on the cause chain the same way the SDK wraps it", () => {
        const wrapped = new Error("AI_APICallError", { cause: new RequestTimeoutError(30_000) });
        expect(classifyProviderError(wrapped)).toEqual({ kind: "provider", retryable: true });
    });

    it("names the configured value and the workload in the composed message", () => {
        const err = toProviderError(new RequestTimeoutError(45_000), "analysis:abc");
        expect(err.type).toBe("provider");
        expect(err.retryable).toBe(true);
        expect(err.message).toContain("45000");
        expect(err.message).toContain("analysis:abc");
    });

    it("wins over the connection-error path when both match the same throwable", () => {
        // A guard abort can ride under a `fetch failed` wrapper. The sentinel
        // detection runs first, thus the message names the configured value, not a
        // bare connection failure.
        const wrapped = new TypeError("fetch failed", { cause: new RequestTimeoutError(20_000) });
        const err = toProviderError(wrapped, "analysis:abc");
        expect(err.retryable).toBe(true);
        expect(err.message).toContain("20000");
    });
});

describe("the SDK timeout", () => {
    /** The abort reason of the SDK chunk bound: a bare DOMException, no cause. */
    function sdkChunkTimeout(ms: number): DOMException {
        return new DOMException(`Chunk timeout of ${ms}ms exceeded`, "TimeoutError");
    }

    it("classifies a bare TimeoutError as a retryable provider timeout", () => {
        expect(classifyProviderError(sdkChunkTimeout(30_000))).toEqual({ kind: "provider", retryable: true });
    });

    it("reads a TimeoutError nested on the cause chain", () => {
        const wrapped = new Error("AI_APICallError", { cause: sdkChunkTimeout(30_000) });
        expect(classifyProviderError(wrapped)).toEqual({ kind: "provider", retryable: true });
    });

    it("falls back to the message of the SDK, which names the configured value", () => {
        const err = toProviderError(sdkChunkTimeout(45_000), "analysis:abc");
        expect(err.type).toBe("provider");
        expect(err.retryable).toBe(true);
        expect(err.message).toContain("45000");
        expect(err.message).toContain("analysis:abc");
    });

    it("keeps a wrapped TimeoutError retryable, where an unknown throwable is not", () => {
        // The retry envelope wraps the last failure of an exhausted attempt. The
        // wrapper carries no status and no connection text, thus only the timeout
        // probe on the cause chain keeps the classification retryable.
        const exhausted = new Error("Failed after 3 attempts.", { cause: sdkChunkTimeout(20_000) });
        expect(classifyProviderError(exhausted).retryable).toBe(true);
        expect(classifyProviderError(new Error("Failed after 3 attempts.")).retryable).toBe(false);
    });
});

describe("toProviderError idempotency", () => {
    it("returns an already-constructed ProviderError unchanged", () => {
        // The retry envelope throws this, and a caller can wrap it again. The second
        // wrap must not String() the object into a "[object Object]" message.
        const inner = toProviderError(new Error("Tool result is missing for tool call toolu_1"), "analysis:abc");
        const rewrapped = toProviderError(inner, "analysis:abc");

        expect(rewrapped).toBe(inner);
        expect(rewrapped.message).toBe(inner.message);
        expect(rewrapped.message).not.toBe("[object Object]");
        expect(rewrapped.message).toContain("Tool result is missing");
    });

    it("wraps a 401 into an auth error whose message names the credential, not the request", () => {
        const err = toProviderError(apiError(401), "chat");
        expect(err.type).toBe("auth");
        expect(err.retryable).toBe(false);
        expect(err.message.includes("credential")).toBe(true);
        expect(isProviderError(err)).toBe(true);
    });

    it("wraps a plain Error into a provider error naming the workload alongside the detail", () => {
        const wrapped = toProviderError(new Error("upstream boom"), "analysis:abc");
        expect(wrapped.type).toBe("provider");
        expect(wrapped.message).toBe("Provider call failed for analysis:abc: upstream boom");
        expect(wrapped.message).not.toBe("[object Object]");
        // No status was extractable, so none is claimed.
        expect(wrapped.message).not.toContain("HTTP");
    });
});

describe("the provider arm's composed message", () => {
    it("names the workload and the status when a 400 body degrades to its reason phrase", () => {
        // inflexa#258: the local proxy answered 400 with a body that does not match
        // the Anthropic error envelope, so the SDK message was the bare phrase and
        // the whole account of a failed profiling run read `Bad Request.`
        const wrapped = toProviderError(nonConformingApiError(400, "Bad Request"), "analysis:abc");

        expect(wrapped.type).toBe("provider");
        expect(wrapped.retryable).toBe(false);
        expect(wrapped.message).toBe("Provider call failed for analysis:abc (HTTP 400): Bad Request");
        expect(wrapped.message).not.toBe("Bad Request");
    });

    it("reads the status off the cause chain, the same links classification walks", () => {
        const wrapped = toProviderError(new Error("wrapped", { cause: nonConformingApiError(429, "Too Many Requests") }), "analysis:abc");

        expect(wrapped.message).toContain("(HTTP 429)");
        expect(wrapped.retryable).toBe(true);
    });

    it("preserves a captured response body as a single-lined excerpt", () => {
        const wrapped = toProviderError(
            nonConformingApiError(400, "Bad Request", '{\n  "error": "model \'claude-x\' is not enabled for this credential"\n}'),
            "analysis:abc",
        );

        expect(wrapped.message).toContain("response body:");
        expect(wrapped.message).toContain('"error": "model \'claude-x\' is not enabled for this credential"');
        // Single-lined: the ledger column and every log sink take one line.
        expect(wrapped.message).not.toContain("\n");
    });

    it("caps the excerpt at 120 characters so it can never evict the workload and status", () => {
        const body = "x".repeat(500);
        const wrapped = toProviderError(nonConformingApiError(400, "Bad Request", body), "analysis:abc");

        const excerpt = presentAt(wrapped.message.split("response body: "), 1);
        expect(excerpt.length).toBe(120);
        expect(excerpt.endsWith("… (cut)")).toBe(true);
        // The lead survives, and leads: truncation downstream eats the excerpt first.
        expect(wrapped.message.startsWith("Provider call failed for analysis:abc (HTTP 400): Bad Request")).toBe(true);
    });

    it("ignores a blank response body rather than trailing an empty segment", () => {
        const wrapped = toProviderError(nonConformingApiError(400, "Bad Request", "   \n  "), "analysis:abc");
        expect(wrapped.message).toBe("Provider call failed for analysis:abc (HTTP 400): Bad Request");
    });

    it("still identifies the failure when the transport supplies no reason phrase", () => {
        // An HTTP/2 hop carries no reason phrase, so `statusText` — and with it the
        // SDK message — is empty. The message must not collapse to nothing.
        const wrapped = toProviderError(nonConformingApiError(400, ""), "analysis:abc");

        expect(wrapped.message).toBe("Provider call failed for analysis:abc (HTTP 400)");
        expect(wrapped.message.endsWith(":")).toBe(false);
    });

    it("keeps the composed message inside the ledger's 200-character line", () => {
        // `profileFailureReason` (tasks/data-profile.ts) truncates at 200 and this is
        // the tightest consumer; the lead must survive that cut intact.
        const wrapped = toProviderError(
            nonConformingApiError(400, "Bad Request", '{"error":{"message":"upstream credential rejected the request"}}'),
            "analysis:0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
        );

        expect(wrapped.message.slice(0, 200)).toContain("(HTTP 400)");
        expect(wrapped.message.slice(0, 200)).toContain("response body:");
    });

    it("does not let message composition move an arm: same status, different bodies, same classification", () => {
        const a = toProviderError(nonConformingApiError(400, "Bad Request", '{"error":"budget exceeded"}'), "analysis:abc");
        const b = toProviderError(nonConformingApiError(400, "Bad Request", '{"error":"unknown model"}'), "analysis:abc");

        expect(a.type).toBe(b.type);
        expect(a.retryable).toBe(b.retryable);
        expect(a.message).not.toBe(b.message);
        // Classification keys on the status alone — a body that reads like another
        // arm's prose does not become that arm.
        expect(a.type).toBe("provider");
    });
});

describe("isProviderError", () => {
    it("accepts each ProviderError variant and rejects non-ProviderError values", () => {
        expect(isProviderError({ type: "provider", retryable: true, message: "x" })).toBe(true);
        expect(isProviderError({ type: "suspend", retryable: false, reason: "r", message: "x" })).toBe(true);
        expect(isProviderError({ type: "auth", retryable: false, message: "x" })).toBe(true);
        expect(isProviderError({ type: "budget", retryable: false, message: "x" })).toBe(false);

        expect(isProviderError(new Error("plain"))).toBe(false);
        expect(isProviderError(null)).toBe(false);
        expect(isProviderError("string")).toBe(false);
        expect(isProviderError({ type: "provider", message: "missing retryable" })).toBe(false);
    });
});

describe("toProviderError — the suspend arm", () => {
    it("composes the generic HTTP message and carries the reason and the status beside it", () => {
        const failure = toProviderError(apiError(402), "analysis:abc");
        expect(failure).toMatchObject({ type: "suspend", retryable: false, reason: "payment_required", status: 402 });
        expect(failure.message).toBe("Provider call failed for analysis:abc (HTTP 402): HTTP 402");
    });

    it("finds a suspend error that a step boundary rethrew on the cause chain", () => {
        const failure = toProviderError(apiError(402), "analysis:abc");
        const rethrown = new Error(failure.message, { cause: failure });
        const found: unknown = findSuspendError(rethrown);
        expect(found).toBe(failure);
        expect(findSuspendError(new Error("x", { cause: toProviderError(apiError(403), "analysis:abc") }))).toBeUndefined();
    });
});

describe("modelFailureClass", () => {
    it("names a context that is too long, and keeps the text of the provider out", () => {
        const body = '{"error":{"message":"prompt is too long: 250000 tokens > 200000 maximum at /home/u/secret.txt sk-ant-api03-abc"}}';
        const failure = toProviderError(nonConformingApiError(400, "Bad Request", body), "the step");

        const label = modelFailureClass(failure);

        expect(label).toBe("the model refused the request (context too long)");
    });

    it("gives no part of a secret of the body, also a password and a token over two lines", () => {
        const [first, second] = ["Xk29fQz81LmPv0Rt", "7wBn3HcYs5JdUe6GaT4qKo8"];
        const body = `gateway log: password=hunter2 and sk-ant-api03-${first}\n${second}`;
        const { message } = toProviderError(nonConformingApiError(502, "Bad Gateway", body), "the step");

        expect(message).toContain("gateway log");
        expect(message).not.toContain("hunter2");
        expect(message).not.toContain(first);
        expect(message).not.toContain(second);
    });

    it("gives each other class from the status and the kind of the error", () => {
        expect(modelFailureClass(toProviderError(apiError(401), "w"))).toBe("the model endpoint refused the credential");
        expect(modelFailureClass(toProviderError(apiError(402), "w"))).toBe("the host refused the model request");
        expect(modelFailureClass(toProviderError(apiError(413), "w"))).toBe("the model refused the request (request too large)");
        expect(modelFailureClass(toProviderError(apiError(429), "w"))).toBe("the model endpoint limited the rate of the requests");
        expect(modelFailureClass(toProviderError(apiError(503), "w"))).toBe("the model endpoint failed (HTTP 503)");
        expect(modelFailureClass(toProviderError(apiError(404), "w"))).toBe("the model refused the request (HTTP 404)");
        expect(modelFailureClass(toProviderError(new RequestTimeoutError(1000), "w"))).toBe("the model request timed out");
        expect(modelFailureClass(toProviderError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), "w"))).toBe(
            "the model endpoint could not be reached",
        );
        expect(modelFailureClass(toProviderError(new Error("Unexpected token"), "w"))).toBe("the reply of the model could not be read");
    });

    it("names a request that the host refused with no flag, and keeps the reason of the host out", () => {
        const refused = headersRefusalError({ kind: "failed", gate: "resolveRequestHeaders", reason: "prompt is too long for u-1", transient: false }, "w");

        expect(modelFailureClass(refused)).toBe("the host refused the model request");
    });

    it("keeps the free text of a host reason out of a suspend class", () => {
        const suspend = toProviderError(apiError(402), "w", { 402: "quota of /home/u/team.json is used up" });

        expect(modelFailureClass(suspend)).toBe("the host refused the model request");
    });

    it("finds the provider error on the cause chain, and gives nothing for a failure that holds none", () => {
        const wrapped = new Error("step failed", { cause: toProviderError(apiError(400), "w") });

        expect(modelFailureClass(wrapped)).toBe("the model refused the request (HTTP 400)");
        expect(modelFailureClass(new Error("ENOENT: /home/u/data.csv"))).toBeUndefined();
    });
});
