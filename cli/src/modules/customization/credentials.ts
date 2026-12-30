import { z } from "zod";

import { credentialSourceSchema, readConfig, wireProtocolSchema, type CredentialSourceConfig } from "../../lib/config.ts";
import { createCredentialSource, credentialErrorMessage, type CredentialSource, type CredentialSourceOpts } from "../../lib/credential.ts";
import { env } from "../../lib/env.ts";
import { getLogger } from "../../lib/log.ts";
import { sameDirectEndpoint, type DirectEndpoint } from "../harness/config.ts";
import { createSecretStore, type SecretStore, type SecretStoreOpts } from "./secret_store.ts";

/** Reads the value of a named credential from its source in the config. */
export type CredentialReader = {
    /** The value of the credential, or `undefined` when the config names no such credential or its source gives none. */
    readonly read: (name: string) => Promise<string | undefined>;
};

/** Where a credential reader reads: the `credentials` block of the config, and the store of the typed values. */
export type CredentialReaderOpts = {
    readonly declarations: () => Record<string, unknown> | undefined;
    readonly stored: Pick<SecretStore, "read">;
};

/** The Keychain service of the stored credentials. */
const KEYCHAIN_SERVICE = "inflexa-credential";

/** The store of the values that a user typed for a `stored` credential. */
export function createCredentialStore(opts: Partial<Omit<SecretStoreOpts, "service">> = {}): SecretStore {
    return createSecretStore({ ...opts, service: KEYCHAIN_SERVICE, filePath: opts.filePath ?? env.credentialsPath });
}

/**
 * The account of the key of a direct model connection in the credential store. A credential name has no dot, thus no
 * named credential can take this account.
 */
export const MODEL_KEY_ACCOUNT = "models.connection";

/** The value of {@link MODEL_KEY_ACCOUNT}: the key, and the endpoint that it is for. */
const modelKeyValueSchema = z.object({
    provider: z.string(),
    baseURL: z.string(),
    protocol: wireProtocolSchema.optional(),
    key: z.string().min(1),
});

/** The value of {@link MODEL_KEY_ACCOUNT}, or `undefined` when the store holds none. */
export function readModelKeyAccount(): Promise<string | undefined> {
    return createCredentialStore().read(MODEL_KEY_ACCOUNT);
}

/** The text that the store keeps for the key of `endpoint`. */
export function modelKeyValue(endpoint: DirectEndpoint, key: string): string {
    return JSON.stringify({ provider: endpoint.provider, baseURL: endpoint.baseURL, protocol: endpoint.protocol, key });
}

/**
 * The read of the stored key of the direct connection on `endpoint`, for the `stored` kind of `models.connection.auth`.
 * The store has one account. A write for a new endpoint puts its key there before the restart of a `ready` runtime,
 * and a runtime reads the store again at each refused request. Thus a read gives the key only when the value names
 * `endpoint`: the key of a new endpoint never reaches the old one. `read` gives the value of the account.
 */
export function modelKeySourceOpts(endpoint: DirectEndpoint, read: () => Promise<string | undefined> = readModelKeyAccount): CredentialSourceOpts {
    return {
        forHeader: true,
        readStored: async () => {
            const value = await read();
            const stored = value === undefined ? null : JSON.parseWith(value, modelKeyValueSchema); // the value of the account
            return stored !== null && sameDirectEndpoint(stored, endpoint) ? stored.key : undefined;
        },
    };
}

const DEFAULT_CREDENTIAL_READER_OPTS: CredentialReaderOpts = {
    declarations: () => readConfig().credentials,
    stored: createCredentialStore(),
};

/**
 * A reader over the `credentials` block of the config. Each credential keeps one cached source for as long as its
 * declaration stays the same, thus a helper command runs only when its token ages out. A `stored` credential reads
 * the store at each read, thus a new value applies at once. A source that fails gives `undefined`, and the tool that
 * needs the key reports the missing key.
 */
export function createCredentialReader(opts: CredentialReaderOpts = DEFAULT_CREDENTIAL_READER_OPTS): CredentialReader {
    const sources = new Map<string, { readonly declaration: string; readonly source: CredentialSource }>();
    const log = getLogger("credentials");
    return {
        read: async (name) => {
            const raw = opts.declarations()?.[name];
            if (raw === undefined) return undefined;
            const parsed = credentialSourceSchema.safeParse(raw);
            if (!parsed.success) {
                log.warn({ credential: name }, "the declaration of a credential does not parse");
                return undefined;
            }
            const declared = parsed.data;
            if (declared.kind === "stored") return opts.stored.read(name);
            const declaration = JSON.stringify(declared);
            let entry = sources.get(name);
            if (entry === undefined || entry.declaration !== declaration) {
                entry = { declaration, source: createCredentialSource(asAuthConfig(declared), { readStored: () => opts.stored.read(name), forHeader: false }) };
                sources.set(name, entry);
            }
            const credential = await entry.source.get();
            return credential.match(
                (value) => value.token,
                (error) => {
                    log.warn({ credential: name, reason: credentialErrorMessage(error, "hide") }, "a credential gave no value");
                    return undefined;
                },
            );
        },
    };
}

/** A credential source of the config as the source of a model credential: the scheme names only a wire header, and no consumer here sends one. */
function asAuthConfig(source: Exclude<CredentialSourceConfig, { kind: "stored" }>): Parameters<typeof createCredentialSource>[0] {
    return { ...source, scheme: "bearer" };
}

/** The start of a credential reference in a value of the config. */
export const CREDENTIAL_REFERENCE_OPEN = "${cred:";

/**
 * The text with each `${cred:<name>}` reference replaced by the value of the credential. By default, a reference whose
 * credential has no value becomes an empty string. With `rejectMissing`, a missing or empty value throws so the caller
 * sends no request with an empty credential.
 */
export async function resolveCredentialReferences(text: string, reader: CredentialReader, opts?: { readonly rejectMissing?: boolean }): Promise<string> {
    let out = "";
    let from = 0;
    for (;;) {
        const start = text.indexOf(CREDENTIAL_REFERENCE_OPEN, from);
        if (start === -1) return out + text.slice(from);
        const end = text.indexOf("}", start + CREDENTIAL_REFERENCE_OPEN.length);
        if (end === -1) return out + text.slice(from);
        const value = await reader.read(text.slice(start + CREDENTIAL_REFERENCE_OPEN.length, end));
        if ((value === undefined || value.length === 0) && opts?.rejectMissing === true) {
            throw new Error("a referenced credential has no value");
        }
        out += text.slice(from, start) + (value ?? "");
        from = end + 1;
    }
}
