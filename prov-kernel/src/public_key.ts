import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { errAsync, type ResultAsync } from "neverthrow";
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

/** A key that can open an envelope. Only {@link trustedKey} makes it, thus no key skips the check. */
export type TrustedKey = {
    id: string;
    key: CryptoKey;
    readonly [checked]: true;
};

export type PublicKeyError = { type: "public-key" };

export function trustedKey(jwk: ProvPublicKeyJwk): ResultAsync<TrustedKey, PublicKeyError | ProvSigningError> {
    const parsed = publicKeySchema.safeParse(jwk);
    if (!parsed.success) return errAsync({ type: "public-key" });
    // SAFETY: the schema accepted the key above, and `checked` has no value at runtime.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mark exists only in the type
    return importPublicKeyJwk(parsed.data).map((key) => ({ id: keyIdOf(parsed.data), key }) as TrustedKey);
}
