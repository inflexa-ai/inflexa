import { type Result, ok, err } from "neverthrow";
import { z } from "zod";

import { env, modelApiKeyRefusalReason, resolveModelApiKey, type ModelApiKeyRefusal } from "../../lib/env.ts";
import { trimTrailing, withoutSuffix } from "../../lib/text.ts";
import { createCredentialSource, type Credential, type CredentialError } from "../../lib/credential.ts";
import { readApiKey, checkModelAccess, byRecencyThenId, isListableModelId, releaseTimeOf, type ChatSetupError, type ModelAccess } from "../proxy/models.ts";
import { AGENT_EFFORTS, type ModelAuthConfig } from "../../lib/config.ts";
import { modelKeySourceOpts } from "../customization/credentials.ts";
import { resolveModelConnection, type AgentEffort, type DirectEndpoint, type ModelWireProtocol, type ResolvedModelConnection } from "./config.ts";
import { messageOf } from "../../lib/cause.ts";
import { formatIecBytes, readPrefix } from "../../lib/bytes.ts";
import { fetchModelEndpoint } from "../../lib/model_endpoint.ts";
import type { ListingRequest, ModelList } from "../../api/machine.ts";

// Live model listing for the agent-model picker. Deliberately DISTINCT from
// `resolveModelId` (proxy/models.ts): that resolves ONE default id for boot and CACHES it per process
// (a session's model is fixed, so caching is right there); the picker wants the CURRENT, UNCACHED list
// on every open, and it must speak whatever protocol the CONFIGURED connection uses — the owned
// cliproxy, a direct OpenAI-compatible endpoint, or a direct Anthropic endpoint — not just the proxy.
//
// Homed here, not in proxy/models.ts, because it needs the resolved model connection
// (`ResolvedModelConnection`, harness-owned): a proxy/models.ts helper reaching into harness/config
// would invert the harness → proxy module dependency direction (CLAUDE.md). It reuses proxy's
// `readApiKey` (the cliproxy client-key discovery) for the cliproxy mode only.
//
// Listing failure is an EXPECTED outcome — the picker degrades to free-text entry — so every
// failure mode is modeled on the Result error channel, never thrown.

// Every supported endpoint answers the OpenAI-style `{ data: [{ id }] }` shape: the cliproxy /models
// route, an OpenAI-compatible /models, AND Anthropic's GET /v1/models (whose `data[].id` carries the
// model id). One schema covers all three; unmodeled fields are ignored.
//
// Only Anthropic's own route adds `capabilities.effort`, `created_at`, and the paging fields `has_more` and
// `last_id`. The OpenAI-style routes and the cliproxy route add `created`. A field of an unknown shape falls
// to `null` through `.catch`, thus it costs that model's effort list or date, or the paging, never the listing.
const capabilitySupportSchema = z.object({ supported: z.boolean() });
const effortCapabilitySchema = z.object({
    supported: z.boolean(),
    low: capabilitySupportSchema.nullish(),
    medium: capabilitySupportSchema.nullish(),
    high: capabilitySupportSchema.nullish(),
    xhigh: capabilitySupportSchema.nullish(),
    max: capabilitySupportSchema.nullish(),
});

/** Upper bound on the models of one listing, far above a real catalog. An endpoint can be one that a client named. */
export const MAX_LISTED_MODELS = 10_000;

const modelsSchema = z.object({
    // The endpoint can be one that a client named, thus only the entries that the listing can keep are parsed.
    data: z
        .array(z.unknown())
        .transform((entries) => entries.slice(0, MAX_LISTED_MODELS))
        .pipe(
            z.array(
                z.object({
                    id: z.string(),
                    created: z.number().nullish().catch(null),
                    created_at: z.string().nullish().catch(null),
                    capabilities: z.object({ effort: effortCapabilitySchema.nullish() }).nullish().catch(null),
                }),
            ),
        ),
    has_more: z.boolean().nullish().catch(null),
    last_id: z.string().nullish().catch(null),
});

/**
 * One listed model: its id, the efforts the picker can select for it (empty when there is none to select), and
 * its release date as an ISO 8601 string, or `null` when the source gives no usable date. The source's date is
 * passed on with no correction.
 */
export type ListedModel = { readonly id: string; readonly efforts: readonly AgentEffort[]; readonly releasedAt: string | null };

/**
 * The efforts of one listed model. A reported capability decides: each neutral rung the model supports,
 * and `xhigh` when the model has `xhigh` or `max`, because the Anthropic provider sends `xhigh` as `max`
 * to a model with no `xhigh`. With no report, an Anthropic wire gets the full ladder, because that
 * provider lowers a rung the model does not accept. The cliproxy route reports nothing, and it serves
 * Claude only. An OpenAI-compatible wire sends the name as it is, thus an unreported model gets no list.
 */
function effortsOf(effort: z.infer<typeof effortCapabilitySchema> | null | undefined, anthropicWire: boolean): readonly AgentEffort[] {
    if (!effort) return anthropicWire ? AGENT_EFFORTS : [];
    if (!effort.supported) return [];
    return AGENT_EFFORTS.filter((rung) =>
        rung === "xhigh" ? effort.xhigh?.supported === true || effort.max?.supported === true : effort[rung]?.supported === true,
    );
}

// Anthropic requires a version header on every request, GET /v1/models included. Pinned to the stable
// published date the Messages API uses; the list-models route is version-stable, so this constant does
// NOT track model releases.
const ANTHROPIC_VERSION = "2023-06-01";

/**
 * Why a model listing could not be produced — each an EXPECTED degradation the picker maps to free-text
 * entry, never a crash:
 * - `connection_invalid` — the `models` config block failed validation (the same fields boot reports);
 * - `key_missing` — no credential to authenticate the listing request (the cliproxy client key is
 *   absent, or `INFLEXA_MODEL_API_KEY` is unset in direct mode);
 * - `key_unusable` — the environment key of direct mode is not a header token (`cause` names its variable);
 * - `unreachable` — the endpoint threw or answered non-2xx (`detail` carries the reason);
 * - `timed_out` — the endpoint gave no full answer within `afterMs`;
 * - `too_large` — a page of the answer was longer than `maxBytes`;
 * - `no_models` — the endpoint answered but listed nothing (empty `data`, or a body that failed the schema);
 * - `proxy_not_started` — the proxy does not run, and the listing of the setup could not start it (`detail` says why).
 */
export type ListModelsError =
    | { type: "connection_invalid"; issues: string }
    | { type: "key_missing" }
    | { type: "key_unusable"; cause: ModelApiKeyRefusal }
    | { type: "unreachable"; detail: string; request: ListingRequest }
    | { type: "timed_out"; afterMs: number; request: ListingRequest }
    | { type: "too_large"; maxBytes: number; request: ListingRequest }
    | { type: "no_models"; request: ListingRequest }
    | { type: "proxy_not_started"; detail: string };

/** Why the listing failed, for a person, as one clause that the model picker shows beside its free-text field. */
function describeListModelsError(e: ListModelsError): string {
    switch (e.type) {
        case "connection_invalid":
            return `the \`models\` config is not valid: ${e.issues}`;
        case "key_missing":
            return "the server has no credential for the model endpoint";
        case "key_unusable":
            return modelApiKeyRefusalReason(e.cause);
        case "unreachable":
            return `the model endpoint did not answer (${e.detail})`;
        case "timed_out":
            return `the model endpoint gave no answer within ${Math.round(e.afterMs / 1000)} s`;
        case "too_large":
            return `the answer of the model endpoint was longer than ${formatIecBytes(e.maxBytes)}`;
        case "no_models":
            return "the model endpoint listed no models";
        case "proxy_not_started":
            return `the model proxy does not run: ${e.detail}`;
        default: {
            const exhaustive: never = e;
            throw new Error(`unhandled ListModelsError: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The wire answer of a listing: each model, or `null` and the reason for a person. A failed listing is an ordinary outcome. */
export function modelListOf(listed: Result<ListedModel[], ListModelsError>): ModelList {
    return listed.match(
        (models): ModelList => ({ models: models.map((model) => ({ id: model.id, efforts: [...model.efforts], releasedAt: model.releasedAt })) }),
        (error): ModelList => ({ models: null, reason: describeListModelsError(error), request: "request" in error ? error.request : null }),
    );
}

/**
 * Upper bound on one model listing, the headers and the body together. The server lifts its idle timeout for
 * `GET /api/v1/models`, thus without this bound a hung endpoint holds the request with no end.
 */
const LIST_MODELS_TIMEOUT_MS = 10_000;

/** The most of one page of a listing that the server reads. A page with descriptions of some hundred models is about 1 MiB. */
export const LISTING_BODY_MAX_BYTES = 8 * 1024 * 1024;

/** The maximum `limit` of the Anthropic List Models route; the default of 20 would cut the catalog to its 20 newest models. */
const ANTHROPIC_PAGE_SIZE = 1000;

/** Upper bound on the pages of one listing, far above a real catalog at {@link ANTHROPIC_PAGE_SIZE} models a page. */
const MAX_LISTING_PAGES = 10;

/** Upper bound on the `last_id` of a page, far above a real model id. */
const MAX_CURSOR_LENGTH = 1024;

/**
 * The effectful seams, injectable so the per-mode request-shaping is unit-testable offline (no real
 * proxy config file, no `process.env`, no network) — mirrors `BootSeams`/`RefreshSeams`. Production
 * callers omit the argument and get the real connection resolution + credential reads + `fetch`.
 */
export type ListModelsSeams = {
    /** The resolved model connection (mode/provider/protocol/baseURL/agents). Real: {@link resolveModelConnection}. */
    readonly resolveConnection: () => ResolvedModelConnection;
    /** Discover the cliproxy client key from the proxy config. Real: {@link readApiKey}. */
    readonly readProxyKey: () => Promise<Result<string, ChatSetupError>>;
    /**
     * The direct-mode secret from the environment, resolved for the connection's configured provider
     * (INFLEXA_MODEL_API_KEY, else the provider-conventional variable). Real: {@link resolveModelApiKey}.
     */
    readonly readModelApiKey: (provider: string) => Result<string | undefined, ModelApiKeyRefusal>;
    /** Resolve the configured `auth` block of the connection on `endpoint` to a wire credential. Real: `createCredentialSource(auth, modelKeySourceOpts(endpoint)).get()`. */
    readonly resolveAuthCredential: (auth: ModelAuthConfig, endpoint: DirectEndpoint) => Promise<Result<Credential, CredentialError>>;
    /** Issue the GET request with the mode-specific headers, aborted by `signal`. Real: {@link fetchModelEndpoint}. */
    readonly fetch: (url: string, headers: Record<string, string>, signal: AbortSignal) => Promise<Response>;
};

const realSeams: ListModelsSeams = {
    resolveConnection: resolveModelConnection,
    readProxyKey: readApiKey,
    readModelApiKey: resolveModelApiKey,
    resolveAuthCredential: (auth, endpoint) => createCredentialSource(auth, modelKeySourceOpts(endpoint)).get(),
    fetch: (url, headers, signal) => fetchModelEndpoint(url, { headers, signal }),
};

/**
 * The wire headers a resolved credential sends on a direct request: the header its SCHEME names —
 * `bearer` → `Authorization`, `x-api-key` → `x-api-key`; the configuration's fact, not the protocol's —
 * plus the version header the anthropic wire requires on every request. This is what lets the picker
 * surfaces authenticate the way the chat path does against a bearer-only gateway: the pre-auth-block
 * assumption "direct anthropic = x-api-key" is exactly what such a gateway rejects.
 */
function credentialHeaders(cred: Credential, protocol: ModelWireProtocol): Record<string, string> {
    const auth: Record<string, string> = cred.scheme === "bearer" ? { Authorization: `Bearer ${cred.token}` } : { "x-api-key": cred.token };
    return protocol === "anthropic" ? { ...auth, "anthropic-version": ANTHROPIC_VERSION } : auth;
}

/** The endpoint + auth headers to enumerate models for `connection`, or a `key_missing` when the credential is absent. */
async function requestFor(
    connection: ResolvedModelConnection,
    seams: ListModelsSeams,
): Promise<Result<{ url: string; headers: Record<string, string> }, ListModelsError>> {
    if (connection.mode === "cliproxy") {
        // Reuse the SAME `/models` route + bearer auth `resolveModelId` uses, over the owned proxy URL —
        // but UNCACHED (this is a fresh call, not `resolveModelId`'s memoized boot resolution).
        const keyResult = await seams.readProxyKey();
        if (keyResult.isErr()) return err({ type: "key_missing" });
        return ok({ url: `${env.cliproxyApiUrl}/models`, headers: { Authorization: `Bearer ${keyResult.value}` } });
    }
    // A configured `auth` block supersedes the static env key — the same precedence the chat path
    // applies — and its scheme decides the wire header. A source that cannot resolve (helper failed,
    // var unset) is the same expected degradation as a missing key: the picker falls to free text.
    if (connection.auth !== undefined) {
        const cred = await seams.resolveAuthCredential(connection.auth, connection);
        if (cred.isErr()) return err({ type: "key_missing" });
        return ok({ url: `${connection.baseURL}/models`, headers: credentialHeaders(cred.value, connection.protocol) });
    }
    const read = seams.readModelApiKey(connection.provider);
    if (read.isErr()) return err({ type: "key_unusable", cause: read.error });
    const key = read.value;
    if (key === undefined) return err({ type: "key_missing" });
    if (connection.protocol === "anthropic") {
        // The configured `baseURL` is the `/v1`-terminated protocol root — the `@ai-sdk/anthropic`
        // convention the chat path already relies on (it POSTs to `{baseURL}/messages`). Listing derives
        // from that SAME value: `GET {baseURL}/models` (Anthropic's List Models route), with the
        // `x-api-key` + `anthropic-version` headers. One configured URL serves both paths and neither
        // re-derives the other's form, so there is no baseURL that lists but cannot chat (or vice versa).
        return ok({ url: `${connection.baseURL}/models`, headers: { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION } });
    }
    // OpenAI-compatible: `GET {baseURL}/models` with bearer auth (the baseURL already carries `/v1` by
    // the OpenAI convention, so it is not re-appended).
    return ok({ url: `${connection.baseURL}/models`, headers: { Authorization: `Bearer ${key}` } });
}

/**
 * List the connection's available model ids for the agent-model picker, UNCACHED. Resolves
 * the configured connection, shapes the mode-specific request (cliproxy `/models`, direct
 * OpenAI-compatible `/models`, direct Anthropic `/models` off the `/v1`-terminated root), and parses the shared `{ data: [{ id }] }`
 * response. Returns each model with its efforts and release date, newest first with the undated models last (the
 * comparator of the default-model rank), or a {@link ListModelsError} the picker maps to free-text entry — every
 * failure is on the Result channel because listing failure is an ordinary, designed outcome, not a fault.
 * A direct Anthropic connection is read page by page, at {@link ANTHROPIC_PAGE_SIZE} models a page. `timeoutMs` bounds
 * the request, and for a paged listing it bounds all pages together.
 */
export async function listConnectionModels(
    seams: ListModelsSeams = realSeams,
    timeoutMs: number = LIST_MODELS_TIMEOUT_MS,
): Promise<Result<ListedModel[], ListModelsError>> {
    const connection = seams.resolveConnection();
    // A malformed `models` block: surface it (same fields boot reports) rather than listing against the
    // silently-substituted default connection.
    if (connection.configError) return err({ type: "connection_invalid", issues: connection.configError.issues });

    const requestResult = await requestFor(connection, seams);
    if (requestResult.isErr()) return err(requestResult.error);
    const { url, headers } = requestResult.value;

    const signal = AbortSignal.timeout(timeoutMs);
    const paged = connection.mode === "direct" && connection.protocol === "anthropic";
    const anthropicWire = connection.mode === "cliproxy" || connection.protocol === "anthropic";

    const entries: { id: string; created: number | undefined; efforts: readonly AgentEffort[] }[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let pagesRead = 1; ; pagesRead++) {
        const pageUrl = paged ? `${url}?limit=${ANTHROPIC_PAGE_SIZE}${cursor === undefined ? "" : `&after_id=${encodeURIComponent(cursor)}`}` : url;
        const read = await readPage(pageUrl, headers, signal, timeoutMs, seams);
        if (read.isErr()) return err(read.error);
        const page = read.value.models;
        const shown = page.data.filter((m) => isListableModelId(m.id));
        // An empty first page is no listing. An empty later page ends the listing with the models read so far.
        if (shown.length === 0 && entries.length === 0) return err({ type: "no_models", request: read.value.request });
        for (const m of shown) {
            if (entries.length >= MAX_LISTED_MODELS) break;
            if (seen.has(m.id)) continue;
            seen.add(m.id);
            entries.push({ id: m.id, created: releaseTimeOf(m), efforts: effortsOf(m.capabilities?.effort, anthropicWire) });
        }
        // A gateway can ignore `after_id` and keep reporting `has_more`. Ending with the models read so far
        // keeps the listing that such a gateway gives from its first page, where a failure would remove it.
        const lastId = page.last_id;
        if (
            !paged ||
            page.has_more !== true ||
            page.data.length === 0 ||
            !lastId ||
            lastId === cursor ||
            // The cursor goes into the next URL: a long one, or one with a lone surrogate that a URL cannot encode, ends
            // the listing with the models read so far.
            lastId.length > MAX_CURSOR_LENGTH ||
            !lastId.isWellFormed() ||
            pagesRead >= MAX_LISTING_PAGES ||
            entries.length >= MAX_LISTED_MODELS
        )
            break;
        cursor = lastId;
    }
    return ok(
        entries
            .sort(byRecencyThenId)
            .map((m) => ({ id: m.id, efforts: m.efforts, releasedAt: m.created === undefined ? null : new Date(m.created * 1000).toISOString() })),
    );
}

/**
 * List the models of a direct endpoint that is not saved, with a credential that the caller resolved: the listing of
 * {@link listConnectionModels} on that connection, thus the same request, pages, and order. `signal` aborts the
 * requests when the client goes away. `auth` is the configured form of `credential`.
 */
export function listEndpointModels(
    endpoint: DirectEndpoint & { readonly protocol: ModelWireProtocol },
    auth: ModelAuthConfig,
    credential: Credential,
    signal: AbortSignal,
): Promise<Result<ListedModel[], ListModelsError>> {
    // Each option is given here, thus a new option of the listing is a compile error at this call. No key of the
    // server goes to an endpoint that a client chose: the `auth` block sends `requestFor` to the given credential, and
    // each reader of a server key gives nothing.
    return listConnectionModels({
        resolveConnection: () => ({ mode: "direct", ...endpoint, auth, agents: {} }),
        resolveAuthCredential: () => Promise.resolve(ok(credential)),
        readModelApiKey: () => ok(undefined),
        readProxyKey: () => Promise.resolve(err({ type: "proxy_key_missing" })),
        fetch: (url, headers, timeout) => fetchModelEndpoint(url, { headers, signal: AbortSignal.any([timeout, signal]) }),
    });
}

/** One page of a listing, and the request that read it. */
type ListingPage = { readonly models: z.infer<typeof modelsSchema>; readonly request: ListingRequest };

/** Read and parse one page of a listing, mapping each failure to the {@link ListModelsError} that the picker shows. */
async function readPage(
    url: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    timeoutMs: number,
    seams: ListModelsSeams,
): Promise<Result<ListingPage, ListModelsError>> {
    // A saved `baseURL` is free text. A text that is not an http URL fails at the fetch as `unreachable`, not here, and
    // its text can hold a password, thus the request names only the route. The message of a fetch error can quote the
    // URL, thus it goes to the client only for an http URL with no user name and no password.
    const parsed = URL.parse(url);
    const http = parsed !== null && (parsed.protocol === "http:" || parsed.protocol === "https:");
    const path = http ? parsed.pathname : "/models";
    const quotable = http && parsed.username === "" && parsed.password === "";
    const request = (status: number | null): ListingRequest => ({ method: "GET", path, status });
    let res: Response;
    // fetch throws on a dead endpoint and on the abort; bridge that throw into the Result channel. Only the
    // timer aborts `signal`, thus an aborted signal is the bound, not a dead endpoint.
    try {
        res = await seams.fetch(url, headers, signal);
    } catch (cause) {
        if (signal.aborted) return err({ type: "timed_out", afterMs: timeoutMs, request: request(null) });
        const detail = quotable ? messageOf(cause) : "the base URL is not an http URL with no user name and no password";
        return err({ type: "unreachable", detail, request: request(null) });
    }
    // TODO(extend): a 503 carrying the proxy's `auth_unavailable` cooldown marker (see `isProxyCooldown`
    // in ../proxy/models.ts, used by `listModelCandidates`) is folded into the generic `unreachable` here,
    // so this surface reports a self-recovering cooldown as an outage; extend `ModelListingError` with a
    // distinct cooldown kind when this listing surface needs the honest message.
    const answered = request(res.status);
    if (!res.ok) {
        // An endpoint can answer with a body that does not end. The cancel frees the connection now.
        await res.body?.cancel().catch(() => undefined);
        return err({ type: "unreachable", detail: `HTTP ${res.status}`, request: answered });
    }
    // The endpoint can be one that a client named, thus the read stops past the bound.
    const body = await readPrefix(res.body, LISTING_BODY_MAX_BYTES, { signal });
    if (body.end === "fault") {
        if (signal.aborted) return err({ type: "timed_out", afterMs: timeoutMs, request: answered });
        return err({ type: "unreachable", detail: messageOf(body.cause), request: answered });
    }
    if (body.end === "bound") return err({ type: "too_large", maxBytes: LISTING_BODY_MAX_BYTES, request: answered });
    const models = JSON.parseWith(body.text, modelsSchema);
    if (!models) return err({ type: "no_models", request: answered });
    return ok({ models, request: answered });
}

// Commit-time accessibility validation for the agent-model picker. Distinct from listing:
// listing shapes a GET the picker turns into rows; this shapes the connection's cheapest "can the
// credential serve THIS id?" check and returns the three-valued verdict the commit decision consumes.
// The cliproxy verdict is delegated verbatim to proxy/models.ts (`checkModelAccess`) — never
// reimplemented here — while the direct-anthropic `count_tokens` request is direct-mode-specific shaping
// that belongs beside `requestFor` (same `x-api-key` + `anthropic-version` headers), with a verdict
// mapping that MUST match `checkModelAccess`'s exactly.

/**
 * Upper bound on a single commit-time accessibility check. The `count_tokens` route is sub-second and
 * unbilled, so this is the "endpoint accepted the connection then never answered" ceiling —
 * not the expected latency. Matched to the launch probe's timeout discipline (setup.ts `PROBE_TIMEOUT_MS`)
 * so a hung endpoint can never wedge the picker's busy state open indefinitely; a trip past it aborts the
 * request, which the mapping below reads as `inconclusive` (the switch commits, never blocks).
 */
const VALIDATE_TIMEOUT_MS = 10_000;

/**
 * The 404 body an Anthropic `count_tokens` endpoint returns for a model the credential cannot serve —
 * `error.type` is the discriminator. Mirrors the shape `checkModelAccess` (proxy/models.ts) reads on the
 * proxy's 404 so this direct-mode verdict maps identically: only `not_found_error` means "inaccessible",
 * a bare/malformed 404 falls through to inconclusive. `JSON.parseWith` yields null on a shape mismatch, so a
 * malformed body never throws.
 */
const countTokensErrorSchema = z.object({ error: z.object({ type: z.string() }) });

/**
 * The most of the 404 body of `count_tokens` that the check reads. An Anthropic error body is some hundred bytes. A
 * longer body is inconclusive.
 */
export const COUNT_TOKENS_ERROR_MAX_BYTES = 64 * 1024;

/**
 * The effectful seams for {@link validateModelSelection}, injectable so the per-mode commit validation is
 * unit-testable offline — mirrors {@link ListModelsSeams}. Production callers omit the argument. The
 * cliproxy path delegates verbatim to {@link checkModelAccess} (its own request + verdict mapping), so
 * that is a seam of its own; `fetch` shapes ONLY the direct-anthropic `count_tokens` POST (a full
 * `RequestInit`, not the listing seam's headers-only GET).
 */
export type ValidateSelectionSeams = {
    /** The resolved model connection. Real: {@link resolveModelConnection}. */
    readonly resolveConnection: () => ResolvedModelConnection;
    /** Discover the cliproxy client key from the proxy config. Real: {@link readApiKey}. */
    readonly readProxyKey: () => Promise<Result<string, ChatSetupError>>;
    /** The direct-mode secret for the connection's provider. Real: {@link resolveModelApiKey}. */
    readonly readModelApiKey: (provider: string) => Result<string | undefined, ModelApiKeyRefusal>;
    /** Resolve the configured `auth` block of the connection on `endpoint` to a wire credential. Real: `createCredentialSource(auth, modelKeySourceOpts(endpoint)).get()`. */
    readonly resolveAuthCredential: (auth: ModelAuthConfig, endpoint: DirectEndpoint) => Promise<Result<Credential, CredentialError>>;
    /** The cliproxy accessibility verdict — request + mapping owned by proxy/models.ts. Real: {@link checkModelAccess}. */
    readonly checkModelAccess: (apiKey: string, modelId: string, signal?: AbortSignal) => Promise<ModelAccess>;
    /** Issue the direct-anthropic `count_tokens` POST. Real: {@link fetchModelEndpoint}. */
    readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
};

const realValidateSeams: ValidateSelectionSeams = {
    resolveConnection: resolveModelConnection,
    readProxyKey: readApiKey,
    readModelApiKey: resolveModelApiKey,
    resolveAuthCredential: (auth, endpoint) => createCredentialSource(auth, modelKeySourceOpts(endpoint)).get(),
    checkModelAccess,
    fetch: fetchModelEndpoint,
};

/**
 * Accessibility-validate a committed model id before the picker persists it, per connection protocol.
 * Returns the three-valued {@link ModelAccess} the commit decision consumes: `served` and
 * `inconclusive` commit, only a definite `not_found` is rejected in-dialog. Every branch that cannot
 * decide resolves to `inconclusive` — the picker must NEVER lose its switch capability to validation:
 *
 * - **cliproxy** → delegate to {@link checkModelAccess} over the proxy client key (never reimplement the
 *   proxy request or its verdict mapping). A missing proxy key is not a user-facing failure — validation
 *   is simply unavailable → `inconclusive`.
 * - **direct `anthropic`** → POST `{baseURL}/messages/count_tokens` with the same `x-api-key` +
 *   `anthropic-version` headers {@link requestFor} shapes for listing; map EXACTLY as `checkModelAccess`
 *   documents: 200 → `served`, 404 with `error.type === "not_found_error"` → `not_found`, anything else
 *   (throw, abort/timeout, other status, malformed body) → `inconclusive`.
 * - **direct `openai-compatible`** → `inconclusive` with no request: no cheap validation route exists, so
 *   the spec commits the selection as before.
 * - **invalid connection config** → `inconclusive` (boot reports the malformed block; validation never
 *   blocks the switch over it).
 */
export async function validateModelSelection(modelId: string, seams: ValidateSelectionSeams = realValidateSeams): Promise<ModelAccess> {
    const connection = seams.resolveConnection();
    if (connection.configError) return "inconclusive";

    if (connection.mode === "cliproxy") {
        const keyResult = await seams.readProxyKey();
        if (keyResult.isErr()) return "inconclusive";
        return seams.checkModelAccess(keyResult.value, modelId, AbortSignal.timeout(VALIDATE_TIMEOUT_MS));
    }
    // Direct mode: only the Anthropic protocol has the unbilled count_tokens route; an
    // openai-compatible endpoint has no cheap check, so its selection commits as before.
    if (connection.protocol !== "anthropic") return "inconclusive";
    // The configured `auth` block supersedes the static env key (the chat path's precedence), its scheme
    // deciding the wire header; an unresolvable source means validation is simply unavailable →
    // inconclusive, the same fail-open as a missing key (the picker must never lose its switch capability).
    let authHeaders: Record<string, string>;
    if (connection.auth !== undefined) {
        const cred = await seams.resolveAuthCredential(connection.auth, connection);
        if (cred.isErr()) return "inconclusive";
        authHeaders = credentialHeaders(cred.value, "anthropic");
    } else {
        // A key that a header cannot carry is no credential: the check is inconclusive, as for no key.
        const key = seams.readModelApiKey(connection.provider).unwrapOr(undefined);
        if (key === undefined) return "inconclusive";
        authHeaders = { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION };
    }

    let res: Response;
    // fetch throws on a dead endpoint or an aborted/timed-out signal; any throw is inconclusive, so a flaky
    // network commits the switch rather than blocking it (the same inconclusive-accept `checkModelAccess` uses).
    try {
        res = await seams.fetch(`${connection.baseURL}/messages/count_tokens`, {
            method: "POST",
            headers: { ...authHeaders, "content-type": "application/json" },
            body: JSON.stringify({ model: modelId, messages: [{ role: "user", content: "ping" }] }),
            signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
        });
    } catch {
        return "inconclusive";
    }
    if (res.status !== 404) {
        await res.body?.cancel().catch(() => undefined);
        return res.ok ? "served" : "inconclusive";
    }
    const read = await readPrefix(res.body, COUNT_TOKENS_ERROR_MAX_BYTES);
    const body = read.end === "whole" ? JSON.parseWith(read.text, countTokensErrorSchema) : null;
    return body?.error.type === "not_found_error" ? "not_found" : "inconclusive";
}

// Context-window probe for the chat model. The conversation agent sends a fixed prefix of about 35k tokens and
// compacts at a hard cap of 180k (harness `CONVERSATION_COMPACTION`), thus a smaller window overflows silently: the
// endpoint truncates the prompt and the model answers without its tools. No route that every endpoint shares
// reports a window, so the probe asks Ollama's own `/api/show`, the backend where small windows occur.

/** The smallest context window that the conversation agent runs in without an overflow before it compacts. */
export const MIN_CONTEXT_WINDOW = 200_000;

/** Upper bound on one context-window probe. A model switch waits for it, thus it stays short. */
const CONTEXT_WINDOW_TIMEOUT_MS = 5_000;

/** The part of an Ollama `POST /api/show` body that carries the trained window, as `<architecture>.context_length`. */
const ollamaShowSchema = z.object({ model_info: z.record(z.string(), z.unknown()) });

/**
 * The context window of one model:
 * - `known` — the endpoint reported the trained window of the model;
 * - `unknown` — the endpoint can serve a small model, but it reported no window;
 * - `not_probed` — the connection serves only Claude-family models, whose windows are above {@link MIN_CONTEXT_WINDOW}.
 */
export type ContextWindow = { type: "known"; tokens: number } | { type: "unknown" } | { type: "not_probed" };

/** The effects of {@link probeContextWindow}. Tests replace each one. */
export type ContextWindowOpts = Pick<ValidateSelectionSeams, "resolveConnection" | "readModelApiKey" | "resolveAuthCredential" | "fetch">;

/** The production {@link ContextWindowOpts}. */
export const DEFAULT_CONTEXT_WINDOW_OPTS: ContextWindowOpts = realValidateSeams;

// The windows that a probe read, by model id. The provider of a model is built synchronously, at boot and at a
// model switch, thus a probe runs first and the build reads the result here. The connection changes only with a
// restart, thus the model id is the full key.
const probedWindows = new Map<string, number>();

/** The window that a probe read for `modelId` in this process, or `undefined`. */
export function probedContextWindow(modelId: string): number | undefined {
    return probedWindows.get(modelId);
}

/**
 * Read the trained window of `modelId` from Ollama's `POST {root}/api/show`, where the root is `baseURL` without its
 * `/v1`. Ollama documents the server's `num_ctx` on no route, thus the value is the upper bound of the window, not
 * the window that the server loads. Each failure, a non-Ollama endpoint's 404 included, gives `null`.
 */
export async function readContextWindow(
    baseURL: string,
    headers: Record<string, string>,
    modelId: string,
    fetchFn: ContextWindowOpts["fetch"],
): Promise<number | null> {
    const root = withoutSuffix(trimTrailing(baseURL, "/"), "/v1");
    let res: Response;
    // fetch throws on a dead endpoint and on the timeout; either way the window stays unknown.
    try {
        res = await fetchFn(`${root}/api/show`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ model: modelId }),
            signal: AbortSignal.timeout(CONTEXT_WINDOW_TIMEOUT_MS),
        });
    } catch {
        return null;
    }
    if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return null;
    }
    const body = await res.jsonWith(ollamaShowSchema);
    if (!body) return null;
    for (const [key, value] of Object.entries(body.model_info)) {
        if (key.endsWith(".context_length") && typeof value === "number" && value > 0) return value;
    }
    return null;
}

/**
 * The context window of `modelId` on the configured connection. A configured `contextWindow` wins. Else only a direct
 * `openai-compatible` connection is probed: the cliproxy and the Anthropic wire serve Claude-family models. A
 * credential that does not resolve sends no auth header, because a local Ollama takes none. A window that the probe
 * reads is kept for {@link probedContextWindow}.
 */
export async function probeContextWindow(modelId: string, opts: ContextWindowOpts = DEFAULT_CONTEXT_WINDOW_OPTS): Promise<ContextWindow> {
    const connection = opts.resolveConnection();
    if (connection.configError || connection.mode === "cliproxy") return { type: "not_probed" };
    if (connection.contextWindow !== undefined) return { type: "known", tokens: connection.contextWindow };
    if (connection.protocol === "anthropic") return { type: "not_probed" };
    let headers: Record<string, string> = {};
    if (connection.auth !== undefined) {
        const cred = await opts.resolveAuthCredential(connection.auth, connection);
        if (cred.isOk()) headers = credentialHeaders(cred.value, connection.protocol);
    } else {
        const key = opts.readModelApiKey(connection.provider).unwrapOr(undefined);
        if (key !== undefined) headers = { Authorization: `Bearer ${key}` };
    }
    const tokens = await readContextWindow(connection.baseURL, headers, modelId, opts.fetch);
    if (tokens === null) return { type: "unknown" };
    probedWindows.set(modelId, tokens);
    return { type: "known", tokens };
}

/** The warning for a chat model with `window`, or `null` when the window is large enough or was not probed. */
export function contextWarning(modelId: string, window: ContextWindow): string | null {
    const minimum = MIN_CONTEXT_WINDOW.toLocaleString("en-US");
    switch (window.type) {
        case "not_probed":
            return null;
        case "unknown":
            return `Inflexa needs a chat model with good tool calling and a context window of at least ${minimum} tokens.`;
        case "known":
            return window.tokens >= MIN_CONTEXT_WINDOW
                ? null
                : `${modelId} has a ${window.tokens.toLocaleString("en-US")}-token context window. Inflexa needs at least ${minimum} tokens and a model with good tool calling.`;
        default: {
            const exhaustive: never = window;
            throw new Error(`unhandled ContextWindow: ${JSON.stringify(exhaustive)}`);
        }
    }
}
