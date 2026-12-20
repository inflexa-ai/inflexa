import { err, errAsync, ok, ResultAsync, type Result } from "neverthrow";
import { sha256 } from "@noble/hashes/sha2.js";

/**
 * Provenance signing primitives: the chain-hash and Ed25519 sign/verify operations a recorder,
 * the attestation builder, and the verifier share — plus the {@link ProvSigner} seam through which a
 * host supplies key custody. Confined to this file so a WebCrypto fault is contained to provenance
 * integrity, not recording.
 *
 * Key LIFECYCLE (where a keypair lives, generate-on-first-use, rotation) is deliberately absent:
 * that is host policy behind {@link ProvSigner} — a CLI host keeps a config-dir JWK file, a
 * managed host mounts a secret. Provenance is never written unsigned — every failure surfaces as
 * a {@link ProvSigningError} on the err channel.
 */

/** WebCrypto's JsonWebKey is a loose object; it is carried as-is without inspecting fields. */
export type ProvPublicKeyJwk = Record<string, unknown>;

/** Why a signing/crypto operation failed. Every variant is a hard failure — provenance is never written unsigned. */
export type ProvSigningError =
    | { type: "keypair_corrupt"; cause?: unknown }
    | { type: "keypair_generation_failed"; cause: unknown }
    | { type: "keypair_race_lost" }
    | { type: "public_key_export_failed" }
    | { type: "crypto_failed"; op: string; cause: unknown };

/**
 * The signing seam a host fills at its composition root. `sign` receives a hex-encoded digest
 * (the chain hash at flush time, the payload digest at export time) and returns the hex-encoded
 * Ed25519 signature; `exportPublicKeyJwk` supplies the public half for attestations and verification,
 * or `null` when no key exists yet.
 *
 * `exportPublicKeyJwk` may be called before any `sign` — the attestation builder exports the public
 * key first. An implementation backed by a lazily-created keypair must generate the pair on
 * demand at export time, not fail because no `sign` has run yet.
 */
export type ProvSigner = {
    sign(digestHex: string): ResultAsync<string, ProvSigningError>;
    exportPublicKeyJwk(): ResultAsync<ProvPublicKeyJwk | null, ProvSigningError>;
};

const EVEN_HEX_RE = /^(?:[0-9a-f]{2})+$/i;

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
    if (!EVEN_HEX_RE.test(hex)) return null;
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
        bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
    }
    return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
    let hex = "";
    for (const b of bytes) {
        hex += b.toString(16).padStart(2, "0");
    }
    return hex;
}

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * Validate and decode an unpadded canonical base64url string representing exactly 32 raw bytes
 * (an Ed25519 public key `x` coordinate). Rejects non-canonical trailing bits so two distinct `x`
 * strings can never decode to the same key material while hashing to different RFC 7638 thumbprints.
 */
function decodeCanonicalEd25519X(x: string): Uint8Array | null {
    // 32 raw bytes = 256 bits; unpadded base64url encodes 6 bits per character -> 43 characters,
    // with the final character carrying 4 data bits and 2 mandatory zero padding bits.
    if (x.length !== 43) return null;
    const out = new Uint8Array(32);
    let bitBuf = 0;
    let bitCount = 0;
    let outIdx = 0;
    for (let i = 0; i < x.length; i++) {
        const val = BASE64URL_ALPHABET.indexOf(x[i]);
        if (val === -1) return null;
        if (i === 42 && (val & 0x03) !== 0) return null;
        bitBuf = (bitBuf << 6) | val;
        bitCount += 6;
        if (bitCount >= 8) {
            bitCount -= 8;
            if (outIdx < 32) {
                out[outIdx++] = (bitBuf >>> bitCount) & 0xff;
            }
        }
    }
    return outIdx === 32 ? out : null;
}

/**
 * Compute the canonical RFC 7638 JWK Thumbprint of an Ed25519 public key as `sha256:<64 hex>`.
 * Validates `{ kty: "OKP", crv: "Ed25519", x: <canonical 32-byte base64url> }` and ignores any
 * extra optional JWK members (`kid`, `use`, `key_ops`, etc.). Pure JS (zero `node:` imports).
 */
export function publicKeyFingerprint(jwk: ProvPublicKeyJwk): Result<string, ProvSigningError> {
    if (Object.hasOwn(jwk, "d")) {
        return err({ type: "keypair_corrupt", cause: new Error("Public JWK must not contain private key parameter d") });
    }
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
        return err({ type: "keypair_corrupt", cause: new Error("Expected Ed25519 OKP public JWK with kty, crv, and x") });
    }
    if (decodeCanonicalEd25519X(jwk.x) === null) {
        return err({ type: "keypair_corrupt", cause: new Error("Ed25519 JWK x coordinate must be canonical base64url encoding of 32 bytes") });
    }
    // RFC 7638 / RFC 8037: required OKP members in lexicographical order with zero whitespace.
    const canonical = `{"crv":"Ed25519","kty":"OKP","x":"${jwk.x}"}`;
    const digest = sha256(new TextEncoder().encode(canonical));
    return ok(`sha256:${bytesToHex(digest)}`);
}

/** The seed for the initial flush's chain hash: `SHA-256("")`, matching the RFC 6962 empty-tree convention. */
async function emptySeed(): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(0)));
}

/**
 * Compute the chain hash: `SHA-256(prevBytes || provJsonBytes)`. When `prevChainHashHex` is null
 * (first flush), the seed is `SHA-256("")`.
 */
export function computeChainHash(prevChainHashHex: string | null, provJson: string): ResultAsync<string, ProvSigningError> {
    let prevBytes: Uint8Array | null = null;
    if (prevChainHashHex !== null) {
        prevBytes = hexToBytes(prevChainHashHex);
        if (prevBytes === null) {
            return errAsync({ type: "crypto_failed", op: "computeChainHash", cause: new Error("prevChainHashHex must be non-empty even-length hex") });
        }
    }
    return ResultAsync.fromPromise(
        (async () => {
            const prev = prevBytes ?? (await emptySeed());
            const jsonBytes = new TextEncoder().encode(provJson);
            const combined = new Uint8Array(prev.length + jsonBytes.length);
            combined.set(prev, 0);
            combined.set(jsonBytes, prev.length);
            const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", combined));
            return bytesToHex(hash);
        })(),
        (cause): ProvSigningError => ({ type: "crypto_failed", op: "computeChainHash", cause }),
    );
}

/** Simple `SHA-256(provJson)` — the self-contained content digest used in the export attestation. */
export function computePayloadDigest(provJson: string): ResultAsync<string, ProvSigningError> {
    return ResultAsync.fromPromise(
        crypto.subtle.digest("SHA-256", new TextEncoder().encode(provJson)).then((buf) => bytesToHex(new Uint8Array(buf))),
        (cause): ProvSigningError => ({ type: "crypto_failed", op: "computePayloadDigest", cause }),
    );
}

/** Import an Ed25519 private key from its JWK form (a JWK with `d`), ready for {@link signHexDigest}. */
export function importPrivateKeyJwk(jwk: Record<string, unknown>): ResultAsync<CryptoKey, ProvSigningError> {
    // SAFETY: the record is the wire form of a JWK that a host read from its own key store; the
    // members WebCrypto reads (kty, crv, d) are exactly the members a stored JWK carries, and an
    // import that mismatches fails below as `crypto_failed`, not as an unchecked value flowing on.
    return ResultAsync.fromPromise(crypto.subtle.importKey("jwk", jwk as JsonWebKey, "Ed25519", false, ["sign"]), (cause): ProvSigningError => ({
        type: "crypto_failed",
        op: "importPrivateKeyJwk",
        cause,
    }));
}

/** Import an Ed25519 public key from its JWK form, ready for {@link verifyHexDigest}. */
export function importPublicKeyJwk(jwk: ProvPublicKeyJwk): ResultAsync<CryptoKey, ProvSigningError> {
    if (Object.hasOwn(jwk, "d")) {
        return errAsync({
            type: "crypto_failed",
            op: "importPublicKeyJwk",
            cause: new Error("Public JWK must not contain private key parameter d"),
        });
    }
    // SAFETY: the record is the wire form of a JWK that arrived inside a signed attestation; the
    // attestation schema has already pinned kty/crv/x, and an import that mismatches fails below
    // as `crypto_failed`, not as an unchecked value flowing on.
    return ResultAsync.fromPromise(crypto.subtle.importKey("jwk", jwk as JsonWebKey, "Ed25519", true, ["verify"]), (cause): ProvSigningError => ({
        type: "crypto_failed",
        op: "importPublicKeyJwk",
        cause,
    }));
}

/** Sign a hex-encoded digest with an Ed25519 private key, returning a hex-encoded 64-byte signature. */
export function signHexDigest(privateKey: CryptoKey, digestHex: string): ResultAsync<string, ProvSigningError> {
    const data = hexToBytes(digestHex);
    if (data === null) {
        return errAsync({ type: "crypto_failed", op: "signHexDigest", cause: new Error("digestHex must be non-empty even-length hex") });
    }
    return ResultAsync.fromPromise(
        crypto.subtle.sign("Ed25519", privateKey, data).then((sig) => bytesToHex(new Uint8Array(sig))),
        (cause): ProvSigningError => ({ type: "crypto_failed", op: "signHexDigest", cause }),
    );
}

/** Verify a hex-encoded Ed25519 signature against a hex-encoded digest and a public key. */
export function verifyHexDigest(publicKey: CryptoKey, signatureHex: string, digestHex: string): ResultAsync<boolean, ProvSigningError> {
    const sig = hexToBytes(signatureHex);
    if (sig === null) {
        return errAsync({ type: "crypto_failed", op: "verifyHexDigest", cause: new Error("signatureHex must be non-empty even-length hex") });
    }
    const data = hexToBytes(digestHex);
    if (data === null) {
        return errAsync({ type: "crypto_failed", op: "verifyHexDigest", cause: new Error("digestHex must be non-empty even-length hex") });
    }
    return ResultAsync.fromPromise(crypto.subtle.verify("Ed25519", publicKey, sig, data), (cause): ProvSigningError => ({
        type: "crypto_failed",
        op: "verifyHexDigest",
        cause,
    }));
}

/**
 * A {@link ProvSigner} over an in-memory Ed25519 keypair — for hosts that already hold imported
 * `CryptoKey`s (a managed host importing a mounted-secret JWK, tests generating a throwaway pair).
 * Key custody stays with the caller; this only binds the sign/export operations to the pair.
 */
export function createKeypairSigner(keypair: { privateKey: CryptoKey; publicKey: CryptoKey }): ProvSigner {
    return {
        sign: (digestHex) => signHexDigest(keypair.privateKey, digestHex),
        exportPublicKeyJwk: () =>
            ResultAsync.fromPromise(
                crypto.subtle.exportKey("jwk", keypair.publicKey).then((jwk: JsonWebKey): ProvPublicKeyJwk => ({ ...jwk })),
                (cause): ProvSigningError => ({
                    type: "crypto_failed",
                    op: "exportPublicKeyJwk",
                    cause,
                }),
            ),
    };
}
