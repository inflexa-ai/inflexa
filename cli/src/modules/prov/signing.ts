import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUIDv7 } from "bun";
import { type Result, ResultAsync, err, errAsync, ok, okAsync } from "neverthrow";
import { z } from "zod";
import { importPrivateKeyJwk, importPublicKeyJwk, signHexDigest, verifyHexDigest, type ProvSigningError } from "@inflexa-ai/prov-kernel";
import { env } from "../../lib/env.ts";
import { errnoCode, syncFolder } from "../../lib/fs.ts";
import { unknownRecordSchema } from "../../lib/json_record.ts";
import { getLogger } from "../../lib/log.ts";

/**
 * The Ed25519 signing-key FILE lifecycle: generate-on-first-use, JWK persistence at
 * `env.provKeyPath`, and race-safe adoption across concurrent processes. The crypto primitives
 * themselves (chain hash, sign, verify, JWK import) are `@inflexa-ai/prov-kernel`'s; this module
 * owns only where the keypair lives on this machine.
 *
 * Provenance is never written unsigned — every failure to obtain the keypair surfaces as a
 * {@link ProvSigningError} on the err channel, forcing the caller to handle or propagate rather
 * than silently skip signing.
 *
 * Only an absent file means "no key". A file that exists is the person's private key, whatever its state: no code
 * here removes or replaces it, because a replaced key can never verify or extend the history that it signed.
 */

const log = getLogger("prov:signing");

/** The on-disk JWK keypair shape. A JWK is a loose object, whose members the kernel import checks. */
const storedKeypairSchema = z.object({ publicKey: unknownRecordSchema, privateKey: unknownRecordSchema });

type StoredKeypair = z.infer<typeof storedKeypairSchema>;

/** A key file that exists, but that is damaged or does not read. {@link damagedKeyMessage} gives its text. */
export type DamagedKeyError = Extract<ProvSigningError, { type: "keypair_corrupt" }>;

/** In-memory imported keypair — cached for the process lifetime to avoid re-importing on every flush. */
export type ImportedKeypair = { publicKey: CryptoKey; privateKey: CryptoKey };

let cached: ImportedKeypair | null = null;

/** Resolve the keypair file path — tests override via `keyPathOverride`; production uses `env.provKeyPath`. */
let keyPathOverride: string | null = null;

function keyPath(): string {
    return keyPathOverride ?? env.provKeyPath;
}

// --- Keypair lifecycle ---

async function generateKeypair(): Promise<CryptoKeyPair> {
    return crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
}

async function exportKeypair(kp: CryptoKeyPair): Promise<StoredKeypair> {
    const [publicKey, privateKey] = await Promise.all([crypto.subtle.exportKey("jwk", kp.publicKey), crypto.subtle.exportKey("jwk", kp.privateKey)]);
    return { publicKey: { ...publicKey }, privateKey: { ...privateKey } };
}

const PROBE_DIGEST = "00".repeat(32);

/** Import a stored JWK pair through the kernel's import primitives. */
function importKeypair(stored: StoredKeypair): ResultAsync<ImportedKeypair, DamagedKeyError> {
    return (
        ResultAsync.combine([importPublicKeyJwk(stored.publicKey), importPrivateKeyJwk(stored.privateKey)])
            // WebCrypto imports a private key whose `d` does not belong to the public key, and signs with it. Only a
            // signature shows the damage.
            .andThen(([publicKey, privateKey]) =>
                signHexDigest(privateKey, PROBE_DIGEST)
                    .andThen((signature) => verifyHexDigest(publicKey, signature, PROBE_DIGEST))
                    .map((matches): ImportedKeypair | null => (matches ? { publicKey, privateKey } : null)),
            )
            .mapErr((cause): DamagedKeyError => ({ type: "keypair_corrupt", cause }))
            .andThen((keypair) => (keypair === null ? errAsync<ImportedKeypair, DamagedKeyError>({ type: "keypair_corrupt" }) : okAsync(keypair)))
    );
}

/** The one read of the key file. `null` only when no file exists; a good pair is cached for the process lifetime. */
function readKeypair(): ResultAsync<ImportedKeypair | null, DamagedKeyError> {
    if (cached) return okAsync(cached);
    let text: string;
    try {
        text = readFileSync(keyPath(), "utf-8");
    } catch (cause) {
        return errnoCode(cause) === "ENOENT" ? okAsync(null) : errAsync({ type: "keypair_corrupt", cause });
    }
    const stored = JSON.parseWith(text, storedKeypairSchema);
    if (stored === null) return errAsync({ type: "keypair_corrupt" });
    return importKeypair(stored).map((keypair) => (cached = keypair));
}

/** What the person reads about a {@link DamagedKeyError}: the file, the effect, and the remedy. */
export function damagedKeyMessage(error: DamagedKeyError): string {
    const code = errnoCode(error.cause);
    return (
        `The provenance signing key ${keyPath()} ${code === undefined ? "is damaged" : `cannot be read (${code})`}. ` +
        "Your analyses continue, but their provenance is not saved until you repair the key. " +
        "Repair it before inflexa stops, because the unsaved provenance is only in memory. " +
        "Restore the file from a backup, or correct its permissions. " +
        "If you cannot, move the file away: inflexa then makes a new key, which does not verify the provenance that the old key signed."
    );
}

/**
 * Atomically persist a new keypair: write and sync a temporary file, then hard-link it to the target path. `linkSync`
 * fails with EEXIST if a file already has the path, so no key is ever overwritten. Returns `"created"` if this process
 * won, and `"exists"` otherwise.
 */
function writeKeypairFileExclusive(stored: StoredKeypair): "created" | "exists" {
    const target = keyPath();
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    // Not the PID: two containers that share the folder can have the same one, and a second write to the file would
    // change the bytes of the key that the first one linked.
    const tmp = `${target}.${randomUUIDv7()}.tmp`;
    try {
        const fd = openSync(tmp, "wx", 0o600);
        try {
            writeFileSync(fd, JSON.stringify(stored, null, 2));
            // Before the link: a power loss must not leave the name of the key on an empty file, which nothing repairs.
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        try {
            linkSync(tmp, target);
        } catch (e: unknown) {
            if (errnoCode(e) === "EEXIST") return "exists";
            throw e;
        }
        syncFolder(dirname(target));
        return "created";
    } finally {
        try {
            unlinkSync(tmp);
        } catch {
            // temp may not exist if openSync failed before creating it
        }
    }
}

/**
 * Load the signing keypair from disk, or generate and persist one when no key file exists. Returns
 * `err(ProvSigningError)` when the keypair cannot be obtained — provenance is never written
 * unsigned. A failure is not cached: a file that the person repairs works at the next call.
 *
 * Race-safe: if two processes both miss the read and generate concurrently, the exclusive write
 * ensures exactly one wins; the loser adopts the winner's key from disk.
 */
export async function loadOrGenerateKeypair(): Promise<Result<ImportedKeypair, ProvSigningError>> {
    const stored = await readKeypair();
    if (stored.isErr()) return err(stored.error);
    if (stored.value) return ok(stored.value);

    try {
        const kp = await generateKeypair();
        if (writeKeypairFileExclusive(await exportKeypair(kp)) === "created") {
            log.info("generated provenance signing keypair");
            cached = { publicKey: kp.publicKey, privateKey: kp.privateKey };
            return ok(cached);
        }
    } catch (cause) {
        return err({ type: "keypair_generation_failed", cause });
    }
    const winner = await readKeypair();
    if (winner.isErr()) return err(winner.error);
    if (!winner.value) return err({ type: "keypair_race_lost" });
    log.info("adopted provenance signing keypair from concurrent process");
    return ok(winner.value);
}

/** Load only the public key, for a verification. `null` when no key file exists; it never makes one. */
export function loadPublicKey(): ResultAsync<CryptoKey | null, DamagedKeyError> {
    return readKeypair().map((keypair) => keypair?.publicKey ?? null);
}

/** Reset the cached keypair and optionally override the key path — test-only. */
export function resetSigningForTests(overridePath?: string | null): void {
    cached = null;
    keyPathOverride = overridePath ?? null;
}
