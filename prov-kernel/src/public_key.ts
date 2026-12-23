import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { err, errAsync, ok, okAsync, type Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { decodeBase64, encodeBase64Url } from "./base64.js";
import { importPublicKeyJwk, type ProvPublicKeyJwk, type ProvSigningError } from "./signing.js";

/**
 * The public keys of the provenance log. Each key that verifies an entry or a checkpoint goes through
 * {@link publicKeySchema}. The rules are in `vectors/README.md`, "The keys".
 */

// WebCrypto accepts padding and pad bits that are not zero. Two texts of one key then give two key ids.
const decodeX = (x: string): Uint8Array<ArrayBuffer> | null => (/^[\w-]{43}$/.test(x) ? decodeBase64(`${x.replaceAll("-", "+").replaceAll("_", "/")}=`) : null);

function isUsableX(x: string): boolean {
    const bytes = decodeX(x);
    if (bytes === null) return false;
    try {
        // Bun and Go accept a signature under a key of small order that needs no private key.
        return !ed25519.Point.fromBytes(bytes).isSmallOrder();
    } catch {
        return false;
    }
}

/** The public half of an Ed25519 key. The result has only the members that identify the key. */
export const publicKeySchema = z.object({
    kty: z.literal("OKP"),
    crv: z.literal("Ed25519"),
    x: z.string().refine(isUsableX, "not the canonical text of an Ed25519 public key, or a key of small order"),
});
export type Ed25519PublicJwk = z.infer<typeof publicKeySchema>;

export function publicKeyBytes(publicKey: Ed25519PublicJwk): Uint8Array {
    const bytes = decodeX(publicKey.x);
    if (bytes === null) throw new TypeError("the public key did not go through publicKeySchema");
    return bytes;
}

/** The JWK thumbprint URI of the key (RFC 9278). RFC 7638 fixes the order of the members. */
export function keyIdOf({ crv, kty, x }: Ed25519PublicJwk): string {
    const thumbprint = sha256(new TextEncoder().encode(JSON.stringify({ crv, kty, x })));
    return `urn:ietf:params:oauth:jwk-thumbprint:sha-256:${encodeBase64Url(thumbprint)}`;
}

declare const checked: unique symbol;

type Verify = (message: Uint8Array<ArrayBuffer>, signature: Uint8Array<ArrayBuffer>) => boolean | Promise<boolean>;

/** A key that can open an envelope. Only {@link trustedKey} makes it, thus no key skips the check. */
export type TrustedKey = {
    id: string;
    verify: Verify;
    readonly [checked]: true;
};

export type PublicKeyError = { type: "public-key" };

const SIGNATURE_SIZE = 64;

function verifierOf(publicKey: Ed25519PublicJwk): ResultAsync<Verify, ProvSigningError> {
    const bytes = publicKeyBytes(publicKey);
    // RFC 8032, and not the ZIP 215 rules that the library has by default: they accept an encoding that WebCrypto refuses.
    const fallback: Verify = (message, signature) => ed25519.verify(signature, message, bytes, { zip215: false });
    // A page that is not a secure context has no `subtle`.
    if (!("subtle" in crypto)) return okAsync(fallback);
    return importPublicKeyJwk(publicKey)
        .map(
            (key): Verify =>
                async (message, signature) =>
                    crypto.subtle.verify("Ed25519", key, signature, message),
        )
        .orElse((error): Result<Verify, ProvSigningError> =>
            "cause" in error && error.cause instanceof DOMException && error.cause.name === "NotSupportedError" ? ok(fallback) : err(error),
        );
}

export function trustedKey(jwk: ProvPublicKeyJwk): ResultAsync<TrustedKey, PublicKeyError | ProvSigningError> {
    const parsed = publicKeySchema.safeParse(jwk);
    if (!parsed.success) return errAsync({ type: "public-key" });
    return verifierOf(parsed.data).map((run) => {
        const verify: Verify = (message, signature) => signature.length === SIGNATURE_SIZE && run(message, signature);
        // SAFETY: the schema accepted the key above, and `checked` has no value at runtime.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mark exists only in the type
        return { id: keyIdOf(parsed.data), verify } as TrustedKey;
    });
}
