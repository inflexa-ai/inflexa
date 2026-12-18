import { z } from "zod";
import { err, type Result } from "neverthrow";
import type { ProvChainHeadAnchor, ProvChainLink, VerifyResult } from "./types.js";
import {
    computeChainHash,
    computePayloadDigest,
    importPublicKeyJwk,
    publicKeyFingerprint,
    verifyHexDigest,
    type ProvPublicKeyJwk,
    type ProvSigner,
    type ProvSigningError,
} from "./signing.js";

/**
 * Provenance verification, parameterized on stored values — no database, no filesystem. Hosts wrap
 * these with their own storage reads (a CLI host's integrity columns and `.sig.json` files, a
 * managed host's document rows).
 */

/**
 * Chained verification: recompute the rolling chain hash from `prevChainHash` and the stored
 * PROV-JSON, then check the Ed25519 signature over it.
 *
 * `prevChainHash` is the chain hash from the PREVIOUS flush — needed to recompute the current one
 * (`H_n = SHA-256(H_{n-1} || json_n)`). `null` on the first flush, where the seed is SHA-256("").
 */
/**
 * A signing failure's human-readable cause for a detail line: the error's message when the cause
 * carries one, its own text when it is a primitive, and the variant's name otherwise — an object
 * cause would stringify as `[object Object]` and say nothing.
 */
function causeDetail(error: ProvSigningError): string {
    if (!("cause" in error)) return error.type;
    const { cause } = error;
    if (cause instanceof Error) return cause.message;
    if (typeof cause === "string" || typeof cause === "number" || typeof cause === "boolean") return String(cause);
    return error.type;
}

const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const HEX_ED25519_SIG_RE = /^[0-9a-f]{128}$/;

export async function verifyProvenance(
    provJson: string | null,
    prevChainHash: string | null,
    storedChainHash: string | null,
    storedSignature: string | null,
    publicKey: CryptoKey | null,
): Promise<VerifyResult> {
    if (provJson === null) return { status: "empty" };
    if (storedChainHash === null || storedSignature === null) return { status: "unsigned" };
    if (prevChainHash !== null && !HEX_SHA256_RE.test(prevChainHash)) {
        return { status: "tampered", detail: "malformed prevChainHash: expected 64 lowercase hex characters" };
    }
    if (!HEX_SHA256_RE.test(storedChainHash)) {
        return { status: "tampered", detail: "malformed chainHash: expected 64 lowercase hex characters" };
    }
    if (!HEX_ED25519_SIG_RE.test(storedSignature)) {
        return { status: "tampered", detail: "malformed signature: expected 128 lowercase hex characters" };
    }
    if (publicKey === null) return { status: "no-key" };

    const hashResult = await computeChainHash(prevChainHash, provJson);
    if (hashResult.isErr())
        return {
            status: "verify-error",
            detail: `chain hash computation failed: ${causeDetail(hashResult.error)}`,
        };
    if (hashResult.value !== storedChainHash) {
        return { status: "tampered", detail: "chain hash mismatch: the PROV-JSON has been modified since it was signed" };
    }

    const sigResult = await verifyHexDigest(publicKey, storedSignature, storedChainHash);
    if (sigResult.isErr())
        return {
            status: "verify-error",
            detail: `signature verification failed: ${causeDetail(sigResult.error)}`,
        };
    if (!sigResult.value) {
        return { status: "tampered", detail: "signature verification failed: the chain hash or signature has been modified" };
    }

    return { status: "valid" };
}

/**
 * Self-contained verification: check a simple `SHA-256(provJson)` content digest and its Ed25519
 * signature — the attestation path, no chain mechanics needed.
 */
export async function verifyPayload(provJson: string, storedDigest: string, storedSignature: string, publicKey: CryptoKey): Promise<VerifyResult> {
    if (!HEX_SHA256_RE.test(storedDigest)) {
        return { status: "tampered", detail: "malformed payload digest: expected 64 lowercase hex characters" };
    }
    if (!HEX_ED25519_SIG_RE.test(storedSignature)) {
        return { status: "tampered", detail: "malformed signature: expected 128 lowercase hex characters" };
    }
    const digestResult = await computePayloadDigest(provJson);
    if (digestResult.isErr())
        return {
            status: "verify-error",
            detail: `payload digest computation failed: ${causeDetail(digestResult.error)}`,
        };
    if (digestResult.value !== storedDigest) {
        return { status: "tampered", detail: "payload digest mismatch: the provenance file has been modified since it was signed" };
    }

    const sigResult = await verifyHexDigest(publicKey, storedSignature, storedDigest);
    if (sigResult.isErr())
        return {
            status: "verify-error",
            detail: `signature verification failed: ${causeDetail(sigResult.error)}`,
        };
    if (!sigResult.value) {
        return { status: "tampered", detail: "signature verification failed: the digest or signature has been modified" };
    }

    return { status: "valid" };
}

/**
 * Full genesis-to-tip chain verification over an ordered list of signed chain links, with optional
 * external monotonic head-anchor verification to detect whole-database rollback or chain forks.
 */
export async function verifyProvenanceChain(
    links: readonly ProvChainLink[],
    publicKey: CryptoKey | null,
    opts?: { anchor?: ProvChainHeadAnchor },
): Promise<VerifyResult> {
    const anchor = opts?.anchor;
    if (anchor !== undefined && (!Number.isInteger(anchor.seq) || anchor.seq < 1)) {
        return { status: "verify-error", detail: `invalid external anchor seq: ${String(anchor.seq)}` };
    }
    if (anchor !== undefined && !HEX_SHA256_RE.test(anchor.chainHash)) {
        return { status: "verify-error", detail: "invalid external anchor chainHash: expected 64 lowercase hex characters" };
    }
    if (links.length === 0) {
        if (anchor !== undefined) {
            return {
                status: "tampered",
                detail: `chain rollback detected: external anchor expects seq >= ${anchor.seq}, but no chain links are stored`,
            };
        }
        return { status: "empty" };
    }

    // Validate structural contiguity, hash linkage, payload hashes, and external anchor rollback/fork
    // invariants BEFORE returning `no-key` when `publicKey === null`, so deleting the local key file
    // can never mask a partial rollback, chain fork, or modified payload as `no-key` (exit 0).
    for (let i = 0; i < links.length; i++) {
        const link = links[i];
        const expectedSeq = i + 1;
        if (link.seq !== expectedSeq) {
            return {
                status: "tampered",
                detail: `chain sequence gap or mismatch at seq ${link.seq} (expected ${expectedSeq})`,
            };
        }
        if (expectedSeq === 1) {
            if (link.payloadKind === "delta" && link.prevChainHash !== null) {
                return {
                    status: "tampered",
                    detail: "genesis delta link at seq 1 has a non-null prevChainHash",
                };
            }
        } else {
            if (link.payloadKind !== "delta") {
                return {
                    status: "tampered",
                    detail: `unexpected payloadKind "${link.payloadKind}" at seq ${expectedSeq}`,
                };
            }
            const prevLink = links[i - 1];
            if (link.prevChainHash !== prevLink.chainHash) {
                return {
                    status: "tampered",
                    detail: `chain hash discontinuity at seq ${expectedSeq}: prevChainHash does not match seq ${expectedSeq - 1}`,
                };
            }
        }

        if (link.prevChainHash !== null && !HEX_SHA256_RE.test(link.prevChainHash)) {
            return { status: "tampered", detail: `malformed prevChainHash at seq ${expectedSeq}` };
        }
        if (!HEX_SHA256_RE.test(link.chainHash)) {
            return { status: "tampered", detail: `malformed chainHash at seq ${expectedSeq}` };
        }
        if (!HEX_ED25519_SIG_RE.test(link.signature)) {
            return { status: "tampered", detail: `malformed signature at seq ${expectedSeq}` };
        }

        const hashResult = await computeChainHash(link.prevChainHash, link.payloadJson);
        if (hashResult.isErr()) {
            return {
                status: "verify-error",
                detail: `chain hash computation failed at seq ${expectedSeq}: ${causeDetail(hashResult.error)}`,
            };
        }
        if (hashResult.value !== link.chainHash) {
            return {
                status: "tampered",
                detail: `chain hash mismatch at seq ${expectedSeq}: payload has been modified since signing`,
            };
        }
    }

    if (anchor !== undefined) {
        if (links.length < anchor.seq) {
            return {
                status: "tampered",
                detail: `chain rollback detected: stored head seq ${links.length} is behind external anchor seq ${anchor.seq}`,
            };
        }
        const anchoredLink = links[anchor.seq - 1];
        if (anchoredLink.chainHash !== anchor.chainHash) {
            return {
                status: "tampered",
                detail: `chain fork detected at seq ${anchor.seq}: stored chain hash does not match external anchor`,
            };
        }
    }

    if (publicKey === null) return { status: "no-key" };

    for (let i = 0; i < links.length; i++) {
        const link = links[i];
        const expectedSeq = i + 1;
        const sigResult = await verifyHexDigest(publicKey, link.signature, link.chainHash);
        if (sigResult.isErr()) {
            return {
                status: "verify-error",
                detail: `signature verification failed at seq ${expectedSeq}: ${causeDetail(sigResult.error)}`,
            };
        }
        if (!sigResult.value) {
            return {
                status: "tampered",
                detail: `signature verification failed at seq ${expectedSeq}: chain hash or signature has been modified`,
            };
        }
    }

    return { status: "valid" };
}

/** Format a {@link VerifyResult} as a human-readable line. */
export function formatVerifyResult(result: VerifyResult): string {
    switch (result.status) {
        case "valid":
            return "Provenance integrity verified: chain hash and signature are valid.";
        case "unsigned":
            return "Provenance is unsigned (recorded before integrity was enabled, or without a signing key).";
        case "tampered":
            return `Provenance integrity FAILED: ${result.detail}`;
        case "untrusted-key":
            return `Provenance signer key is not trusted (${result.actualFingerprint}): ${result.detail}`;
        case "incomplete":
            return `Provenance is incomplete (${result.droppedCount} dropped ${result.droppedCount === 1 ? "event" : "events"}): ${result.detail}`;
        case "no-key":
            return "Cannot verify: a signature exists but the signing key is missing.";
        case "empty":
            return "No provenance has been recorded for this analysis.";
        case "invalid-attestation":
            return `Invalid attestation: ${result.detail}`;
        case "invalid-key":
            return "The public key in the attestation is invalid or unsupported.";
        case "verify-error":
            return `Verification could not complete (internal error): ${result.detail}`;
        default: {
            const _exhaustive: never = result;
            throw new Error(`unhandled verify status: ${String(_exhaustive)}`);
        }
    }
}

/**
 * The self-describing export attestation. A recipient verifies integrity with just the provenance
 * payload and this attestation — no database, no chain history, no internal state needed.
 *
 * Zod-validated on read so a corrupt or hand-edited attestation surfaces a clear "invalid
 * attestation" error instead of a downstream type confusion.
 */
/**
 * The Ed25519 OKP JWK an attestation's `publicKey` carries. JWK defines further optional members,
 * thus the shape stays loose beyond the three that identify the key.
 */
const publicKeyJwkSchema = z
    .looseObject({
        kty: z.literal("OKP"),
        crv: z.literal("Ed25519"),
        x: z.base64url(),
    })
    .refine((jwk) => !Object.hasOwn(jwk, "d"), {
        message: "Public JWK must not contain private key parameter d",
    });

export const attestationSchema = z.object({
    /** MIME type of the payload. */
    payloadType: z.literal("application/json; profile=prov-json"),
    /** Hash algorithm used to compute {@link payloadDigest}. */
    payloadDigestAlgorithm: z.literal("SHA-256"),
    /** `SHA-256(payload bytes)` — the recipient recomputes this and compares. */
    payloadDigest: z.string().regex(HEX_SHA256_RE, "payloadDigest must be 64 lowercase hex characters"),
    /** How the digest input was derived — "verbatim" means exact payload bytes, no canonicalization. */
    payloadDigestMethod: z.literal("verbatim"),
    /** Signature algorithm. */
    signatureAlgorithm: z.literal("Ed25519"),
    /** Ed25519 signature over the {@link payloadDigest} — proves it was produced by the key holder. */
    signature: z.string().regex(HEX_ED25519_SIG_RE, "signature must be 128 lowercase hex characters"),
    /** The signer's public key as JWK — lets the recipient verify without any key file. */
    publicKey: publicKeyJwkSchema,
    /** Optional signer id — when several writers sign one document's exports, `kid` says which key signed this one. */
    kid: z.string().optional(),
});

/** The validated attestation shape — inferred from the schema so the type never drifts. */
export type ProvAttestation = z.infer<typeof attestationSchema>;

/**
 * Build an attestation for an exported provenance payload. Computes `SHA-256(provJson)` as the
 * content digest and signs it through the injected {@link ProvSigner}. Returns
 * `err(ProvSigningError)` when signing is unavailable — provenance is never exported unsigned. The
 * attestation is self-contained: a recipient verifies with just the payload and the attestation.
 */
export async function buildAttestation(signer: ProvSigner, provJson: string, opts?: { kid?: string }): Promise<Result<ProvAttestation, ProvSigningError>> {
    const pubKeyResult = await signer.exportPublicKeyJwk();
    if (pubKeyResult.isErr()) return err(pubKeyResult.error);
    const publicKeyJwk: ProvPublicKeyJwk | null = pubKeyResult.value;
    if (!publicKeyJwk) return err({ type: "public_key_export_failed" });
    const jwk = publicKeyJwkSchema.safeParse(publicKeyJwk);
    // A signer whose exported key is not a canonical Ed25519 OKP public JWK cannot produce the
    // attestation's signature form — the keypair is corrupt for this purpose, before any signing runs.
    if (!jwk.success) return err({ type: "keypair_corrupt", cause: jwk.error });
    const fpCheck = publicKeyFingerprint(jwk.data);
    if (fpCheck.isErr()) return err(fpCheck.error);

    return computePayloadDigest(provJson).andThen((digest) =>
        signer.sign(digest).map((signature): ProvAttestation => {
            const attestation: ProvAttestation = {
                payloadType: "application/json; profile=prov-json" as const,
                payloadDigestAlgorithm: "SHA-256" as const,
                payloadDigest: digest,
                payloadDigestMethod: "verbatim" as const,
                signatureAlgorithm: "Ed25519" as const,
                signature,
                publicKey: jwk.data,
            };
            if (opts?.kid !== undefined) attestation.kid = opts.kid;
            return attestation;
        }),
    );
}

/**
 * Verify a provenance payload against its parsed attestation: import the attestation's public key,
 * run {@link verifyPayload}, and when `opts.trustedFingerprints` is supplied, enforce that the
 * signer's RFC 7638 key fingerprint is pinned. Cryptographic integrity always runs before origin
 * trust so a tampered payload or signature reports `tampered`, never `untrusted-key`.
 */
export async function verifyAttestation(
    provJson: string,
    attestation: ProvAttestation,
    opts?: { trustedFingerprints?: readonly string[] },
): Promise<VerifyResult> {
    // Always enforce canonical RFC 7638 Ed25519 public-key form (exact 32-byte canonical x, no private `d`)
    // even when origin pinning (`trustedFingerprints`) is omitted.
    const fpResult = publicKeyFingerprint(attestation.publicKey);
    if (fpResult.isErr()) return { status: "invalid-key" };

    const keyResult = await importPublicKeyJwk(attestation.publicKey);
    if (keyResult.isErr()) return { status: "invalid-key" };
    const integrity = await verifyPayload(provJson, attestation.payloadDigest, attestation.signature, keyResult.value);
    if (integrity.status !== "valid") return integrity;

    if (opts?.trustedFingerprints !== undefined) {
        if (!opts.trustedFingerprints.includes(fpResult.value)) {
            return {
                status: "untrusted-key",
                actualFingerprint: fpResult.value,
                detail: `signer fingerprint ${fpResult.value} is not in the trusted keyring`,
            };
        }
    }
    return { status: "valid" };
}
