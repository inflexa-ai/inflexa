import { describe, expect, test } from "bun:test";

import { ed25519Signer, formatCheckpoint, openCheckpoint, signNote } from "@inflexa-ai/tlog";

import { logKeysOf, parseTrustFile } from "../trust_file.js";
import { makeAuthor, ORIGIN } from "./log_entries.js";

const { jwk } = await makeAuthor();
const { jwk: olderJwk } = await makeAuthor();
const row = { publicKey: jwk, status: "active", since: "2026-12-22", custody: "kms" };
const file = { format: "inflexa.ai/prov/trust/v1", logKeys: [row] };
const OTHER_ORIGIN = `${ORIGIN}-other`;

describe("parseTrustFile", () => {
    test("gives each key with its status, in the order of the file", () => {
        const older = { ...row, publicKey: olderJwk, status: "compromised", custody: "software" };
        const trust = parseTrustFile(JSON.stringify({ ...file, note: "ignored", logKeys: [older, row] }))._unsafeUnwrap();
        const keys = logKeysOf(trust, ORIGIN)._unsafeUnwrap();
        expect(keys.map(({ status, since, custody }) => ({ status, since, custody }))).toEqual([
            { status: "compromised", since: "2026-12-22", custody: "software" },
            { status: "active", since: "2026-12-22", custody: "kms" },
        ]);
        expect(keys.map(({ vkey }) => Buffer.from(vkey.publicKey).toString("base64url"))).toEqual([olderJwk.x, jwk.x]);
    });

    test.each([
        ["text that is not JSON", "{", ""],
        ["another format", { ...file, format: "inflexa.ai/prov/trust/v2" }, "format"],
        ["no key", { ...file, logKeys: [] }, "logKeys"],
        ["one key two times", { ...file, logKeys: [row, { ...row, status: "retired" }] }, "logKeys"],
        ["a status that is not known", { ...file, logKeys: [{ ...row, status: "suspended" }] }, "logKeys.0.status"],
        ["a custody that is not known", { ...file, logKeys: [{ ...row, custody: "paper" }] }, "logKeys.0.custody"],
        ["a date that does not exist", { ...file, logKeys: [{ ...row, since: "2026-02-30" }] }, "logKeys.0.since"],
        ["a second key that is wrong", { ...file, logKeys: [row, { ...row, publicKey: { ...olderJwk, x: `${olderJwk.x}=` } }] }, "logKeys.1.publicKey.x"],
    ])("refuses %s", (_name, value, field) => {
        const text = typeof value === "string" ? value : JSON.stringify(value);
        expect(parseTrustFile(text)._unsafeUnwrapErr()).toEqual({ type: "trust-file", field });
    });
});

describe("logKeysOf", () => {
    const trust = parseTrustFile(JSON.stringify(file))._unsafeUnwrap();

    test("one key gives one verifier key for each origin, and the origin is the key name", () => {
        const [one] = logKeysOf(trust, ORIGIN)._unsafeUnwrap();
        const [other] = logKeysOf(trust, OTHER_ORIGIN)._unsafeUnwrap();
        expect([one.vkey.name, other.vkey.name]).toEqual([ORIGIN, OTHER_ORIGIN]);
        expect(one.vkey.id).not.toBe(other.vkey.id);
        expect(one.vkey.publicKey).toEqual(other.vkey.publicKey);
    });

    test("a checkpoint opens with the keys of its origin only", async () => {
        const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
        const { x } = await crypto.subtle.exportKey("jwk", pair.publicKey);
        const logTrust = parseTrustFile(JSON.stringify({ ...file, logKeys: [{ ...row, publicKey: { ...jwk, x } }] }))._unsafeUnwrap();
        const text = formatCheckpoint({ origin: ORIGIN, size: 3, root: new Uint8Array(32), extensions: [] });
        const note = await signNote(text, [await ed25519Signer(ORIGIN, pair)]);
        const keysOf = (origin: string) =>
            logKeysOf(logTrust, origin)
                ._unsafeUnwrap()
                .map(({ vkey }) => vkey);
        expect((await openCheckpoint(note, keysOf(ORIGIN))).size).toBe(3);
        const refusal: unknown = await openCheckpoint(note, keysOf(OTHER_ORIGIN)).then(
            () => null,
            (error: unknown) => error,
        );
        expect(refusal).toMatchObject({ code: "SIGNATURE_MISSING" });
    });

    test("refuses text that is not an origin, and takes an origin of another domain", () => {
        for (const origin of ["", "inflexa.ai/prov/org/a b", "inflexa.ai/prov/org/a+b"])
            expect(logKeysOf(trust, origin)._unsafeUnwrapErr()).toEqual({ type: "origin" });
        expect(logKeysOf(trust, "logs.example.com/x")._unsafeUnwrap()[0].vkey.name).toBe("logs.example.com/x");
    });
});
