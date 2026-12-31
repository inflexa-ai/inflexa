import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { okAsync } from "neverthrow";
import { z } from "zod";

import { canonicalText } from "../canonical.js";
import { MAX_ENTRY_PAYLOAD, openEnvelope, parseEnvelope, signEnvelope } from "../dsse.js";
import { openStatement, type ProvStatement, readStatement, signStatement } from "../predicates.js";
import type { ProvSigner } from "../signing.js";
import { ANALYSIS_ID, entry, gap, makeAuthor, noSigner, ORIGIN, payloadOf, readEnvelope, utf8 } from "./log_entries.js";

// `vectors.test.ts` shows which predicates are correct. These tests show the writer, the sizes, and the trust in a key.

const { signer, key } = await makeAuthor();
const stranger = await makeAuthor();
const HASH = "ab".repeat(32);

const signed = async (statement: ProvStatement): Promise<string> => (await signStatement(signer, statement))._unsafeUnwrap();
const refusalOf = async (statement: ProvStatement) => (await signStatement(noSigner, statement))._unsafeUnwrapErr();
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const nested = (levels: number): Record<string, unknown> => {
    let value: Record<string, unknown> = {};
    for (let i = 1; i < levels; i++) value = { a: value };
    return value;
};

describe("the writer", () => {
    test("one event has one text, and no order of the caller changes it", async () => {
        const body = `{"analysisId":"${ANALYSIS_ID}","delta":{"10":1,"2":{"a":0,"b":1}},"eventId":"e1","order":3,"origin":"${ORIGIN}","scope":"run:1"}`;
        const payload = `{"_type":"https://in-toto.io/Statement/v1","predicate":${body},"predicateType":"https://inflexa.ai/prov/entry/v1","subject":[{"digest":{"sha256":"${sha256(body)}"},"name":"entry"}]}`;
        const predicate = { origin: ORIGIN, analysisId: ANALYSIS_ID, eventId: "e1", scope: "run:1", order: 3, delta: { "2": { b: 1, a: 0 }, "10": 1 } };
        const envelope = await signed({ kind: "entry", predicate });
        expect(payloadOf(envelope)).toBe(payload);
        expect(await signed({ kind: "entry", predicate: { ...predicate, scope: "run:1" } })).toBe(envelope);
        const [{ sig }] = readEnvelope(envelope).signatures;
        const encoded = Buffer.from(payload).toString("base64");
        expect(envelope).toBe(`{"payload":"${encoded}","payloadType":"application/vnd.in-toto+json","signatures":[{"keyid":"${key.id}","sig":"${sig}"}]}`);
    });

    test("the subject of a snapshot has the digest of its document", async () => {
        const event = { origin: ORIGIN, analysisId: ANALYSIS_ID, eventId: "s1" };
        const predicate = { ...event, sha256: HASH, throughSeq: 7, throughLeafHash: HASH, fold: "f", dialect: "d", transform: "none" as const };
        expect(payloadOf(await signed({ kind: "snapshot", predicate }))).toContain(`"subject":[{"digest":{"sha256":"${HASH}"},"name":"snapshot"}]`);
        const wrong = { kind: "snapshot" as const, predicate: { ...predicate, sha256: "ab" } };
        expect(await refusalOf(wrong)).toEqual({ type: "predicate", field: "sha256" });
    });

    test("a field that throws gives an error and no exception", async () => {
        const event = { origin: ORIGIN, analysisId: ANALYSIS_ID, eventId: "s1" };
        const predicate = {
            ...event,
            throughSeq: 7,
            throughLeafHash: HASH,
            fold: "f",
            dialect: "d",
            transform: "none" as const,
            get sha256(): string {
                throw new Error("no digest");
            },
        };
        expect(await refusalOf({ kind: "snapshot", predicate })).toEqual({ type: "json" });
    });

    test("delta stays complete, also with a field that a copy loses", async () => {
        // A computed key makes a field, and a plain `__proto__` sets the prototype.
        const delta = { entity: { ["__proto__"]: { a: 1 } }, ["__proto__"]: { b: 2 }, é: "\u0000" };
        const opened = (await openStatement(utf8(await signed(entry({ delta }))), [key]))._unsafeUnwrap();
        expect(opened.payload).toContain('"delta":{"__proto__":{"b":2},"entity":{"__proto__":{"a":1}},"é":"\\u0000"}');
        expect(canonicalText(opened.predicate)).toContain('"__proto__":{"b":2}');
    });

    test("a field that the kind does not have is refused before the signer runs", async () => {
        const predicate = { ...gap().predicate, note: "x" };
        expect(await refusalOf({ kind: "gap", predicate })).toEqual({ type: "predicate", field: "note" });
    });

    test("a reader sees a field that each object inherits", async () => {
        const payload = payloadOf(await signed(gap())).replace('"predicate":{', '"predicate":{"__proto__":{},');
        expect(readStatement(utf8(payload))._unsafeUnwrapErr()).toEqual({ type: "predicate", field: "__proto__" });
    });

    test("an absent field can be undefined", async () => {
        expect(payloadOf(await signed(entry({ writer: undefined })))).toBe(payloadOf(await signed(entry())));
    });

    test("only a reader accepts an operator record with an unknown type", async () => {
        const opened = readStatement(
            utf8(
                payloadOf(await signed({ kind: "operator", predicate: { origin: ORIGIN, type: "incident", incident: "I-1" } })).replace(
                    '"type":"incident"',
                    '"type":"import"',
                ),
            ),
        )._unsafeUnwrap();
        expect(opened).toEqual({ kind: "operator", typeKnown: false, predicate: { origin: ORIGIN, type: "import", incident: "I-1" } });
        const imported = Object.assign({ kind: "operator" as const }, { predicate: { origin: ORIGIN, type: "incident" as const, incident: "I-1" } });
        Reflect.set(imported.predicate, "type", "import");
        expect(await refusalOf(imported)).toEqual({ type: "predicate", field: "type" });
    });
});

describe("a delta that has no canonical text, or that JSON.stringify changes", () => {
    test("an error comes back, not an exception", async () => {
        const cycle: Record<string, unknown> = {};
        cycle.self = cycle;
        // A payload adds the levels of the Statement and of the predicate.
        for (const delta of [{ a: 1n }, cycle, nested(63), nested(200_000), { a: "\ud800" }, { "a\udc00": 1 }, { a: "\\\ud800" }])
            expect(await refusalOf(entry({ delta }))).toEqual({ type: "json" });
        expect(await refusalOf(entry({ eventId: "\ud800" }))).toEqual({ type: "json" });
        for (const delta of [nested(62), { a: "\\ud800" }, { a: "\\\\ud800" }, { a: "\u{1f600}" }])
            expect((await signStatement(signer, entry({ delta }))).isOk()).toBe(true);
    });

    test("a delta whose JSON text is not an object is not signed", async () => {
        for (const value of ["text", 5, [], null, undefined])
            expect(await refusalOf(entry({ delta: { toJSON: () => value } }))).toEqual({ type: "predicate", field: "delta" });
    });

    test("a delta with toJSON is signed as the object that the reader gets", async () => {
        const opened = (await openStatement(utf8(await signed(entry({ delta: { toJSON: () => ({ a: 1 }) } }))), [key]))._unsafeUnwrap();
        expect(opened.predicate).toEqual(entry({ delta: { a: 1 } }).predicate);
    });

    test("a number that no double holds is not signed", async () => {
        // The text of a number stays as it is only in `JSON.rawJSON`, which TypeScript does not declare yet.
        const toRaw: unknown = Reflect.get(JSON, "rawJSON");
        if (typeof toRaw !== "function") throw new Error("the runtime has no JSON.rawJSON");
        for (const number of ["9007199254740993", "1.0", "1e400"])
            expect(await refusalOf(entry({ delta: { a: Reflect.apply(toRaw, JSON, [number]) } }))).toEqual({ type: "json" });
        const usual = { a: Number.NaN, b: undefined, c: new Date(0), d: 5e-324, e: 2 ** 53 + 2, z: -0 };
        expect(payloadOf(await signed(entry({ delta: usual })))).toContain(`"delta":${JSON.stringify(usual)}`);
    });
});

describe("the limits", () => {
    test("deep text and a long eventId are refused with no crash, in the envelope and in the payload", async () => {
        const text = payloadOf(await signed(entry()));
        for (const levels of [20_000, 200_000]) {
            const deep = "[".repeat(levels) + "]".repeat(levels);
            expect(readStatement(utf8(text.replace('{"activity":{"a":{}}}', `{"a":${deep}}`)))._unsafeUnwrapErr()).toEqual({ type: "statement" });
            expect((await openEnvelope(utf8(`{"a":${deep}}`), [key]))._unsafeUnwrapErr()).toEqual({ type: "envelope" });
        }
        expect(readStatement(utf8(text.replace("run-1/started", "e".repeat(300_000))))._unsafeUnwrapErr()).toEqual({ type: "predicate", field: "eventId" });
    });

    test("an envelope of the maximum size passes, and one more byte is refused", async () => {
        const envelope = readEnvelope(await signed(entry()));
        const withPad = (size: number) =>
            utf8(canonicalText({ ...envelope, signatures: [...envelope.signatures, { keyid: "x".repeat(size), sig: "" }] }) ?? "");
        const room = 1.5 * 1024 * 1024 - withPad(1).length + 1;
        expect((await openEnvelope(withPad(room), [key])).isOk()).toBe(true);
        expect((await openEnvelope(withPad(room + 1), [key]))._unsafeUnwrapErr()).toEqual({ type: "size" });
    });

    test("a payload of the maximum size passes, and one more byte is refused by the writer and the reader", async () => {
        const base = payloadOf(await signed(entry({ delta: { a: "" } }))).length;
        const largest = await signed(entry({ delta: { a: "x".repeat(MAX_ENTRY_PAYLOAD - base) } }));
        expect((await openStatement(utf8(largest), [key]))._unsafeUnwrap().payload.length).toBe(MAX_ENTRY_PAYLOAD);

        expect(await refusalOf(entry({ delta: { a: "x".repeat(MAX_ENTRY_PAYLOAD - base + 1) } }))).toEqual({ type: "size" });
        const envelope = { ...readEnvelope(largest), payload: Buffer.alloc(MAX_ENTRY_PAYLOAD + 1, " ").toString("base64") };
        expect((await openEnvelope(utf8(canonicalText(envelope) ?? ""), [key]))._unsafeUnwrapErr()).toEqual({ type: "size" });
    });

    // Each error of zod is an object with a text. A million of them is a gigabyte from a small file.
    test("a list with very many wrong items does not make an error for each one", async () => {
        const wrong = JSON.stringify(Array(1000).fill(0));
        const text = payloadOf(await signed(gap({ scope: "run:1", orders: [0] })));
        const lists = {
            eventIds: utf8(text.replace(/"eventIds":\[.*?\]/, `"eventIds":${wrong}`)),
            orders: utf8(text.replace(/"orders":\[.*?\]/, `"orders":${wrong.replaceAll("0", '""')}`)),
            signatures: utf8(`{"payload":"","payloadType":"application/vnd.in-toto+json","signatures":${wrong}}`),
        };
        let errors = 0;
        z.config({ customError: () => void errors++ });
        try {
            expect(readStatement(lists.eventIds)._unsafeUnwrapErr()).toEqual({ type: "predicate", field: "eventIds.0" });
            expect(readStatement(lists.orders)._unsafeUnwrapErr()).toEqual({ type: "predicate", field: "orders.0" });
            expect(parseEnvelope(lists.signatures)._unsafeUnwrapErr()).toEqual({ type: "envelope" });
        } finally {
            z.config({ customError: undefined });
        }
        expect(errors).toBeLessThan(10);
    });
});

describe("the keys of an envelope", () => {
    test("the reader gives each trusted key that signed", async () => {
        const envelope = utf8(await signed(entry()));
        expect((await openStatement(envelope, [stranger.key, key]))._unsafeUnwrap().signedBy).toEqual([key]);
    });

    test("the error tells if the envelope names a trusted key", async () => {
        const envelope = await signed(entry());
        expect((await openStatement(utf8(envelope), [stranger.key]))._unsafeUnwrapErr()).toEqual({ type: "signature", keyNamed: false });
        expect((await openStatement(utf8(envelope), []))._unsafeUnwrapErr()).toEqual({ type: "signature", keyNamed: false });
        const forged = envelope.replace(key.id, stranger.key.id);
        expect((await openStatement(utf8(forged), [stranger.key, key]))._unsafeUnwrapErr()).toEqual({ type: "signature", keyNamed: true });
    });

    test("a host whose signer gives no signature gets an error and no envelope", async () => {
        for (const text of ["", "ab", "zz".repeat(64)]) {
            const refusal = (await signStatement({ ...signer, sign: () => okAsync(text) }, entry()))._unsafeUnwrapErr();
            expect(refusal).toMatchObject({ type: "crypto_failed", op: "signEnvelope" });
        }
    });

    test("a host with no key, or with a weak key, gets an error and no envelope", async () => {
        for (const exported of [null, { kty: "OKP", crv: "Ed25519", x: Buffer.alloc(32).toString("base64url") }]) {
            const host: ProvSigner = { ...noSigner, exportPublicKeyJwk: () => okAsync(exported) };
            expect((await signStatement(host, entry()))._unsafeUnwrapErr()).toEqual({ type: "public-key" });
        }
    });

    test("the envelope step gives the exact bytes of the payload", async () => {
        const payload = Uint8Array.of(0, 255, 10);
        const envelope = (await signEnvelope(signer, payload))._unsafeUnwrap();
        expect((await openEnvelope(utf8(envelope), [key]))._unsafeUnwrap()).toEqual({ signedBy: [key], payload });
    });
});
