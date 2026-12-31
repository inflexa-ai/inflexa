import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUIDv7 } from "bun";
import { type Result, ResultAsync, err, errAsync, ok, okAsync } from "neverthrow";
import { z } from "zod";
import {
    importPrivateKeyJwk,
    importPublicKeyJwk,
    publicKeySchema,
    signHexDigest,
    verifyHexDigest,
    type Ed25519PublicJwk,
    type ProvSigningError,
} from "@inflexa-ai/prov-kernel";
import { decodeStrictUtf8 } from "../../lib/bytes.ts";
import { env, visibleRow } from "../../lib/env.ts";
import { errnoCode, isLink, readRegularFileBounded, syncFolderResult, type BoundedReadError } from "../../lib/fs.ts";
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

/** The largest key file that {@link readKeypair} accepts. */
export const MAX_KEY_FILE_BYTES = 64 * 1024;

/**
 * The on-disk JWK keypair shape. The public key obeys the rules of the provenance log: WebCrypto also imports a second
 * text of one key, and such a key has an id that no verifier accepts. The kernel import checks the private JWK.
 */
const storedKeypairSchema = z.object({ publicKey: publicKeySchema, privateKey: unknownRecordSchema });

type StoredKeypair = z.infer<typeof storedKeypairSchema>;

/** A key file that exists, but that is damaged or does not read. {@link damagedKeyMessage} gives its text. */
export type DamagedKeyError = Extract<ProvSigningError, { type: "keypair_corrupt" }>;

/** In-memory imported keypair — cached for the process lifetime to avoid re-importing on every flush. */
export type ImportedKeypair = { publicKey: CryptoKey; privateKey: CryptoKey; publicJwk: Ed25519PublicJwk };

let cached: ImportedKeypair | null = null;

/** The folder of a key that was absent when this process looked, while a loss of power can still take the new key away. `null` after its sync. */
let unsyncedFolder: string | null = null;

function syncKeyFolder(): Result<void, ProvSigningError> {
    if (unsyncedFolder === null) return ok(undefined);
    return syncFolderResult(unsyncedFolder, "sync the folder of the signing key")
        .map(() => {
            unsyncedFolder = null;
        })
        .mapErr(({ cause }): ProvSigningError => ({ type: "keypair_generation_failed", cause }));
}

/** Resolve the keypair file path — tests override via `keyPathOverride`; production uses `env.provKeyPath`. */
let keyPathOverride: string | null = null;

/** Where the key file of this machine is, or will be. */
export function keyPath(): string {
    return keyPathOverride ?? env.provKeyPath;
}

// --- Keypair lifecycle ---

async function generateKeypair(): Promise<CryptoKeyPair> {
    return crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
}

async function exportKeypair(kp: CryptoKeyPair): Promise<StoredKeypair> {
    const [publicKey, privateKey] = await Promise.all([crypto.subtle.exportKey("jwk", kp.publicKey), crypto.subtle.exportKey("jwk", kp.privateKey)]);
    return storedKeypairSchema.parse({ publicKey, privateKey });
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
                    .map((matches): ImportedKeypair | null => (matches ? { publicKey, privateKey, publicJwk: stored.publicKey } : null)),
            )
            .mapErr((error): DamagedKeyError => ({
                type: "keypair_corrupt",
                cause: new Error("the key does not import", { cause: "cause" in error ? error.cause : error }),
            }))
            .andThen((keypair) => (keypair === null ? errAsync<ImportedKeypair, DamagedKeyError>({ type: "keypair_corrupt" }) : okAsync(keypair)))
    );
}

/** `null` when no file has the name of the key file. Each other failure of its read is a damaged key. */
function absentOrDamaged(error: BoundedReadError): ResultAsync<null, DamagedKeyError> {
    switch (error.kind) {
        case "not_file":
            return errAsync({ type: "keypair_corrupt", cause: "it is not a regular file" });
        case "too_large":
            return errAsync({ type: "keypair_corrupt", cause: `it is larger than ${String(MAX_KEY_FILE_BYTES)} bytes` });
        case "io":
            return errAsync({ type: "keypair_corrupt", cause: error.cause });
        case "absent": {
            const damaged: DamagedKeyError = { type: "keypair_corrupt", cause: error.cause };
            // ENOTDIR: a file has the name of the folder.
            if (errnoCode(error.cause) !== "ENOENT") return errAsync(damaged);
            // Before the wait: another process can write its key now, and another load of this process then finds that key.
            unsyncedFolder = dirname(keyPath());
            // A link that leads nowhere gives ENOENT too, and it is a key file that went away.
            return isLink(keyPath(), "examine the provenance signing key")
                .mapErr(({ cause }): DamagedKeyError => ({ type: "keypair_corrupt", cause }))
                .andThen((link) => (link ? err(damaged) : ok(null)));
        }
        default: {
            const exhaustive: never = error;
            throw new Error(`unhandled BoundedReadError: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The one read of the key file. `null` only when no file exists; a good pair is cached for the process lifetime. */
function readKeypair(): ResultAsync<ImportedKeypair | null, DamagedKeyError> {
    if (cached) return okAsync(cached);
    return new ResultAsync(readRegularFileBounded(keyPath(), MAX_KEY_FILE_BYTES)).orElse(absentOrDamaged).andThen((bytes) => {
        if (bytes === null) return okAsync(null);
        const text = decodeStrictUtf8(bytes);
        const stored = text === null ? null : JSON.parseWith(text, storedKeypairSchema);
        if (stored === null) return errAsync<ImportedKeypair, DamagedKeyError>({ type: "keypair_corrupt" });
        return importKeypair(stored).map((keypair) => (cached = keypair));
    });
}

/** What the person reads about a {@link DamagedKeyError}: the file, the effect, and the remedy. */
export function damagedKeyMessage(error: DamagedKeyError): string {
    const code = errnoCode(error.cause);
    const detail = typeof error.cause === "string" ? `: ${error.cause}` : "";
    return (
        `The provenance signing key ${visibleRow(keyPath())} ${code === undefined ? `is damaged${detail}` : `cannot be read (${code})`}. ` +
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
            // Before the link: a power loss must not leave the name of the key on an empty file, which nothing repairs. On macOS
            // the drive can still write the name first, until the sync of the folder below empties its cache.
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
 * Race-safe: if two calls, of one process or of two, both miss the read and generate concurrently, the exclusive
 * write ensures exactly one wins; each then reads the one key from disk.
 */
export async function loadOrGenerateKeypair(): Promise<Result<ImportedKeypair, ProvSigningError>> {
    let stored = await readKeypair();
    if (stored.isOk() && stored.value === null) {
        try {
            const outcome = writeKeypairFileExclusive(await exportKeypair(await generateKeypair()));
            log.info(outcome === "created" ? "made the provenance signing key" : "another load made the provenance signing key first");
        } catch (cause) {
            return err({ type: "keypair_generation_failed", cause });
        }
        stored = await readKeypair();
    }
    if (stored.isErr()) return err(stored.error);
    const keypair = stored.value;
    if (keypair === null) return err({ type: "keypair_race_lost" });
    // The one place that gives a key to sign with, thus no load of a process that found no key file signs before the sync. A
    // process that finds the file does not sync. An error leaves the file, because another process can have a signature of this key.
    return syncKeyFolder().map(() => keypair);
}

/** Load only the public key, for a verification. `null` when no key file exists; it never makes one. */
export function loadPublicKey(): ResultAsync<CryptoKey | null, DamagedKeyError> {
    return readKeypair().map((keypair) => keypair?.publicKey ?? null);
}

/** {@link loadPublicKey}, as the public JWK that names the key in the provenance log. */
export function loadPublicJwk(): ResultAsync<Ed25519PublicJwk | null, DamagedKeyError> {
    return readKeypair().map((keypair) => keypair?.publicJwk ?? null);
}

/** Reset the cached keypair and optionally override the key path — test-only. */
export function resetSigningForTests(overridePath?: string | null): void {
    cached = null;
    unsyncedFolder = null;
    keyPathOverride = overridePath ?? null;
}
