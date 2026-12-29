import { type Result, ok, err } from "neverthrow";
import { z } from "zod";

import { readPrefix } from "../../lib/bytes.ts";
import { env } from "../../lib/env.ts";
import { isPrintableAscii, withoutPrefix } from "../../lib/text.ts";
import { messageOf } from "../../lib/cause.ts";

// CLIProxyAPI (provisioned by `inflexa setup`) exposes an OpenAI-compatible endpoint that routes to
// whichever provider was authenticated. These helpers cover the proxy-endpoint concerns a model caller
// must settle before it can stream: discovering the client API key we baked into the proxy config at
// setup, and electing a default model from the proxy's live `/models` list. Election is a deterministic
// rank (family preference, then recency) walked against the proxy's unbilled `count_tokens` route: the
// advertised list is the proxy's GitHub-sourced registry, not the credential, so some ids answer 404 on
// use — the walk skips those a definite not-found rules out so a model the credential cannot serve is
// never elected while a serviceable one remains. The endpoint and config path are the single source of
// truth in env.ts (`cliproxyApiUrl`, `cliproxyConfigPath`) — not user-overridable, since we own the
// container.

const modelsSchema = z.object({
    data: z.array(
        z.object({
            id: z.string(),
            created: z.number().nullish().catch(null),
            created_at: z.string().nullish().catch(null),
        }),
    ),
});

// `Date.parse` accepts strings that are no RFC 3339 date-time, for example "0", and it moves "2026-02-30" to March.
const rfc3339Schema = z.iso.datetime({ offset: true });

/**
 * The release time of one `/models` entry in Unix seconds, or `undefined` when the entry has no usable date.
 * `created_at` (RFC 3339, the Anthropic route) wins; `created` (Unix seconds, the OpenAI route and the proxy)
 * is read only when `created_at` gives no date. A value of the wrong type, a string that is not an RFC 3339
 * date-time with a valid calendar date, and a number that is not finite give no date. A time of 0 or less also gives no date: Anthropic documents an epoch value
 * for a release date that it does not know, and no model predates the epoch. A time that a JavaScript `Date`
 * cannot represent gives no date as well, thus `new Date(seconds * 1000).toISOString()` never throws on the result.
 */
export function releaseTimeOf(entry: { created?: unknown; created_at?: unknown }): number | undefined {
    const createdAt = rfc3339Schema.safeParse(entry.created_at);
    const fromCreatedAt = createdAt.success ? Date.parse(createdAt.data) / 1000 : Number.NaN;
    return usableReleaseTime(fromCreatedAt) ?? usableReleaseTime(typeof entry.created === "number" ? entry.created : Number.NaN);
}

function usableReleaseTime(seconds: number): number | undefined {
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return Number.isFinite(new Date(seconds * 1000).getTime()) ? seconds : undefined;
}

/**
 * One entry of a `/models` list as the ranking consumes it: the id plus the release time in unix seconds
 * ({@link releaseTimeOf}). The proxy passes `created` through from its GitHub-sourced registry (verified live).
 * `created` is optional so a proxy build that omits it degrades to the id tiebreak —
 * still deterministic — rather than failing the schema.
 */
export type ModelCandidate = { id: string; created?: number };

/**
 * The model families CLIProxyAPI can serve (one per authenticatable account kind), in default-pick
 * preference order, each paired with the vendor slug that names its provider. The `provider` column
 * is read in ONE direction only — provider→family, by {@link modelMatchesProvider} — both as a cliproxy
 * auto-resolve sanity check and to recognize the claude family the election validates. It MUST NEVER be
 * read id→provider to derive a provider identity: the connection's configured `provider` is the sole
 * identity source, and deriving one from a model id here would fabricate provenance. The `family` column
 * feeds {@link rankModelCandidates}.
 *
 * `conventionalDefault` is the CLI's ONLY hardcoded model ids — a declared exception to the otherwise
 * list-driven election (see the model-connection spec). It exists solely as an editable PRE-FILL for
 * direct setups whose endpoint serves no `/models` listing (enterprise gateways routinely don't): keyed
 * on the provider SLUG, not the protocol, because an openai-COMPATIBLE endpoint routinely serves models
 * outside any slug's family and must get no guess. Never written to config without user confirmation and
 * a validation request. ROT RISK: these ids go stale on model deprecation — acceptable only because a
 * stale entry costs one failed setup-time validation and one edit, never a persisted broken config.
 * Families without a confident convention carry none.
 */
const MODEL_FAMILIES = [
    { family: "claude", provider: "anthropic", conventionalDefault: "claude-sonnet-5", conventionalSmall: "claude-haiku-5-5" },
    { family: "gpt", provider: "openai", conventionalDefault: "gpt-5", conventionalSmall: "gpt-5-mini" },
    { family: "gemini", provider: "google", conventionalDefault: "gemini-2.5-pro", conventionalSmall: "gemini-2.5-flash" },
    { family: "qwen", provider: "qwen" },
] as const;

/**
 * The provider slug's conventional default model id for the direct-setup pre-fill, or `null` when the
 * slug has no entry (unknown providers get no guess — a free-text prompt instead). Provider→model is
 * the ALLOWED derivation direction; the id→provider ban above is untouched.
 */
export function conventionalDefaultModel(provider: string): string | null {
    const entry = MODEL_FAMILIES.find((f) => f.provider === provider);
    return entry !== undefined && "conventionalDefault" in entry ? entry.conventionalDefault : null;
}

/**
 * The provider slug's conventional small model id, the default of the `observer` role, or `null` when the slug has no
 * entry or no clear convention. The same rot risk as {@link conventionalDefaultModel} applies.
 */
export function conventionalSmallModel(provider: string): string | null {
    const entry = MODEL_FAMILIES.find((f) => f.provider === provider);
    return entry !== undefined && "conventionalSmall" in entry ? entry.conventionalSmall : null;
}

/**
 * Family preference for the default-model rank (claude > gpt > gemini > qwen), the `family` column of
 * {@link MODEL_FAMILIES}. The user primarily uses Anthropic, so a Claude model is preferred when the
 * authenticated account serves one, then the other known families, then — when none match — the whole
 * list by recency. This keeps the default adapting to whatever `inflexa setup` signed into with no
 * baked-in per-model knowledge. {@link rankModelCandidates} consumes it.
 */
const MODEL_PREFERENCE = MODEL_FAMILIES.map((f) => f.family);
let cachedModelId: string | null = null;

/**
 * Setup failures surfaced before streaming begins — the proxy key is missing, unreachable, reports no
 * models, or is `cooling_down` (a served 503 whose `auth_unavailable` body means every loaded credential
 * is temporarily blocked after upstream errors and recovers on its own, distinct from an outage).
 */
export type ChatSetupError = { type: "proxy_key_missing" } | { type: "proxy_unreachable"; detail: string } | { type: "no_models" } | { type: "cooling_down" };

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- Reads the first quoted entry of the `api-keys:` list: the key at a line start (`m`), white space that holds a line break, a dash, white space, and a quoted value with no inner quote. A string form must find the line start, check the line break in the white space run, and read up to the closing quote, which is longer than the pattern.
const API_KEYS_FIRST_ENTRY = /^api-keys:\s*\n\s*-\s*"([^"]+)"/m;

/** The proxy requires the client API key we generated into its config at setup. */
export async function readApiKey(): Promise<Result<string, ChatSetupError>> {
    const text = await Bun.file(env.cliproxyConfigPath)
        .text()
        .catch(() => "");
    const key = API_KEYS_FIRST_ENTRY.exec(text)?.[1];
    if (!key) return err({ type: "proxy_key_missing" });
    return ok(key);
}

/**
 * Resolve the default chat model from the proxy's `/models`, cached per process. Ranks the listing
 * deterministically ({@link rankModelCandidates}), then walks the candidates to elect one the credential
 * can actually serve: a claude-family candidate is validated via {@link checkModelAccess} and elected on
 * `served` or `inconclusive` — only a definite `not_found` advances to the next; a non-claude-family
 * candidate is elected by rank alone (no cheap validation route exists for it). If every candidate is
 * `not_found`, the top-ranked one is elected unvalidated so the launch probe's completion request — not
 * the election — surfaces the failure: the election never invents a new way for launch to block. The
 * elected winner is cached so every consumer of the auto default in this process (launch probe, harness
 * boot's per-agent fallback) observes the same id without re-walking.
 *
 * `signal` bounds the round-trips for callers that cannot afford to wait on a proxy that accepts the
 * connection and then never answers — the launch-time credential probe, which would otherwise hold the
 * terminal indefinitely. The one signal bounds the `/models` fetch and every validation request in the
 * walk (a shared deadline over the whole election). It is optional because the chat path resolves lazily
 * behind a UI that can already be cancelled, and imposing a deadline on it would only invent a new
 * failure mode.
 */
export async function resolveModelId(apiKey: string, signal?: AbortSignal): Promise<Result<string, ChatSetupError>> {
    if (cachedModelId) return ok(cachedModelId);
    const candidates = await listModelCandidates(apiKey, signal);
    if (candidates.isErr()) return err(candidates.error);
    const ranked = rankModelCandidates(candidates.value);
    const [top] = ranked;
    if (top === undefined) return err({ type: "no_models" });
    cachedModelId = await electModel(top, ranked, apiKey, signal);
    return ok(cachedModelId);
}

/**
 * Fetch and parse the proxy's `/models` list into its raw candidate pool — the single fetch both the
 * election ({@link resolveModelId}) and the setup accessibility sweep consume, so the GET + schema parse
 * lives in one place. The error semantics are exactly the ones the election carried inline before, so its
 * callers are unaffected: a fetch throw (dead endpoint or aborted `signal`) or a non-200 bridges into
 * `proxy_unreachable`, and an empty or schema-mismatched body (`jsonWith` yields null, never a throw) into
 * `no_models`. The one addition is `cooling_down`: a served 503 whose body carries the proxy's
 * `auth_unavailable` marker ({@link isProxyCooldown}) is a temporary all-credential block, not an outage,
 * so the launch gate can report it as its own recover-on-its-own notice. `signal` bounds the round-trip
 * for callers that cannot wait on a proxy that accepts the connection and then never answers (the launch
 * probe); it is optional for the lazy chat path.
 */
export async function listModelCandidates(apiKey: string, signal?: AbortSignal): Promise<Result<ModelCandidate[], ChatSetupError>> {
    let res: Response;
    // fetch throws on a dead endpoint (or an aborted signal); bridge that throw into the Result channel.
    try {
        res = await fetch(`${env.cliproxyApiUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal });
    } catch (cause) {
        return err({ type: "proxy_unreachable", detail: messageOf(cause) });
    }
    // A 503 carrying the proxy's `auth_unavailable` cooldown marker is a temporary all-credential block
    // that recovers on its own — a distinct condition from an outage, surfaced as its own error so the
    // launch gate reports it honestly instead of as a generic unreachable. Any other 503 (or an
    // unrecognized body) falls through to the status-quo `proxy_unreachable` below.
    if (res.status === 503 && (await isProxyCooldown(res))) return err({ type: "cooling_down" });
    if (!res.ok) return err({ type: "proxy_unreachable", detail: `HTTP ${res.status}` });
    const models = await res.jsonWith(modelsSchema);
    const candidates = listedCandidates(models?.data ?? []);
    if (candidates.length === 0) return err({ type: "no_models" });
    return ok(candidates);
}

/** The model list of the Gemini route of the proxy, the only list of the proxy that states the input of each model, for each vendor. */
const modelInputsSchema = z.object({
    models: z.array(z.object({ name: z.string(), supportedInputModalities: z.array(z.string()).optional() })),
});

/**
 * The ids of the models that take no picture, as the proxy states them. A list that does not come, or an entry that
 * states no input, gives no id: a model of unknown input gets the picture, because without it the model works blind,
 * and nearly each chat model takes one.
 */
export async function readTextOnlyModels(apiKey: string, signal?: AbortSignal): Promise<ReadonlySet<string>> {
    const list = await fetch(new URL("/v1beta/models", env.cliproxyApiUrl), { headers: { Authorization: `Bearer ${apiKey}` }, signal })
        .then((res) => (res.ok ? res.jsonWith(modelInputsSchema) : null))
        .catch(() => null);
    const textOnly = (list?.models ?? []).filter((m) => m.supportedInputModalities?.includes("image") === false);
    return new Set(textOnly.map((m) => withoutPrefix(m.name, "models/")));
}

/**
 * True for a listed model id of printable ASCII. A picker prints an id, and a request sends it back as it was listed,
 * thus a listing cannot clean an id: it keeps the id or drops it. The rule is stricter than `visibleText`, which keeps
 * a visible letter outside ASCII: a real catalog names its models in ASCII, thus the strict rule drops no real model,
 * and it needs no list of the characters that a terminal acts on. A person who needs a dropped id types it.
 */
export function isListableModelId(id: string): boolean {
    return Array.from(id).every(isPrintableAscii);
}

/** The candidates of the entries of a `/models` listing, with each id that {@link isListableModelId} refuses dropped. */
export function listedCandidates(data: readonly { id: string; created?: unknown; created_at?: unknown }[]): ModelCandidate[] {
    return data.filter((m) => isListableModelId(m.id)).map((m) => ({ id: m.id, created: releaseTimeOf(m) }));
}

/**
 * Walk the ranked candidates to the first the credential can serve. Claude-family ids are validated with
 * {@link checkModelAccess} — only a definite `not_found` is walked past, while `served`/`inconclusive`
 * elect (a flaky check must not walk past the best candidate). Non-claude-family ids elect by rank alone:
 * `count_tokens` is Anthropic-protocol and only verified through the proxy for claude ids. When every
 * candidate is `not_found`, the top-ranked id is returned unvalidated so downstream probe reporting — not
 * the election — surfaces the failure. Claude-family membership comes from {@link modelMatchesProvider}
 * (provider→family via {@link MODEL_FAMILIES}'s anthropic row), never an id→provider derivation.
 */
async function electModel(top: string, ranked: string[], apiKey: string, signal?: AbortSignal): Promise<string> {
    for (const id of ranked) {
        if (!modelMatchesProvider("anthropic", id)) return id;
        if ((await checkModelAccess(apiKey, id, signal)) !== "not_found") return id;
    }
    return top;
}

/**
 * Test hook: forget the process-wide model cache. Test-only — the cache is deliberately never
 * invalidated at runtime (a proxy's model list changes only across a `inflexa setup`, which restarts
 * the process), so without this every test after the first would observe the first one's resolution.
 */
export function __resetModelCacheForTest(): void {
    cachedModelId = null;
}

/**
 * Rank a `/models` listing into the deterministic default-model order, as a TOTAL order: the same set in
 * any serving order yields the identical sequence. Candidates of the FIRST {@link MODEL_PREFERENCE}
 * family with any match (case-insensitive substring) rank first, ordered by `created` descending — a
 * missing `created` ranks oldest, ties break by id ascending. When no family matches, that same recency
 * order applies to the whole list. Recency (never lexicographic id order) is the primary sort: ascending
 * byte order would rank dated legacy ids (`claude-3-5-…`) first and deterministically elect a stale
 * model. The election walk and setup's model list both consume the ranked ids.
 *
 * Load-bearing on WHY the blind first-family scan is correct: the cliproxy `/models` this consumes is
 * already scoped by the proxy to the AUTHENTICATED account's provider — verified live, an Anthropic proxy
 * lists only claude ids, never the gpt/gemini/qwen/… families its GitHub registry also carries. So the
 * FIRST matching family IS the account's family; `MODEL_PREFERENCE` is not a cross-provider filter (it
 * only breaks the rare tie of several credentials loaded into one proxy at once — and a wrong-family
 * election there is caught loudly by boot's provider-family guard, {@link modelMatchesProvider} in
 * `harness/runtime.ts`, as `model_provider_mismatch`, never served as a silent 404). This is why setup's
 * `modelMatchesProvider` post-filter is a belt-and-braces no-op in practice, not the thing that selects
 * the family.
 */
export function rankModelCandidates(models: ModelCandidate[]): string[] {
    const family = MODEL_PREFERENCE.find((fam) => models.some((m) => m.id.toLowerCase().includes(fam)));
    const pool = family ? models.filter((m) => m.id.toLowerCase().includes(family)) : models;
    // Copy before sorting: the no-family branch aliases the caller's array, and rank must never mutate it.
    return [...pool].sort(byRecencyThenId).map((m) => m.id);
}

/**
 * Total-order comparator for the default-model rank: `created` descending (a missing timestamp ranks
 * oldest — 0 precedes every real unix stamp), ties broken by id ascending so the sort is stable across
 * serving orders. Id order is ONLY ever the tiebreak, never the primary key. The model picker listing
 * sorts with this same comparator, so the rank and the picker cannot disagree on recency.
 */
export function byRecencyThenId(a: ModelCandidate, b: ModelCandidate): number {
    const byCreated = (b.created ?? 0) - (a.created ?? 0);
    if (byCreated !== 0) return byCreated;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The 404 body the proxy forwards for a model the credential cannot serve; `error.type` is the discriminator. */
const countTokensErrorSchema = z.object({ error: z.object({ type: z.string() }) });

/**
 * The most of the 404 body of `count_tokens` that the check reads. An Anthropic error body is some hundred bytes. A
 * longer body is inconclusive.
 */
export const COUNT_TOKENS_ERROR_MAX_BYTES = 64 * 1024;

/**
 * The proxy's cooldown 503 body, anthropic-shaped like every proxy error body: the discriminator is the
 * `auth_unavailable` prefix on `error.message` (verified against the fork — `auth_unavailable: no auth
 * available (providers=…, model=…)`). Only `error.message` is read; the surrounding `type` fields vary.
 */
const cooldownErrorSchema = z.object({ error: z.object({ message: z.string() }) });

/**
 * Whether `res` is the proxy's cooldown 503 — a served 503 whose body carries the `auth_unavailable`
 * marker, meaning every loaded credential is temporarily blocked after upstream errors (the proxy's own
 * cooldown) and will recover on its own while the on-disk credential stays valid. Reads the body via
 * `jsonWith` (null on any shape mismatch, never a throw), so any 503 that is NOT this shape answers false
 * and stays on the caller's generic path. The launch gate couples to this single stable token exactly the
 * way {@link checkModelAccess} couples to `count_tokens`'s `not_found_error` — a fork wire discriminator,
 * degrading to the generic path on mismatch rather than misreporting. The caller MUST have confirmed the
 * status is 503 first: this consumes the response body, so it is only sound on a response the caller is
 * done inspecting otherwise.
 */
export async function isProxyCooldown(res: Response): Promise<boolean> {
    const body = await res.jsonWith(cooldownErrorSchema);
    return body?.error.message.startsWith("auth_unavailable") ?? false;
}

/**
 * The accessibility verdict for one model, three-valued by design — all three are EXPECTED outcomes, not
 * errors, which is why {@link checkModelAccess} returns this plain union rather than a `Result`: no branch
 * is a fault to propagate. `served` — the credential can use the model; `not_found` — the credential
 * definitively cannot (the only verdict that advances the election walk); `inconclusive` — the check
 * itself could not decide, so the election accepts the candidate rather than walking past the best one on
 * a flaky signal.
 */
export type ModelAccess = "served" | "not_found" | "inconclusive";

/**
 * Ask the proxy whether the authenticated credential can serve `modelId`, via the unbilled `count_tokens`
 * route (verified live against the fork: the proxy forwards it upstream with the real credential — an
 * inaccessible model answers 404 `not_found_error`, an accessible one 200 — and Anthropic does not bill
 * it). Returns a three-valued {@link ModelAccess}, never a Result, because every outcome is a normal
 * verdict rather than a failure.
 *
 * The body discrimination is load-bearing: a proxy fork that does not route `count_tokens` at all would
 * 404 EVERY request, so a bare 404 must read as `inconclusive` (degrade to rank-only election) — only a
 * 404 carrying `error.type === "not_found_error"` means "this model is inaccessible". Any throw (fetch
 * failure, or an aborted/timed-out `signal`) is likewise inconclusive. The 404 body comes from an upstream that the
 * cli does not control, thus the check reads at most {@link COUNT_TOKENS_ERROR_MAX_BYTES} of it under the same
 * `signal`, and it cancels each other body unread. A longer or malformed 404 body is inconclusive.
 *
 * Headers are deliberately the `/models` route's (`Authorization: Bearer` with the proxy client key,
 * no `anthropic-version`) rather than the `x-api-key` style the chat POST uses: verified live — the
 * proxy authenticates the client key and injects the provider-side headers upstream itself. If a
 * future fork build demanded more here, every verdict would become inconclusive, which by design
 * degrades election to rank-only and silences stale-pin warnings rather than misreporting anything.
 */
export async function checkModelAccess(apiKey: string, modelId: string, signal?: AbortSignal): Promise<ModelAccess> {
    let res: Response;
    try {
        res = await fetch(`${env.cliproxyApiUrl}/messages/count_tokens`, {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
            body: JSON.stringify({ model: modelId, messages: [{ role: "user", content: "ping" }] }),
            signal,
        });
    } catch {
        return "inconclusive";
    }
    if (res.status !== 404) {
        await res.body?.cancel().catch(() => undefined);
        return res.ok ? "served" : "inconclusive";
    }
    const read = await readPrefix(res.body, COUNT_TOKENS_ERROR_MAX_BYTES, { signal });
    const body = read.end === "whole" ? JSON.parseWith(read.text, countTokensErrorSchema) : null;
    return body?.error.type === "not_found_error" ? "not_found" : "inconclusive";
}

/**
 * True when `modelId`'s family matches the configured provider slug — the cliproxy auto-resolve
 * agreement guard, and the claude-family test the election uses. Reads {@link MODEL_FAMILIES} in the
 * provider→family direction ONLY: the configured provider names one or more families, and the id must
 * contain one of them (case-insensitive substring, same mechanics as {@link rankModelCandidates}). This
 * is NOT id→provider derivation — it never produces a provider identity, only answers "is this the family
 * I expected for the configured provider?". A configured provider absent from the table (e.g. `deepseek`
 * in cliproxy mode) matches nothing, so it is treated as a mismatch — boot then surfaces an actionable
 * error rather than serving a model the route was not built for. With the default provider `anthropic`,
 * only Claude-family ids pass — the sole family that table maps to `anthropic`.
 */
export function modelMatchesProvider(provider: string, modelId: string): boolean {
    const lower = modelId.toLowerCase();
    return MODEL_FAMILIES.some((f) => f.provider === provider && lower.includes(f.family));
}
