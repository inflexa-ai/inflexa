import { describe, expect, spyOn, test } from "bun:test";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";

import { z } from "zod";

import { verifyLegacyCopy } from "../bundle.js";
import { canonicalText } from "../canonical.js";
import { openEnvelope, pae, parseEnvelope, signEnvelope } from "../dsse.js";
import {
    advanceHead,
    computeCommitment,
    computeSubjectKey,
    formatLeafRecord,
    leafRecordHash,
    parseLeafRecord,
    readLeafRecord,
    type SubjectHead,
} from "../leaf_record.js";
import { createMemoryLog } from "../memory_log.js";
import {
    type HeadClaim,
    type JsonObject,
    openStatement,
    type ProvStatement,
    readHeadClaim,
    readStatement,
    signHeadClaim,
    signStatement,
    subjectIdOf,
} from "../predicates.js";
import { keyIdOf, publicKeyBytes, publicKeySchema, trustedKey, type TrustedKey } from "../public_key.js";
import { createKeypairSigner, importPrivateKeyJwk, importPublicKeyJwk } from "../signing.js";
import { buildAttestation } from "../verify.js";
import { ANALYSIS_ID, makeAuthor, noSigner, ORIGIN, utf8 } from "./log_entries.js";

// The rules are in vectors/README.md. The kernel uses the reasons of the vectors as its error types.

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
    keys: z.array(z.strictObject({ ...vector, seedHex: z.string(), publicKeyHex: z.string(), keyId: z.string() })).min(1),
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
        refuse: z.array(z.union([z.strictObject({ ...refusal, record: z.string() }), z.strictObject({ ...refusal, recordHex: z.string() })])).min(1),
    }),
});

const predicateFile = z.strictObject({
    accept: z.array(z.strictObject({ ...vector, payload: z.string(), kind: z.string(), typeKnown: z.boolean(), subjectId: z.string().nullable() })).min(1),
    refuse: z
        .array(
            z.union([
                z.strictObject({ ...refusal, payload: z.string(), field: z.string().optional() }),
                z.strictObject({ ...refusal, payloadHex: z.string(), field: z.string().optional() }),
            ]),
        )
        .min(1),
    retries: z.array(z.strictObject({ ...vector, first: z.string(), second: z.string(), result: z.enum(["same", "conflict", "new"]) })).min(1),
    headClaims: z.array(z.strictObject({ ...vector, payload: z.string(), keyid: z.string(), envelope: z.string() })).min(1),
});

const keyFile = z.strictObject({
    accept: z.array(z.strictObject({ ...vector, publicKey: z.looseObject({}), publicKeyHex: z.string(), keyId: z.string() })).min(1),
    refuse: z.array(z.strictObject({ ...refusal, publicKey: z.looseObject({}) })).min(1),
});

const load = (file: string): unknown => JSON.parse(readFileSync(new URL(`../../vectors/${file}`, import.meta.url), "utf8"));
const dsse = dsseFile.parse(load("dsse.json"));
const leaf = leafFile.parse(load("leaf-record.json"));
const predicates = predicateFile.parse(load("predicates.json"));
const publicKeys = keyFile.parse(load("keys.json"));
const bundles = z
    .object({
        base: z.record(z.string(), z.string()),
        cases: z.array(z.object({ name: z.string(), change: z.record(z.string(), z.string().nullable()) })),
    })
    .parse(load("bundle.json"));
const headClaimList = z.array(z.object({ name: z.string(), envelope: z.string() })).min(1);
/** The claims of the good bundle, which a verifier accepts. */
const goodHeadClaims = headClaimList.parse(
    Object.entries(bundles.base)
        .filter(([path]) => path.endsWith("head.intoto.json"))
        .map(([name, envelope]) => ({ name, envelope })),
);
const WRONG_HEAD_CLAIM = "a head claim, ";
/** The bundles whose one wrong thing is the predicate of a head claim. */
const wrongHeadClaims = headClaimList.parse(
    bundles.cases.filter(({ name }) => name.startsWith(WRONG_HEAD_CLAIM)).map(({ name, change }) => ({ name, envelope: change["head.intoto.json"] })),
);

const bytes = (hex: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(hex, "hex"));

async function dsseKeys(): Promise<Map<string, TrustedKey>> {
    const made = dsse.keys.map(async ({ publicKeyHex }) =>
        (await trustedKey({ kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKeyHex, "hex").toString("base64url") }))._unsafeUnwrap(),
    );
    return new Map((await Promise.all(made)).map((key) => [key.id, key]));
}

/** Runs `make` in a runtime with another `crypto`. */
async function withCrypto<T>(other: object, make: () => Promise<T>): Promise<T> {
    const { crypto } = globalThis;
    Object.defineProperty(globalThis, "crypto", { value: other, configurable: true, writable: true });
    try {
        return await make();
    } finally {
        Object.defineProperty(globalThis, "crypto", { value: crypto, configurable: true, writable: true });
    }
}

const keys = await dsseKeys();
const noEd25519 = { subtle: { importKey: async () => Promise.reject(new DOMException("no Ed25519", "NotSupportedError")) } };
const runtimes = [
    { runtime: "WebCrypto", known: keys },
    { runtime: "WebCrypto with no Ed25519", known: await withCrypto(noEd25519, dsseKeys) },
    { runtime: "a page with no WebCrypto", known: await withCrypto({}, dsseKeys) },
];

/** Reads a full log from index 0. */
function readLog(records: string[]): string {
    const heads = new Map<string, SubjectHead>();
    for (const [index, record] of records.entries()) {
        const { subjectKey } = parseLeafRecord(record)._unsafeUnwrap();
        const head = advanceHead(heads.get(subjectKey) ?? null, index, record);
        if (head.isErr()) return head.error.type;
        heads.set(subjectKey, head.value);
    }
    return "ok";
}

test("a runtime that throws for a signature of another length", async () => {
    const spy = spyOn(crypto.subtle, "verify").mockRejectedValue(new DOMException("the length", "DataError"));
    try {
        const [key] = keys.values();
        for (const length of [0, 63, 65]) expect(await key.verify(new Uint8Array(1), new Uint8Array(length))).toBe(false);
    } finally {
        spy.mockRestore();
    }
});

describe("dsse.json", () => {
    test.each(dsse.keys)("the seed gives the public key: $name", (v) => {
        // The fixed PKCS #8 prefix of an Ed25519 private key (RFC 8410): node:crypto does not import a raw seed.
        const der = Buffer.from(`302e020100300506032b657004220420${v.seedHex}`, "hex");
        const { x } = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({ format: "jwk" });
        expect(x).toBe(Buffer.from(v.publicKeyHex, "hex").toString("base64url"));
        expect(keys.has(v.keyId)).toBe(true);
    });

    test.each(dsse.pae)("PAE: $name", (v) => {
        expect(pae(v.payloadType, bytes(v.payloadHex))).toEqual(bytes(v.paeHex));
    });

    describe.each(runtimes)("$runtime", ({ known }) => {
        const trusted = (ids: string[]): TrustedKey[] => [...known.values()].filter((key) => ids.includes(key.id));

        test.each(dsse.accept)("accepts: $name", async (v) => {
            const opened = (await openEnvelope(utf8(v.envelope), trusted(v.trustedKeys)))._unsafeUnwrap();
            expect(opened.payload).toEqual(bytes(v.payloadHex));
            expect(pae("application/vnd.in-toto+json", bytes(v.payloadHex))).toEqual(bytes(v.paeHex));
            expect(new Set(opened.signedBy.map((key) => key.id))).toEqual(new Set(v.signedBy));
        });

        test.each(dsse.refuse)("refuses: $name", async (v) => {
            const opened = await openEnvelope("envelope" in v ? utf8(v.envelope) : bytes(v.envelopeHex), trusted(v.trustedKeys));
            expect<string>(opened._unsafeUnwrapErr().type).toBe(v.reason);
        });
    });

    test.each([
        ["no Ed25519", noEd25519],
        ["no WebCrypto", {}],
    ])("the old format in a runtime with %s", async (_, runtime) => {
        const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
        const attestation = (await buildAttestation(createKeypairSigner(pair), "{}"))._unsafeUnwrap();
        const codeOf = async (document: string): Promise<string[]> =>
            (await withCrypto(runtime, async () => await verifyLegacyCopy(document, attestation)))
                ._unsafeUnwrap()
                .results.bytes.reasons.map(({ code }) => code);
        expect([await codeOf("{}"), await codeOf("{} ")]).toEqual([["LEGACY_FORMAT"], ["LEGACY_DIFFERS"]]);
    });

    test("another failure of WebCrypto is not a runtime with no Ed25519", async () => {
        const broken = { subtle: { importKey: async () => Promise.reject(new DOMException("broken", "OperationError")) } };
        const { x } = publicKeySchema.parse(publicKeys.accept[0].publicKey);
        const made = await withCrypto(broken, async () => await trustedKey({ kty: "OKP", crv: "Ed25519", x }));
        expect(made._unsafeUnwrapErr()).toMatchObject({ type: "crypto_failed", op: "importPublicKeyJwk" });
    });
});

describe("leaf-record.json", () => {
    test.each(leaf.subjectKeys.accept)("subject key: $name", (v) => {
        expect(computeSubjectKey(bytes(v.saltHex), v.subjectId)._unsafeUnwrap()).toBe(v.subjectKey);
    });

    test.each(leaf.subjectKeys.refuse)("refuses a subject key: $name", (v) => {
        expect<string>(computeSubjectKey(bytes(v.saltHex), v.subjectId)._unsafeUnwrapErr().type).toBe(v.reason);
    });

    test.each(leaf.commitments.accept)("commitment: $name", (v) => {
        expect(computeCommitment(bytes(v.nonceHex), utf8(v.envelope))._unsafeUnwrap()).toBe(v.commitment);
    });

    test.each(leaf.commitments.refuse)("refuses a commitment: $name", (v) => {
        expect<string>(computeCommitment(bytes(v.nonceHex), utf8(v.envelope))._unsafeUnwrapErr().type).toBe(v.reason);
    });

    test.each(leaf.chains.accept)("accepts a chain: $name", async ({ leaves }) => {
        for (const [index, v] of leaves.entries()) {
            const { kind, subjectSeq, prevLeafIndex, prevLeafHash } = v;
            const subjectKey = computeSubjectKey(bytes(v.saltHex), v.subjectId)._unsafeUnwrap();
            const commitment = computeCommitment(bytes(v.nonceHex), utf8(v.envelope))._unsafeUnwrap();
            expect(v).toMatchObject({ leafIndex: index, subjectKey, commitment, leafHash: leafRecordHash(v.record) });
            expect(parseLeafRecord(v.record)._unsafeUnwrap()).toMatchObject({ kind, subjectKey, subjectSeq, prevLeafIndex, prevLeafHash, commitment });
            const statement = await openStatement(utf8(v.envelope), [...keys.values()]);
            if (statement.isErr()) {
                expect<string>(statement.error.type).toBe("kind");
                expect(parseLeafRecord(v.record)._unsafeUnwrap().kindKnown).toBe(false);
                continue;
            }
            expect<string>(statement.value.kind).toBe(kind);
            expect(subjectIdOf(statement.value) ?? v.subjectId).toBe(v.subjectId);
            const { predicate } = statement.value;
            if ("subjectKey" in predicate) expect(predicate.subjectKey).toBe(subjectKey);
            if ("throughLeafHash" in predicate) expect(predicate).toMatchObject({ throughSeq: subjectSeq - 1, throughLeafHash: prevLeafHash });
        }
        expect(readLog(leaves.map((v) => v.record))).toBe("ok");
    });

    test.each(leaf.chains.refuse)("refuses a chain: $name", (v) => {
        const hashes = new Set(v.records.map(leafRecordHash));
        expect(hashes.size).toBe(v.records.length);
        for (const record of v.records) expect([ZEROS, ...hashes]).toContain(record.split("\n")[5]);
        expect(readLog(v.records)).toBe(v.reason);
    });

    test.each(leaf.records.accept)("accepts: $name", ({ name: _name, rule: _rule, record, leafHash, ...fields }) => {
        expect(parseLeafRecord(record)._unsafeUnwrap()).toEqual(fields);
        expect(readLeafRecord(utf8(record))._unsafeUnwrap()).toEqual(fields);
        expect(leafRecordHash(record)).toBe(leafHash);
        const written = formatLeafRecord(fields);
        // A writer writes only a known kind.
        expect(written.isOk() ? written.value : written.error.type).toBe(fields.kindKnown ? record : "kind");
    });

    test.each(leaf.records.refuse)("refuses: $name", (v) => {
        const record = "record" in v ? utf8(v.record) : bytes(v.recordHex);
        expect<string>(readLeafRecord(record)._unsafeUnwrapErr().type).toBe(v.reason);
    });
});

const payloadBytes = (v: { payload: string } | { payloadHex: string }): Uint8Array => ("payload" in v ? utf8(v.payload) : bytes(v.payloadHex));
const anyObject = z.looseObject({});
const payloadSchema = z.object({ predicateType: z.string(), predicate: z.custom<JsonObject>((value) => anyObject.safeParse(value).success) });
const jsonOf = (payload: string): z.infer<typeof payloadSchema> => payloadSchema.parse(JSON.parse(payload));
const { signer, key } = await makeAuthor();

describe("predicates.json", () => {
    const log = () => createMemoryLog({ origin: ORIGIN, authorKeys: [key] });
    const sign = async (payload: Uint8Array): Promise<string> => (await signEnvelope(signer, payload))._unsafeUnwrap();
    const append = async (to: ReturnType<typeof log>, payload: Uint8Array, analysisId = ANALYSIS_ID): Promise<string> => {
        const appended = await to.append(analysisId, [await sign(payload)]);
        if (appended.isErr()) return appended.error.type;
        return appended.value.results[0].duplicate ? "same" : "new";
    };

    test.each(predicates.accept)("accepts: $name", async (v) => {
        const statement = readStatement(utf8(v.payload))._unsafeUnwrap();
        expect(statement).toMatchObject({ kind: v.kind, typeKnown: v.typeKnown });
        expect(canonicalText(statement.predicate)).toBe(canonicalText(jsonOf(v.payload).predicate));
        expect(subjectIdOf(statement)).toBe(v.subjectId);
        const { kind } = statement;
        const isRecorder = kind === "entry" || kind === "snapshot" || kind === "gap";
        const isTarget = isRecorder && statement.predicate.origin === ORIGIN && statement.predicate.analysisId === ANALYSIS_ID;
        expect(await append(log(), utf8(v.payload))).toBe(isTarget ? "new" : isRecorder ? "wrong_target" : "bad_entry");
        // A writer writes only a known type.
        if (statement.typeKnown) {
            const written = readStatement((await openEnvelope(utf8((await signStatement(signer, statement))._unsafeUnwrap()), [key]))._unsafeUnwrap().payload);
            expect(written._unsafeUnwrap()).toEqual(statement);
        }
    });

    test.each(predicates.refuse)("refuses: $name", async (v) => {
        const error = readStatement(payloadBytes(v))._unsafeUnwrapErr();
        expect<string>(error.type).toBe(v.reason);
        if (v.field !== undefined) expect(error).toEqual({ type: "predicate", field: v.field });
        expect(await append(log(), payloadBytes(v))).toBe("bad_entry");
        if (error.type !== "predicate" || !("payload" in v)) return;
        const { predicateType, predicate } = jsonOf(v.payload);
        // SAFETY: the predicate is wrong on purpose, and the writer must refuse it at runtime.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- no correct type holds a wrong predicate (see SAFETY)
        const wrong = { kind: predicateType.split("/").at(-2), predicate } as ProvStatement;
        expect((await signStatement(noSigner, wrong))._unsafeUnwrapErr()).toEqual(error);
    });

    test.each(predicates.retries)("a second record: $name", async (v) => {
        const target = log();
        const analysisOf = (payload: string): string => z.string().parse(jsonOf(payload).predicate.analysisId);
        expect(await append(target, utf8(v.first), analysisOf(v.first))).toBe("new");
        expect(await append(target, utf8(v.second), analysisOf(v.second))).toBe(v.result === "conflict" ? "event_conflict" : v.result);
        expect(target.size()).toBe(v.result === "new" ? 2 : 1);
    });

    test.each(predicates.headClaims)("holds the payload of the envelope: $name", (v) => {
        const { payload, signatures } = parseEnvelope(utf8(v.envelope))._unsafeUnwrap();
        expect(payload).toEqual(utf8(v.payload));
        expect(signatures.map(({ keyid }) => keyid)).toEqual([v.keyid]);
    });
});

test.each([...predicates.headClaims, ...goodHeadClaims])("a writer gives each byte of a head claim: $name", async ({ envelope }) => {
    const { payload, signatures } = parseEnvelope(utf8(envelope))._unsafeUnwrap();
    const [{ seedHex, publicKeyHex }] = dsse.keys.filter(({ keyId }) => keyId === signatures[0].keyid);
    const jwk = { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKeyHex, "hex").toString("base64url") };
    const logSigner = createKeypairSigner({
        privateKey: (await importPrivateKeyJwk({ ...jwk, d: Buffer.from(seedHex, "hex").toString("base64url") }))._unsafeUnwrap(),
        publicKey: (await importPublicKeyJwk(jwk))._unsafeUnwrap(),
    });
    const claim = readHeadClaim(payload)._unsafeUnwrap();
    // SAFETY: the object has each field of the claim.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `Object.fromEntries` loses the names of the fields (see SAFETY)
    const reversed = Object.fromEntries(Object.entries(claim).reverse()) as HeadClaim;
    for (const given of [claim, reversed]) expect((await signHeadClaim(logSigner, given))._unsafeUnwrap()).toBe(envelope);
});

/** The field of a wrong head claim whose name in `bundle.json` does not give it. */
const FIELD_OF: Record<string, string> = {
    "another field": "note",
    "a field __proto__": "__proto__",
    "a subjectSeq above the leafIndex": "leafIndex",
    "a leafIndex that is the treeSize": "leafIndex",
};

test.each(wrongHeadClaims)("a writer refuses: $name", async ({ name, envelope }) => {
    const { payload } = parseEnvelope(utf8(envelope))._unsafeUnwrap();
    const [form] = name.slice(WRONG_HEAD_CLAIM.length).split(":");
    const error = { type: "predicate" as const, field: FIELD_OF[form] ?? form };
    expect(readHeadClaim(payload)._unsafeUnwrapErr()).toEqual(error);
    // SAFETY: the claim is wrong on purpose, and the writer must refuse it at runtime.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- no correct type holds a wrong claim (see SAFETY)
    const wrong = jsonOf(new TextDecoder().decode(payload)).predicate as HeadClaim;
    expect((await signHeadClaim(noSigner, wrong))._unsafeUnwrapErr()).toEqual(error);
});

describe("keys.json", () => {
    test.each(publicKeys.accept)("accepts: $name", (v) => {
        const key = publicKeySchema.parse(v.publicKey);
        expect(publicKeyBytes(key)).toEqual(bytes(v.publicKeyHex));
        expect(keyIdOf(key)).toBe(v.keyId);
    });

    test.each(publicKeys.refuse)("refuses: $name", (v) => {
        expect(publicKeySchema.safeParse(v.publicKey).success).toBe(false);
    });
});
