import { err, ok, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import pkg from "../../../package.json";
import type { LicenseSource } from "../../api/license.ts";
import { describeCause } from "../../lib/cause.ts";
import { bakedEnv } from "../../lib/env.ts";
import { LOOPBACK_HOST_NAMES } from "../../lib/oauth_callback.ts";
import { installId } from "./store.ts";

/** The credential of a license call: the access token of the signed-in user, or a license key. */
export type LicenseCredential = { readonly kind: "token"; readonly token: string } | { readonly kind: "key"; readonly key: string };

/**
 * The answer of a license call. `licensed` carries the source when Nexus names it, and the release tag of the latest
 * bundle when Nexus could read it. `refused` is a 401: a revoked or unknown key, or a token that Nexus does not accept.
 * A 403 for a token on the license route is `refused` too. `no_answer` is each other failure, with its detail for the
 * person.
 */
export type LicenseAnswer =
    | { readonly kind: "licensed"; readonly source?: LicenseSource; readonly bundleVersion?: string }
    | { readonly kind: "unlicensed" }
    | { readonly kind: "refused" }
    | NoAnswer;

/** What the bundle route gives: the release tag, the SHA-256 of the archive, and a URL that works for a short time. */
export type BundleOffer = {
    readonly version: string;
    readonly sha256: string;
    readonly url: string;
};

/** The answer of a bundle call. `unlicensed` is the 403 `license_required`. */
export type BundleAnswer = { readonly kind: "offer"; readonly offer: BundleOffer } | { readonly kind: "unlicensed" } | { readonly kind: "refused" } | NoAnswer;

type NoAnswer = { readonly kind: "no_answer"; readonly detail: string };

/** Why the server cannot call Nexus at all: a build with no Nexus URL, or an install ID that it cannot keep. */
export type NexusSetupError = { readonly type: "setup_failed"; readonly message: string };

/** What a call to Nexus reads. Tests replace each one. */
export type NexusOpts = {
    readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
    /** `INFLEXA_API_ORIGIN`, or `undefined` in a dev run that has none. */
    readonly baseUrl: string | undefined;
    readonly installId: () => Result<string, { cause: unknown }>;
    readonly cliVersion: string;
    readonly timeoutMs: number;
};

/** The production {@link NexusOpts}. */
export const DEFAULT_NEXUS_OPTS: NexusOpts = {
    fetch: (url, init) => fetch(url, init),
    baseUrl: bakedEnv.nexusUrl,
    installId,
    cliVersion: pkg.version,
    timeoutMs: 15_000,
};

/**
 * True for an origin that can receive a credential: `https:`, or `http:` on a loopback host for a dev stack, with no path,
 * query, or fragment. Any other scheme would put the token or the key on the wire in clear text, or let the server read
 * a local file. A path would be dropped with no message when the route path joins it.
 */
export function isSecureOrigin(value: string): boolean {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    const secure = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOST_NAMES.includes(url.hostname));
    return secure && url.pathname === "/" && url.search === "" && url.hash === "";
}

/** The largest answer of a license route that the server reads. Each answer is a small JSON object. */
const MAX_ANSWER_BYTES = 64 * 1024;

/** The body of `response` as text, or `null` past {@link MAX_ANSWER_BYTES}: a proxy can answer with a large page. */
async function boundedText(response: Response): Promise<string | null> {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    if (response.body !== null) {
        for await (const chunk of response.body) {
            bytes += chunk.byteLength;
            if (bytes > MAX_ANSWER_BYTES) return null;
            chunks.push(chunk);
        }
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
}

const organizationSchema = z.object({ id: z.string().min(1), name: z.string().min(1) });
/**
 * The display fields and `bundleVersion` are optional: an older Nexus sends none, and Nexus omits `bundleVersion` when
 * it cannot read the manifest of the bundle. Such a field that does not parse is dropped, not the answer, because a fault
 * in a name or a version must not end the license.
 */
const licenseSchema = z.object({
    licensed: z.boolean(),
    organizations: z.array(organizationSchema).min(1).optional().catch(undefined),
    key: z
        .object({ nickname: z.string().min(1) })
        .optional()
        .catch(undefined),
    organization: organizationSchema.optional().catch(undefined),
    bundleVersion: z.string().min(1).optional().catch(undefined),
});
const bundleSchema = z.object({ version: z.string(), sha256: z.string(), url: z.string() });
/** The error body of Nexus: `{code, error, message}` with a reason code, or `{code, message}` with none. */
const errorSchema = z.object({ error: z.string().optional(), message: z.string().optional() });

/** `GET /api/v1/me/license` for a token, or `GET /api/v1/license-key` for a key. */
export async function checkLicense(credential: LicenseCredential, opts: NexusOpts = DEFAULT_NEXUS_OPTS): Promise<Result<LicenseAnswer, NexusSetupError>> {
    const path = credential.kind === "token" ? "/api/v1/me/license" : "/api/v1/license-key";
    return (await call(path, credential, opts)).map((reply): LicenseAnswer => {
        // A token without `read:license`, for example from a sign-in before the scope existed, gets 403. A new sign-in
        // gives the scope. A 403 for a key names no fault of the key, thus the key stays.
        if (reply.kind === "forbidden") return credential.kind === "token" ? { kind: "refused" } : { kind: "no_answer", detail: reply.detail };
        if (reply.kind !== "body") return reply;
        const body = JSON.parseWith(reply.text, licenseSchema);
        if (body === null) return { kind: "no_answer", detail: "Nexus gave a license answer that does not parse." };
        if (!body.licensed) return { kind: "unlicensed" };
        const source = licenseSource(credential, body);
        return body.bundleVersion === undefined ? { kind: "licensed", source } : { kind: "licensed", source, bundleVersion: body.bundleVersion };
    });
}

function licenseSource(credential: LicenseCredential, body: z.infer<typeof licenseSchema>): LicenseSource | undefined {
    if (credential.kind === "token") return body.organizations === undefined ? undefined : { kind: "user", organizations: body.organizations };
    if (body.key === undefined || body.organization === undefined) return undefined;
    return { kind: "key", nickname: body.key.nickname, organization: body.organization };
}

/** `GET /api/v1/me/license/bundle` for a token, or `GET /api/v1/license-key/bundle` for a key. */
export async function requestBundle(credential: LicenseCredential, opts: NexusOpts = DEFAULT_NEXUS_OPTS): Promise<Result<BundleAnswer, NexusSetupError>> {
    const path = credential.kind === "token" ? "/api/v1/me/license/bundle" : "/api/v1/license-key/bundle";
    return (await call(path, credential, opts)).map((reply): BundleAnswer => {
        if (reply.kind === "forbidden") return reply.code === "license_required" ? { kind: "unlicensed" } : { kind: "no_answer", detail: reply.detail };
        if (reply.kind !== "body") return reply;
        const offer = JSON.parseWith(reply.text, bundleSchema);
        if (offer === null) return { kind: "no_answer", detail: "Nexus gave a bundle answer that does not parse." };
        return { kind: "offer", offer };
    });
}

type Reply =
    | { readonly kind: "body"; readonly text: string }
    | { readonly kind: "refused" }
    | { readonly kind: "forbidden"; readonly code: string | undefined; readonly detail: string }
    | NoAnswer;

/**
 * One GET of a license route with the credential, the install ID, and the CLI version. A 200 gives its body, a 401
 * is `refused`, a 403 is `forbidden` with its reason code, and each other outcome is `no_answer`.
 */
async function call(path: string, credential: LicenseCredential, opts: NexusOpts): Promise<Result<Reply, NexusSetupError>> {
    if (opts.baseUrl === undefined || !isSecureOrigin(opts.baseUrl)) {
        return err({ type: "setup_failed", message: "This build has no valid INFLEXA_API_ORIGIN, thus it cannot ask for the license of Inflexa Pro." });
    }
    const install = opts.installId();
    if (install.isErr()) {
        return err({ type: "setup_failed", message: `The server cannot keep the install ID: ${describeCause(install.error.cause)}` });
    }
    const headers: Record<string, string> = {
        Accept: "application/json",
        "X-Inflexa-Install-ID": install.value,
        "X-Inflexa-CLI-Version": opts.cliVersion,
    };
    if (credential.kind === "token") headers.Authorization = `Bearer ${credential.token}`;
    else headers["X-Inflexa-License-Key"] = credential.key;

    const url = new URL(path, opts.baseUrl).toString();
    // No redirect: a redirect would carry the credential to an origin that the check above did not pass.
    const response = await ResultAsync.fromPromise(
        opts
            .fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(opts.timeoutMs) })
            .then(async (r) => ({ status: r.status, text: await boundedText(r) })),
        (cause) => cause,
    );
    if (response.isErr()) return ok({ kind: "no_answer", detail: `Nexus did not answer: ${describeCause(response.error)}` });
    const { status, text } = response.value;
    // The status decides a 401 whatever its body: a large error page of a proxy must not keep a revoked key.
    if (status === 401) return ok({ kind: "refused" });
    if (text === null) return ok({ kind: "no_answer", detail: `Nexus answered HTTP ${status} with a body larger than ${MAX_ANSWER_BYTES} bytes` });
    if (status === 200) return ok({ kind: "body", text });
    const body = JSON.parseWith(text, errorSchema);
    const detail = `Nexus answered HTTP ${status}${body?.error === undefined ? "" : ` ${body.error}`}${body?.message === undefined ? "" : `: ${body.message}`}`;
    if (status === 403) return ok({ kind: "forbidden", code: body?.error, detail });
    return ok({ kind: "no_answer", detail });
}
