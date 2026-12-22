import { describe, expect, test } from "bun:test";
import { createHash, createPrivateKey, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

import { z } from "zod";

// This file reads the shared vectors with no kernel code: the vectors come before the codec.
// The rules are in vectors/README.md.

const PAYLOAD_TYPE = "application/vnd.in-toto+json";
const KNOWN_KINDS = new Set(["entry", "snapshot", "gap", "key", "install-head", "legacy", "redact", "operator"]);
const ZEROS = "0".repeat(64);

const vector = { name: z.string().min(1), rule: z.string().min(1) };
const refusal = { ...vector, reason: z.string().min(1) };
const leafFields = {
    kind: z.string(),
    subjectKey: z.string(),
    subjectSeq: z.number(),
    prevLeafIndex: z.number(),
    prevLeafHash: z.string(),
    commitment: z.string(),
};

const dsseFile = z.strictObject({
    keys: z.array(z.strictObject({ ...vector, seedHex: z.string(), publicKeyHex: z.string() })).min(1),
    pae: z.array(z.strictObject({ ...vector, payloadType: z.string(), payloadHex: z.string(), paeHex: z.string() })).min(1),
    accept: z
        .array(
            z.strictObject({
                ...vector,
                envelope: z.string(),
                trustedKeys: z.array(z.string()),
                payloadHex: z.string(),
                paeHex: z.string(),
                signedBy: z.array(z.string()),
                predicateType: z.string(),
            }),
        )
        .min(1),
    refuse: z
        .array(
            z.union([
                z.strictObject({ ...refusal, envelope: z.string(), trustedKeys: z.array(z.string()) }),
                z.strictObject({ ...refusal, envelopeHex: z.string(), trustedKeys: z.array(z.string()) }),
            ]),
        )
        .min(1),
});

const leafFile = z.strictObject({
    subjectKeys: z.strictObject({
        accept: z.array(z.strictObject({ ...vector, saltHex: z.string(), subjectId: z.string(), subjectKey: z.string() })).min(1),
        refuse: z.array(z.strictObject({ ...refusal, saltHex: z.string(), subjectId: z.string() })).min(1),
    }),
    commitments: z.strictObject({
        accept: z.array(z.strictObject({ ...vector, nonceHex: z.string(), envelope: z.string(), commitment: z.string() })).min(1),
        refuse: z.array(z.strictObject({ ...refusal, nonceHex: z.string(), envelope: z.string() })).min(1),
    }),
    chains: z.strictObject({
        accept: z
            .array(
                z.strictObject({
                    ...vector,
                    leaves: z
                        .array(
                            z.strictObject({
                                ...leafFields,
                                leafIndex: z.number(),
                                saltHex: z.string(),
                                subjectId: z.string(),
                                nonceHex: z.string(),
                                envelope: z.string(),
                                record: z.string(),
                                leafHash: z.string(),
                            }),
                        )
                        .min(1),
                }),
            )
            .min(1),
        refuse: z.array(z.strictObject({ ...refusal, records: z.array(z.string()) })).min(1),
    }),
    records: z.strictObject({
        accept: z.array(z.strictObject({ ...vector, ...leafFields, kindKnown: z.boolean(), record: z.string(), leafHash: z.string() })).min(1),
        refuse: z.array(z.strictObject({ ...refusal, record: z.string() })).min(1),
    }),
});

const load = (file: string): unknown => JSON.parse(readFileSync(new URL(`../../vectors/${file}`, import.meta.url), "utf8"));
const dsse = dsseFile.parse(load("dsse.json"));
const leaf = leafFile.parse(load("leaf-record.json"));

const sha256 = (...parts: (Uint8Array | string)[]): string => {
    const hash = createHash("sha256");
    for (const part of parts) hash.update(part);
    return hash.digest("hex");
};
const bytes = (hex: string): Buffer => Buffer.from(hex, "hex");

function pae(payloadType: string, payload: Uint8Array): Buffer {
    return Buffer.concat([Buffer.from(`DSSEv1 ${Buffer.byteLength(payloadType)} ${payloadType} ${payload.length} `), payload]);
}

function decodeBase64(text: string): Buffer | null {
    const decoded = Buffer.from(text, "base64");
    const standard = decoded.toString("base64");
    return text === standard || text === standard.replaceAll("+", "-").replaceAll("/", "_") ? decoded : null;
}

const envelopeSchema = z.object({
    payloadType: z.string(),
    payload: z.string(),
    signatures: z.array(z.object({ keyid: z.string().optional(), sig: z.string() })),
});
const statementSchema = z.object({
    _type: z.literal("https://in-toto.io/Statement/v1"),
    subject: z.array(z.object({ digest: z.record(z.string(), z.string()).refine((digest) => Object.keys(digest).length > 0) })),
    predicateType: z.string(),
    predicate: z.looseObject({}).optional(),
});

function parseJson(data: Uint8Array): unknown {
    try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data));
    } catch {
        return undefined;
    }
}

function verifies(keyName: string, message: Uint8Array, signature: Uint8Array): boolean {
    const key = dsse.keys.find((candidate) => candidate.name === keyName);
    if (!key) throw new Error(`no key ${keyName}`);
    const jwk = { kty: "OKP", crv: "Ed25519", x: bytes(key.publicKeyHex).toString("base64url") };
    return verify(null, message, createPublicKey({ key: jwk, format: "jwk" }), signature);
}

type Opened = { payloadHex: string; paeHex: string; signedBy: Set<string>; predicateType: string };

function openEnvelope(data: Uint8Array, trustedKeys: string[]): Opened | string {
    const envelope = envelopeSchema.safeParse(parseJson(data));
    if (!envelope.success) return "envelope";
    const payload = decodeBase64(envelope.data.payload);
    if (!payload) return "base64";
    const message = pae(envelope.data.payloadType, payload);
    const signedBy = new Set<string>();
    for (const { keyid, sig } of envelope.data.signatures) {
        const signature = decodeBase64(sig);
        if (!signature) return "base64";
        for (const name of trustedKeys) {
            if ((!keyid || keyid === name) && verifies(name, message, signature)) signedBy.add(name);
        }
    }
    if (signedBy.size === 0) return "signature";
    if (envelope.data.payloadType !== PAYLOAD_TYPE) return "payload-type";
    const statement = statementSchema.safeParse(parseJson(payload));
    if (!statement.success) return "statement";
    return { payloadHex: payload.toString("hex"), paeHex: message.toString("hex"), signedBy, predicateType: statement.data.predicateType };
}

function subjectKey(salt: Uint8Array, subjectId: string): { digest: string } | string {
    if (salt.length !== 32) return "salt";
    if (subjectId === "") return "subject-id";
    return { digest: sha256(salt, subjectId) };
}

function commitment(nonce: Uint8Array, envelope: string): { digest: string } | string {
    return nonce.length === 32 ? { digest: sha256(nonce, envelope) } : "nonce";
}

type LeafFields = { kind: string; subjectKey: string; subjectSeq: number; prevLeafIndex: number; prevLeafHash: string; commitment: string };

const leafRecord = (l: LeafFields): string =>
    `inflexa.ai/prov/leaf/v1\n${l.kind}\n${l.subjectKey}\n${l.subjectSeq}\n${l.prevLeafIndex}\n${l.prevLeafHash}\n${l.commitment}\n`;

function parseCount(text: string): number | null {
    const value = Number(text);
    return /^(0|[1-9][0-9]*)$/.test(text) && Number.isSafeInteger(value) ? value : null;
}

function parseLeaf(record: string): (LeafFields & { kindKnown: boolean }) | string {
    const lines = record.split("\n");
    if (lines.length !== 8 || lines[7] !== "") return "lines";
    const [header, kind, subject, seqText, indexText, prevLeafHash, commit] = lines;
    if (header !== "inflexa.ai/prov/leaf/v1") return "header";
    if (kind.length > 64 || !/^[a-z]([a-z-]*[a-z])?$/.test(kind)) return "kind";
    const subjectSeq = parseCount(seqText);
    const prevLeafIndex = indexText === "-1" ? -1 : parseCount(indexText);
    if (subjectSeq === null || prevLeafIndex === null) return "number";
    if (![subject, prevLeafHash, commit].every((hash) => /^[0-9a-f]{64}$/.test(hash))) return "hash";
    const first = subjectSeq === 0;
    if (first !== (prevLeafIndex === -1) || first !== (prevLeafHash === ZEROS) || subjectSeq > prevLeafIndex + 1) return "fields";
    return { kind, subjectKey: subject, subjectSeq, prevLeafIndex, prevLeafHash, commitment: commit, kindKnown: KNOWN_KINDS.has(kind) };
}

type Head = { seq: number; index: number; hash: string };
const NO_LEAF: Head = { seq: -1, index: -1, hash: ZEROS };

function checkChain(records: string[]): string {
    const heads = new Map<string, Head>();
    for (const [index, record] of records.entries()) {
        const l = parseLeaf(record);
        if (typeof l === "string") return "record";
        const head = heads.get(l.subjectKey) ?? NO_LEAF;
        if (l.subjectSeq !== head.seq + 1 || l.prevLeafIndex !== head.index || l.prevLeafHash !== head.hash) return "chain";
        heads.set(l.subjectKey, { seq: l.subjectSeq, index, hash: sha256(Uint8Array.of(0), record) });
    }
    return "ok";
}

describe("dsse.json", () => {
    test.each(dsse.keys)("the seed gives the public key: $name", (v) => {
        // The fixed PKCS #8 prefix of an Ed25519 private key (RFC 8410): node:crypto does not import a raw seed.
        const der = Buffer.concat([bytes("302e020100300506032b657004220420"), bytes(v.seedHex)]);
        const { x } = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({ format: "jwk" });
        expect(x).toBe(bytes(v.publicKeyHex).toString("base64url"));
    });

    test.each(dsse.pae)("PAE: $name", (v) => {
        expect(pae(v.payloadType, bytes(v.payloadHex)).toString("hex")).toBe(v.paeHex);
    });

    test.each(dsse.accept)("accepts: $name", (v) => {
        expect(openEnvelope(Buffer.from(v.envelope), v.trustedKeys)).toEqual({
            payloadHex: v.payloadHex,
            paeHex: v.paeHex,
            signedBy: new Set(v.signedBy),
            predicateType: v.predicateType,
        });
    });

    test.each(dsse.refuse)("refuses: $name", (v) => {
        expect(openEnvelope("envelope" in v ? Buffer.from(v.envelope) : bytes(v.envelopeHex), v.trustedKeys)).toBe(v.reason);
    });
});

describe("leaf-record.json", () => {
    test.each(leaf.subjectKeys.accept)("subject key: $name", (v) => {
        expect(subjectKey(bytes(v.saltHex), v.subjectId)).toEqual({ digest: v.subjectKey });
    });

    test.each(leaf.subjectKeys.refuse)("refuses a subject key: $name", (v) => {
        expect(subjectKey(bytes(v.saltHex), v.subjectId)).toBe(v.reason);
    });

    test.each(leaf.commitments.accept)("commitment: $name", (v) => {
        expect(commitment(bytes(v.nonceHex), v.envelope)).toEqual({ digest: v.commitment });
    });

    test.each(leaf.commitments.refuse)("refuses a commitment: $name", (v) => {
        expect(commitment(bytes(v.nonceHex), v.envelope)).toBe(v.reason);
    });

    test.each(leaf.chains.accept)("accepts a chain: $name", ({ leaves }) => {
        for (const [index, v] of leaves.entries()) {
            const { kind, subjectSeq, prevLeafIndex, prevLeafHash } = v;
            const digests = { subjectKey: sha256(bytes(v.saltHex), v.subjectId), commitment: sha256(bytes(v.nonceHex), v.envelope) };
            const fields = { kind, subjectSeq, prevLeafIndex, prevLeafHash, ...digests };
            expect(v).toMatchObject({ leafIndex: index, ...digests, record: leafRecord(fields), leafHash: sha256(Uint8Array.of(0), v.record) });
            const opened = openEnvelope(Buffer.from(v.envelope), ["key-1"]);
            expect(typeof opened === "string" ? opened : opened.signedBy).toEqual(new Set(["key-1"]));
        }
        expect(checkChain(leaves.map((v) => v.record))).toBe("ok");
    });

    test.each(leaf.chains.refuse)("refuses a chain: $name", (v) => {
        const hashes = new Set(v.records.map((record) => sha256(Uint8Array.of(0), record)));
        expect(hashes.size).toBe(v.records.length);
        for (const record of v.records) expect([ZEROS, ...hashes]).toContain(record.split("\n")[5]);
        expect(checkChain(v.records)).toBe(v.reason);
    });

    test.each(leaf.records.accept)("accepts: $name", ({ name: _name, rule: _rule, record, leafHash, ...fields }) => {
        expect(parseLeaf(record)).toEqual(fields);
        expect(leafRecord(fields)).toBe(record);
        expect(sha256(Uint8Array.of(0), record)).toBe(leafHash);
    });

    test.each(leaf.records.refuse)("refuses: $name", (v) => {
        expect(parseLeaf(v.record)).toBe(v.reason);
    });
});
