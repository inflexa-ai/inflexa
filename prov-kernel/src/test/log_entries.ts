import { z } from "zod";

import { keyIdOf, publicKeySchema, trustedKey, type TrustedKey } from "../public_key.js";
import type { ProvStatement } from "../predicates.js";
import { createKeypairSigner, type ProvSigner } from "../signing.js";

export const ORIGIN = "inflexa.ai/prov/org/5b0c1a52-6d0c-4a53-9d3e-0a4b7f6f2c11";
export const ANALYSIS_ID = "018f3a5e-7c1b-7d2a-9b1e-2f6c0d9a4e55";

export type Author = { signer: ProvSigner; key: TrustedKey; jwk: { kty: "OKP"; crv: "Ed25519"; x: string } };

export async function makeAuthor(): Promise<Author> {
    const signer = createKeypairSigner(await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]));
    const jwk = publicKeySchema.parse((await signer.exportPublicKeyJwk())._unsafeUnwrap());
    const key = (await trustedKey(jwk))._unsafeUnwrap();
    if (key.id !== keyIdOf(jwk)) throw new Error("the key id differs");
    return { signer, key, jwk };
}

/** A signer that fails the test: a refused predicate must not reach the key. */
export const noSigner: ProvSigner = {
    sign: () => {
        throw new Error("the signer ran");
    },
    exportPublicKeyJwk: () => {
        throw new Error("the signer ran");
    },
};

type Entry = Extract<ProvStatement, { kind: "entry" }>;
type Gap = Extract<ProvStatement, { kind: "gap" }>;

export const entry = (predicate: Partial<Entry["predicate"]> = {}): Entry => ({
    kind: "entry",
    predicate: {
        origin: ORIGIN,
        analysisId: ANALYSIS_ID,
        eventId: "run-1/started",
        scope: "run:run-1",
        order: 0,
        delta: { activity: { a: {} } },
        ...predicate,
    },
});

export const gap = (predicate: Partial<Gap["predicate"]> = {}): Gap => ({
    kind: "gap",
    predicate: { origin: ORIGIN, analysisId: ANALYSIS_ID, eventId: "run-1/started", reason: "replay-differs", eventIds: ["run-1/started"], ...predicate },
});

const envelopeSchema = z.object({
    payloadType: z.string(),
    payload: z.string(),
    signatures: z.array(z.object({ keyid: z.string(), sig: z.string() })),
});
export const readEnvelope = (envelope: string): z.infer<typeof envelopeSchema> => envelopeSchema.parse(JSON.parse(envelope));
export const payloadOf = (envelope: string): string => Buffer.from(readEnvelope(envelope).payload, "base64").toString();

export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
