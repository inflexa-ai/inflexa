import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { randomUUIDv7 } from "bun";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";
import { attestationSchema, publicKeyFingerprint, type ProvPublicKeyJwk } from "@inflexa-ai/prov-kernel";

import { describeCause } from "../../lib/cause.ts";
import { env } from "../../lib/env.ts";
import { errnoCode } from "../../lib/fs.ts";
import { unknownRecordSchema } from "../../lib/json_record.ts";
import { holdsTokenFileLock, withTokenFileLock, type TokenFileLock, type TokenFileLockError } from "../../lib/lock.ts";
import { ASCII_DIGITS, consistsOf } from "../../lib/text.ts";
import { loadPublicKeyJwk, provKeyPath } from "./signing.ts";

// Client-safe local trust store for provenance export verification (`prov_trusted_keys.json`).
// Zero imports from `db/`, `server/`, `bus.ts`, or the harness so `verify_file.ts` (which the TUI
// client imports) can enforce origin key pinning without crossing the client/server boundary.

const HEX_CHARS = `${ASCII_DIGITS}abcdefABCDEF`;
const FINGERPRINT_PREFIX = "sha256:";
const FINGERPRINT_HEX_LEN = 64;
const TRUST_LOCK_OPTS = { waitMs: 5_000, pollMs: 20, staleMs: 30_000, ensureParentDir: true } as const;

/** Normalized Ed25519 public key JWK with only the non-secret RFC 7638 OKP fields retained. */
type MinimalPublicKeyJwk = { kty: "OKP"; crv: "Ed25519"; x: string };

/** One pinned third-party signing key stored in `prov_trusted_keys.json`. */
export type TrustedKeyEntry = {
    /** Operator-chosen unique alias (never `"self"`, which is reserved for this machine's key). */
    readonly name: string;
    /** Canonical RFC 7638 JWK Thumbprint (`sha256:<64 lowercase hex>`). */
    readonly fingerprint: string;
    /** Minimal Ed25519 public JWK when registered from a key or attestation file, or `null` for a bare fingerprint pin. */
    readonly publicKey: ProvPublicKeyJwk | null;
    /** ISO-8601 timestamp when the key was added. */
    readonly addedAt: string;
};

/** On-disk schema for `<configDir>/inflexa/prov_trusted_keys.json`. */
export type TrustedKeysFile = {
    readonly version: 1;
    readonly keys: readonly TrustedKeyEntry[];
};

/** Why a trust-store read, parse, or mutation failed. */
export type TrustedKeyError =
    | { readonly type: "keyring_corrupt"; readonly path: string; readonly detail: string }
    | { readonly type: "local_key_corrupt"; readonly path: string; readonly detail: string }
    | { readonly type: "io_failed"; readonly path: string; readonly cause: unknown }
    | { readonly type: "invalid_key_input"; readonly detail: string }
    | { readonly type: "invalid_name"; readonly detail: string }
    | { readonly type: "duplicate_name"; readonly name: string }
    | { readonly type: "duplicate_fingerprint"; readonly fingerprint: string; readonly existingName: string }
    | { readonly type: "not_found"; readonly ref: string };

const publicKeyEntrySchema = z
    .object({
        kty: z.literal("OKP"),
        crv: z.literal("Ed25519"),
        x: z.string(),
    })
    .nullable();

const trustedKeyEntrySchema = z.object({
    name: z.string().min(1),
    fingerprint: z.string(),
    publicKey: publicKeyEntrySchema,
    addedAt: z.string().min(1),
});

const trustedKeysFileSchema = z.object({
    version: z.literal(1),
    keys: z.array(trustedKeyEntrySchema),
});

let trustedKeysPathOverride: string | null = null;

/** Resolve the trusted keyring file path — tests override via {@link resetTrustedKeysForTests}. */
export function trustedKeysPath(): string {
    return trustedKeysPathOverride ?? env.provTrustedKeysPath;
}

/** Test-only: override (or restore) the path of `prov_trusted_keys.json`. */
export function resetTrustedKeysForTests(overridePath?: string | null): void {
    trustedKeysPathOverride = overridePath ?? null;
}

/** Validate and normalize a bare `sha256:<64 hex>` fingerprint to lowercase, or `null` if not a valid fingerprint literal. */
export function parseFingerprintLiteral(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed.startsWith(FINGERPRINT_PREFIX)) return null;
    const hex = trimmed.slice(FINGERPRINT_PREFIX.length);
    if (hex.length !== FINGERPRINT_HEX_LEN || !consistsOf(hex, HEX_CHARS)) return null;
    return `${FINGERPRINT_PREFIX}${hex.toLowerCase()}`;
}

/** Extract only the non-secret `{ kty, crv, x }` public fields after validating the fingerprint. */
function validatePublicJwk(jwk: Record<string, unknown>): Result<{ fingerprint: string; publicKey: MinimalPublicKeyJwk }, TrustedKeyError> {
    const fp = publicKeyFingerprint(jwk);
    if (fp.isErr()) {
        return err({ type: "invalid_key_input", detail: "key material is not a valid Ed25519 public JWK" });
    }
    const parsed = z.object({ kty: z.literal("OKP"), crv: z.literal("Ed25519"), x: z.string() }).safeParse(jwk);
    if (!parsed.success) {
        return err({ type: "invalid_key_input", detail: "key material is not a valid Ed25519 public JWK" });
    }
    return ok({ fingerprint: fp.value, publicKey: parsed.data });
}

/**
 * Resolve a CLI key argument — accepting a bare `sha256:<64 hex>` fingerprint, a `.sig.json`
 * attestation file, a `prov_key.json` keypair file (reading only `publicKey`), or a standalone
 * Ed25519 public JWK JSON file. Never retains private key material (`d`).
 */
export function resolveKeyInput(input: string): Result<{ fingerprint: string; publicKey: ProvPublicKeyJwk | null }, TrustedKeyError> {
    const literal = parseFingerprintLiteral(input);
    if (literal !== null) {
        return ok({ fingerprint: literal, publicKey: null });
    }

    let raw: string;
    try {
        raw = readFileSync(input, "utf-8");
    } catch (cause) {
        return err({
            type: "invalid_key_input",
            detail: `cannot read key file "${input}" (and it is not a sha256:<64 hex> fingerprint): ${describeCause(cause)}`,
        });
    }

    const obj = JSON.parseWith(raw, unknownRecordSchema);
    if (obj === null) {
        return err({ type: "invalid_key_input", detail: `"${input}" does not contain a valid JSON object` });
    }

    // 1. `.sig.json` attestation sidecar
    const att = attestationSchema.safeParse(obj);
    if (att.success) {
        return validatePublicJwk(att.data.publicKey);
    }

    // 2. `prov_key.json` keypair wrapper (read ONLY `publicKey`, never `privateKey`)
    const wrapped = z.object({ publicKey: unknownRecordSchema }).safeParse(obj);
    if (wrapped.success) {
        return validatePublicJwk(wrapped.data.publicKey);
    }

    // 3. Direct Ed25519 public JWK
    if (obj.kty === "OKP") {
        return validatePublicJwk(obj);
    }

    return err({
        type: "invalid_key_input",
        detail: `"${input}" is not a recognized Ed25519 public JWK, prov_key.json, or .sig.json attestation`,
    });
}

/**
 * Load `<configDir>/inflexa/prov_trusted_keys.json`. Missing file (`ENOENT`) returns an empty
 * keyring; a malformed, schema-invalid, or internally inconsistent keyring FAILS CLOSED with
 * `keyring_corrupt` rather than treating it as empty.
 */
export function loadTrustedKeys(): Result<TrustedKeysFile, TrustedKeyError> {
    const path = trustedKeysPath();
    let raw: string;
    try {
        raw = readFileSync(path, "utf-8");
    } catch (cause) {
        if (errnoCode(cause) === "ENOENT") return ok({ version: 1, keys: [] });
        return err({ type: "io_failed", path, cause });
    }

    const parsed = JSON.parseWith(raw, trustedKeysFileSchema);
    if (parsed === null) {
        return err({ type: "keyring_corrupt", path, detail: "JSON is malformed or does not match the v1 keyring schema" });
    }

    const keys: TrustedKeyEntry[] = [];
    for (const entry of parsed.keys) {
        const normalizedFp = parseFingerprintLiteral(entry.fingerprint);
        if (normalizedFp === null) {
            return err({ type: "keyring_corrupt", path, detail: `entry "${entry.name}" carries an invalid fingerprint` });
        }
        if (entry.publicKey !== null) {
            const fp = publicKeyFingerprint(entry.publicKey);
            if (fp.isErr() || fp.value !== normalizedFp) {
                return err({
                    type: "keyring_corrupt",
                    path,
                    detail: `entry "${entry.name}" has a publicKey whose thumbprint does not match its fingerprint`,
                });
            }
        }
        keys.push({
            name: entry.name,
            fingerprint: normalizedFp,
            publicKey: entry.publicKey,
            addedAt: entry.addedAt,
        });
    }
    return ok({ version: 1, keys });
}

function mapTrustLockError(lockPath: string, error: TokenFileLockError): TrustedKeyError {
    return {
        type: "io_failed",
        path: lockPath,
        cause: error.type === "timed_out" ? new Error(`timed out waiting for trusted keyring lock at ${lockPath}`) : error.cause,
    };
}

/** Persist `prov_trusted_keys.json` atomically (temp + rename) with mode `0600` under a `0700` parent while verifying lock ownership. */
function saveTrustedKeys(file: TrustedKeysFile, lock: TokenFileLock): Result<void, TrustedKeyError> {
    const path = trustedKeysPath();
    const tmp = `${path}.${randomUUIDv7()}.tmp`;
    try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        const held = holdsTokenFileLock(lock);
        if (held.isErr() || !held.value) {
            rmSync(tmp, { force: true });
            return err({ type: "io_failed", path, cause: new Error("lost trusted keyring lock before atomic rename") });
        }
        renameSync(tmp, path);
        return ok(undefined);
    } catch (cause) {
        try {
            rmSync(tmp, { force: true });
        } catch {
            // temp may not have been created
        }
        return err({ type: "io_failed", path, cause });
    }
}

/** Pin a third-party signer key under `name` in `prov_trusted_keys.json` under an advisory file lock. */
export async function addTrustedKey(name: string, input: string): Promise<Result<TrustedKeyEntry, TrustedKeyError>> {
    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
        return err({ type: "invalid_name", detail: "Key name must not be empty." });
    }
    if (trimmedName === "self") {
        return err({ type: "invalid_name", detail: '"self" is reserved for this machine\'s own signing key.' });
    }

    const resolvedResult = resolveKeyInput(input);
    if (resolvedResult.isErr()) return err(resolvedResult.error);
    const resolved = resolvedResult.value;

    const lockPath = `${trustedKeysPath()}.lock`;
    const locked = await withTokenFileLock(lockPath, TRUST_LOCK_OPTS, (lock): Result<TrustedKeyEntry, TrustedKeyError> =>
        loadTrustedKeys().andThen((file): Result<TrustedKeyEntry, TrustedKeyError> => {
            if (file.keys.some((k) => k.name === trimmedName)) {
                return err({ type: "duplicate_name", name: trimmedName });
            }
            const existingByFp = file.keys.find((k) => k.fingerprint === resolved.fingerprint);
            if (existingByFp !== undefined) {
                return err({ type: "duplicate_fingerprint", fingerprint: resolved.fingerprint, existingName: existingByFp.name });
            }
            const entry: TrustedKeyEntry = {
                name: trimmedName,
                fingerprint: resolved.fingerprint,
                publicKey: resolved.publicKey,
                addedAt: new Date().toISOString(),
            };
            return saveTrustedKeys({ version: 1, keys: [...file.keys, entry] }, lock).map(() => entry);
        }),
    );
    return locked.mapErr((e) => mapTrustLockError(lockPath, e)).andThen((r) => r);
}

/** Remove a pinned key from `prov_trusted_keys.json` by exact name or fingerprint under an advisory file lock. */
export async function removeTrustedKey(ref: string): Promise<Result<TrustedKeyEntry, TrustedKeyError>> {
    const trimmed = ref.trim();
    const normalizedFp = parseFingerprintLiteral(trimmed);
    const lockPath = `${trustedKeysPath()}.lock`;
    const locked = await withTokenFileLock(lockPath, TRUST_LOCK_OPTS, (lock): Result<TrustedKeyEntry, TrustedKeyError> =>
        loadTrustedKeys().andThen((file): Result<TrustedKeyEntry, TrustedKeyError> => {
            const index = file.keys.findIndex((k) => k.name === trimmed || (normalizedFp !== null && k.fingerprint === normalizedFp));
            const removed = index === -1 ? undefined : file.keys[index];
            if (removed === undefined) {
                return err({ type: "not_found", ref: trimmed });
            }
            const remaining = file.keys.filter((_, i) => i !== index);
            return saveTrustedKeys({ version: 1, keys: remaining }, lock).map(() => removed);
        }),
    );
    return locked.mapErr((e) => mapTrustLockError(lockPath, e)).andThen((r) => r);
}

/** Read this machine's local public JWK and its RFC 7638 fingerprint, or `null` when no key exists yet. */
export function loadLocalKeyIdentity(): Result<{ fingerprint: string; publicKey: ProvPublicKeyJwk } | null, TrustedKeyError> {
    const path = provKeyPath();
    const localResult = loadPublicKeyJwk();
    if (localResult.isErr()) {
        return err({
            type: "local_key_corrupt",
            path,
            detail: `local signing keypair is corrupt (${localResult.error.type})`,
        });
    }
    if (localResult.value === null) return ok(null);
    const fp = publicKeyFingerprint(localResult.value);
    if (fp.isErr()) {
        return err({ type: "local_key_corrupt", path, detail: "local signing keypair has invalid public key material" });
    }
    return ok({ fingerprint: fp.value, publicKey: localResult.value });
}

/**
 * Resolve the trusted RFC 7638 fingerprint set for export verification:
 * - When `explicitKey` (`--key`) is provided: strictly ONLY that single key/fingerprint.
 * - Otherwise: this machine's own key (when present) union all entries in `prov_trusted_keys.json`.
 * Fails closed if the local keypair or `prov_trusted_keys.json` is corrupt.
 */
export function resolveTrustedFingerprints(explicitKey?: string): Result<string[], TrustedKeyError> {
    if (explicitKey !== undefined) {
        return resolveKeyInput(explicitKey).map((resolved) => [resolved.fingerprint]);
    }
    return loadTrustedKeys().andThen((file) =>
        loadLocalKeyIdentity().map((local) => {
            const fps = new Set<string>();
            if (local !== null) fps.add(local.fingerprint);
            for (const entry of file.keys) fps.add(entry.fingerprint);
            return [...fps];
        }),
    );
}

/** Human-readable explanation of a {@link TrustedKeyError}. */
export function describeTrustedKeyError(error: TrustedKeyError): string {
    switch (error.type) {
        case "keyring_corrupt":
            return `Trusted keyring at ${error.path} is corrupt: ${error.detail}`;
        case "local_key_corrupt":
            return `Local provenance signing keypair at ${error.path} is corrupt: ${error.detail}`;
        case "io_failed":
            return `Could not access trusted keyring at ${error.path}: ${describeCause(error.cause)}`;
        case "invalid_key_input":
            return error.detail;
        case "invalid_name":
            return error.detail;
        case "duplicate_name":
            return `A trusted key named "${error.name}" already exists.`;
        case "duplicate_fingerprint":
            return `Key ${error.fingerprint} is already trusted under the name "${error.existingName}".`;
        case "not_found":
            return `No trusted key matches "${error.ref}".`;
        default: {
            const exhaustive: never = error;
            throw new Error(`unhandled trusted key error: ${String(exhaustive)}`);
        }
    }
}
