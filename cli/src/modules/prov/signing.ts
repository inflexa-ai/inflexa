import { readFileSync, writeFileSync, mkdirSync, linkSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUIDv7 } from "bun";
import { type Result, ResultAsync, ok, err } from "neverthrow";
import { z } from "zod";
import { importPrivateKeyJwk, importPublicKeyJwk, publicKeyFingerprint, type ProvPublicKeyJwk, type ProvSigningError } from "@inflexa-ai/prov-kernel";
import { env } from "../../lib/env.ts";
import { errnoCode } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";

/**
 * The Ed25519 signing-key FILE lifecycle: generate-on-first-use, JWK persistence at
 * `env.provKeyPath`, and race-safe adoption across concurrent processes. The crypto primitives
 * themselves (chain hash, sign, verify, JWK import) are `@inflexa-ai/prov-kernel`'s; this module
 * owns only where the keypair lives on this machine.
 *
 * Provenance is never written unsigned — every failure to obtain the keypair surfaces as a
 * {@link ProvSigningError} on the err channel, forcing the caller to handle or propagate rather
 * than silently skip signing. Only confirmed `ENOENT` maps to absence (`ok(null)`); any other read
 * error, malformed JSON, JSON `null`, or invalid JWK fails closed as `keypair_corrupt` and never
 * unlinks or replaces `prov_key.json`.
 */

const log = getLogger("prov:signing");

const storedKeypairSchema = z.object({
    publicKey: z.looseObject({
        kty: z.literal("OKP"),
        crv: z.literal("Ed25519"),
        x: z.string(),
    }),
    privateKey: z.looseObject({
        kty: z.literal("OKP"),
        crv: z.literal("Ed25519"),
        x: z.string(),
        d: z.string(),
    }),
});

type StoredKeypair = z.infer<typeof storedKeypairSchema>;

/** In-memory imported keypair — cached for the process lifetime to avoid re-importing on every flush. */
export type ImportedKeypair = { publicKey: CryptoKey; privateKey: CryptoKey };

let cached: ImportedKeypair | null = null;
// Set after a corrupt or unimportable keypair is encountered, so we don't re-read the file and
// retry crypto.subtle.importKey on every flush cycle for the rest of the process.
let importFailed = false;

/** Resolve the keypair file path — tests override via `keyPathOverride`; production uses `env.provKeyPath`. */
let keyPathOverride: string | null = null;

/** Resolve the active provenance keypair path — production uses `env.provKeyPath`; tests override via {@link resetSigningForTests}. */
export function provKeyPath(): string {
    return keyPathOverride ?? env.provKeyPath;
}

function keyPath(): string {
    return provKeyPath();
}

// --- Keypair lifecycle ---

async function generateKeypair(): Promise<CryptoKeyPair> {
    return crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
}

async function exportKeypair(kp: CryptoKeyPair): Promise<Record<string, unknown>> {
    const [publicKey, privateKey] = await Promise.all([crypto.subtle.exportKey("jwk", kp.publicKey), crypto.subtle.exportKey("jwk", kp.privateKey)]);
    return { publicKey: { ...publicKey }, privateKey: { ...privateKey } };
}

/** Import a stored JWK pair through the kernel's import primitives; a failed import is a corrupt keypair. */
function importKeypair(stored: StoredKeypair): ResultAsync<ImportedKeypair, ProvSigningError> {
    return ResultAsync.combine([importPublicKeyJwk(stored.publicKey), importPrivateKeyJwk(stored.privateKey)])
        .map(([publicKey, privateKey]): ImportedKeypair => ({ publicKey, privateKey }))
        .mapErr((e): ProvSigningError => ({ type: "keypair_corrupt", cause: e }));
}

/**
 * Single strict keypair file reader shared by {@link loadOrGenerateKeypair},
 * {@link loadPublicKeyJwk}, and {@link loadPublicKey}. Returns `ok(null)` ONLY on `ENOENT`; every
 * other read error (`EACCES`, `EISDIR`), malformed JSON, JSON `null`, invalid JWK structure, or
 * non-canonical/private-carrying `publicKey` fails closed with `err(keypair_corrupt)`.
 */
function readStoredKeypairFile(): Result<StoredKeypair | null, ProvSigningError> {
    let raw: string;
    try {
        raw = readFileSync(keyPath(), "utf-8");
    } catch (cause) {
        if (errnoCode(cause) === "ENOENT") return ok(null);
        return err({ type: "keypair_corrupt", cause });
    }
    const parsed = JSON.parseWith(raw, storedKeypairSchema);
    if (parsed === null || parsed.privateKey.x !== parsed.publicKey.x) {
        return err({ type: "keypair_corrupt", cause: new Error("provenance keypair file is malformed") });
    }
    return publicKeyFingerprint(parsed.publicKey).map(() => parsed);
}

/**
 * Atomically persist a newly generated keypair: write to a random UUIDv7 temp file with
 * `O_CREAT|O_EXCL` (`wx`, mode `0600`), then hard-link to the target path. `linkSync` fails with
 * `EEXIST` if any file already occupies the path so an existing keypair (valid or corrupt) is never
 * unlinked or overwritten. Returns `"created"` if this process won, `"exists"` on `EEXIST`.
 */
function writeKeypairFileExclusive(stored: Record<string, unknown>): "created" | "exists" {
    const target = keyPath();
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const tmp = `${target}.${randomUUIDv7()}.tmp`;
    try {
        writeFileSync(tmp, JSON.stringify(stored, null, 2), { flag: "wx", mode: 0o600 });
        // Hard-link is atomic and exclusive — fails EEXIST if target was created between
        // our ENOENT check and now, preventing the second process from clobbering any file.
        try {
            linkSync(tmp, target);
            return "created";
        } catch (e: unknown) {
            if (errnoCode(e) === "EEXIST") return "exists";
            throw e;
        }
    } finally {
        try {
            unlinkSync(tmp);
        } catch {
            // temp may not exist if writeFileSync failed before creating it
        }
    }
}

/**
 * Load the signing keypair from disk, or generate and persist one on first use (`ENOENT` only).
 * Returns `err(ProvSigningError)` when the keypair is corrupt, unreadable, or cannot be obtained —
 * provenance is never written unsigned and an existing file is never replaced. Cached for the
 * process lifetime.
 *
 * Race-safe: if two processes both observe `ENOENT` and generate concurrently, the exclusive write
 * ensures exactly one wins; the loser adopts the winner's key from disk.
 */
export async function loadOrGenerateKeypair(): Promise<Result<ImportedKeypair, ProvSigningError>> {
    if (cached) return ok(cached);
    if (importFailed) return err({ type: "keypair_corrupt" });

    const stored = readStoredKeypairFile();
    if (stored.isErr()) {
        importFailed = true;
        return err(stored.error);
    }
    if (stored.value !== null) {
        const imported = await importKeypair(stored.value);
        if (imported.isErr()) {
            importFailed = true;
            return err(imported.error);
        }
        cached = imported.value;
        return ok(cached);
    }

    try {
        const kp = await generateKeypair();
        const exported = await exportKeypair(kp);
        if (writeKeypairFileExclusive(exported) === "exists") {
            const winner = readStoredKeypairFile();
            if (winner.isErr()) {
                importFailed = true;
                return err(winner.error);
            }
            if (winner.value === null) return err({ type: "keypair_race_lost" });
            const imported = await importKeypair(winner.value);
            if (imported.isErr()) {
                importFailed = true;
                return err(imported.error);
            }
            cached = imported.value;
            log.info("adopted provenance signing keypair from concurrent process");
            return ok(cached);
        }
        cached = { publicKey: kp.publicKey, privateKey: kp.privateKey };
        log.info("generated provenance signing keypair");
        return ok(cached);
    } catch (cause) {
        return err({ type: "keypair_generation_failed", cause });
    }
}

/**
 * Load only the public key JWK from disk (without generating a new keypair).
 * Returns `ok(null)` ONLY when `prov_key.json` does not exist (`ENOENT`), and
 * `err({ type: "keypair_corrupt" })` when the file exists but cannot be read or parsed as a valid
 * Ed25519 keypair file.
 */
export function loadPublicKeyJwk(): Result<ProvPublicKeyJwk | null, ProvSigningError> {
    return readStoredKeypairFile().map((stored): ProvPublicKeyJwk | null =>
        stored === null
            ? null
            : {
                  kty: stored.publicKey.kty,
                  crv: stored.publicKey.crv,
                  x: stored.publicKey.x,
              },
    );
}

/**
 * Load only the public key (for verification when the private key is not needed).
 * Returns `ok(null)` ONLY when `prov_key.json` does not exist (`ENOENT`); a malformed or
 * unimportable keypair file fails closed with `err(keypair_corrupt)`.
 */
export async function loadPublicKey(): Promise<Result<CryptoKey | null, ProvSigningError>> {
    if (cached) return ok(cached.publicKey);
    const jwkResult = loadPublicKeyJwk();
    if (jwkResult.isErr()) return err(jwkResult.error);
    if (jwkResult.value === null) return ok(null);
    return (await importPublicKeyJwk(jwkResult.value)).mapErr((cause): ProvSigningError => ({ type: "keypair_corrupt", cause }));
}

/** Reset the cached keypair and optionally override the key path — test-only. */
export function resetSigningForTests(overridePath?: string | null): void {
    cached = null;
    importFailed = false;
    keyPathOverride = overridePath ?? null;
}
