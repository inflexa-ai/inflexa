import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { err, errAsync, ok, type Result, ResultAsync } from "neverthrow";
import { z } from "zod";

import { decodeBase64, encodeBase64 } from "./base64.js";
import { canonicalText, isWhole, parseCanonical } from "./canonical.js";
import { keyIdOf, publicKeySchema, type TrustedKey } from "./public_key.js";
import type { ProvSigner, ProvSigningError } from "./signing.js";

/** The DSSE envelope of a log entry. The profile is in `vectors/README.md`, "The envelope". */

const PAYLOAD_TYPE = "application/vnd.in-toto+json";

/** The maximum size of the payload of one entry, before base64. */
export const MAX_ENTRY_PAYLOAD = 1024 * 1024;
export const MAX_ENVELOPE = 1.5 * 1024 * 1024;
const MAX_SIGNATURES = 8;

export type EnvelopeError =
    | { type: "envelope" | "base64" | "size" | "payload-type" }
    /** `keyNamed` is true when the envelope names a trusted key: only then the signature is certainly wrong. */
    | { type: "signature"; keyNamed: boolean }
    | ProvSigningError;

const envelopeSchema = z.object({
    payloadType: z.string(),
    payload: z.string(),
    // `z.array` makes an error for each wrong item before it examines the maximum. Thus the count comes first.
    signatures: z
        .custom<unknown[]>((value) => Array.isArray(value) && value.length <= MAX_SIGNATURES)
        .pipe(z.array(z.object({ keyid: z.string().min(1), sig: z.string() }))),
});

export type OpenedEnvelope = {
    /** The trusted keys with a valid signature, one or more. */
    signedBy: TrustedKey[];
    payload: Uint8Array;
};

/** The bytes that a DSSE v1.0.2 signature covers. */
export function pae(payloadType: string, payload: Uint8Array): Uint8Array<ArrayBuffer> {
    const utf8 = new TextEncoder();
    const head = utf8.encode(`DSSEv1 ${String(utf8.encode(payloadType).length)} ${payloadType} ${String(payload.length)} `);
    const message = new Uint8Array(head.length + payload.length);
    message.set(head);
    message.set(payload, head.length);
    return message;
}

export function decodeText(bytes: Uint8Array): string | null {
    try {
        // `ignoreBOM` keeps the byte order mark in the text, thus the JSON parser refuses it.
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        return null;
    }
}

type Signature = { keyid: string; sig: Uint8Array<ArrayBuffer> };
export type Envelope = { payloadType: string; payload: Uint8Array; signatures: Signature[] };

/** Reads the fields of an envelope, with no check of a signature. */
export function parseEnvelope(envelope: Uint8Array): Result<Envelope, EnvelopeError> {
    if (envelope.length > MAX_ENVELOPE) return err({ type: "size" });
    const value = parseCanonical(decodeText(envelope) ?? "");
    const fields = envelopeSchema.safeParse(value);
    if (!fields.success || !isWhole(fields.data, value)) return err({ type: "envelope" });
    const payload = decodeBase64(fields.data.payload);
    const signatures: Signature[] = [];
    for (const { keyid, sig } of fields.data.signatures) {
        const decoded = decodeBase64(sig);
        if (decoded === null) return err({ type: "base64" });
        signatures.push({ keyid, sig: decoded });
    }
    if (payload === null) return err({ type: "base64" });
    if (payload.length > MAX_ENTRY_PAYLOAD) return err({ type: "size" });
    return ok({ payloadType: fields.data.payloadType, payload, signatures });
}

/** One signature of an envelope. `key` is absent when the caller does not know the key that the signature names. */
export type CheckedSignature = { keyid: string; key?: TrustedKey; isValid: boolean };

/** Verifies each signature of an envelope, one after the other. A caller with more envelopes sets how many run at one time. */
export function checkSignatures(
    { payloadType, payload, signatures }: Envelope,
    keyOf: (keyid: string) => TrustedKey | undefined,
): ResultAsync<CheckedSignature[], ProvSigningError> {
    const message = pae(payloadType, payload);
    const check = async (): Promise<CheckedSignature[]> => {
        const checked: CheckedSignature[] = [];
        for (const { keyid, sig } of signatures) {
            const key = keyOf(keyid);
            checked.push(key === undefined ? { keyid, isValid: false } : { keyid, key, isValid: await key.verify(message, sig) });
        }
        return checked;
    };
    return ResultAsync.fromPromise(check(), (cause): ProvSigningError => ({ type: "crypto_failed", op: "checkSignatures", cause }));
}

/** Whether the payload of an envelope is a Statement by its type. */
export const holdsStatement = ({ payloadType }: Envelope): boolean => payloadType === PAYLOAD_TYPE;

/** Opens an envelope that one or more of the trusted keys signed. It does not read the payload. */
export function openEnvelope(envelope: Uint8Array, trusted: TrustedKey[]): ResultAsync<OpenedEnvelope, EnvelopeError> {
    const keys = new Map(trusted.map((key) => [key.id, key]));
    return parseEnvelope(envelope).asyncAndThen((parsed) =>
        checkSignatures(parsed, (keyid) => keys.get(keyid)).andThen((checked): Result<OpenedEnvelope, EnvelopeError> => {
            const signers = new Set(checked.flatMap(({ key, isValid }) => (isValid && key !== undefined ? [key] : [])));
            if (signers.size === 0) return err({ type: "signature", keyNamed: checked.some(({ key }) => key !== undefined) });
            return holdsStatement(parsed) ? ok({ signedBy: [...signers], payload: parsed.payload }) : err({ type: "payload-type" });
        }),
    );
}

export type SignEnvelopeError = { type: "size" | "public-key" } | ProvSigningError;

/** Signs a payload. The caller must make sure that a reader accepts it. */
export function signEnvelope(signer: ProvSigner, payload: Uint8Array): ResultAsync<string, SignEnvelopeError> {
    if (payload.length > MAX_ENTRY_PAYLOAD) return errAsync({ type: "size" });
    return signer.exportPublicKeyJwk().andThen((jwk): ResultAsync<string, SignEnvelopeError> => {
        const publicKey = publicKeySchema.safeParse(jwk);
        if (!publicKey.success) return errAsync({ type: "public-key" });
        return signer.sign(bytesToHex(pae(PAYLOAD_TYPE, payload))).andThen((signature): Result<string, SignEnvelopeError> => {
            if (!/^[0-9a-f]{128}$/i.test(signature)) return err({ type: "crypto_failed", op: "signEnvelope", cause: "the signer gave no Ed25519 signature" });
            const signatures = [{ keyid: keyIdOf(publicKey.data), sig: encodeBase64(hexToBytes(signature)) }];
            const envelope = canonicalText({ payloadType: PAYLOAD_TYPE, payload: encodeBase64(payload), signatures });
            return envelope === null ? err({ type: "crypto_failed", op: "signEnvelope", cause: "the envelope has no canonical text" }) : ok(envelope);
        });
    });
}
