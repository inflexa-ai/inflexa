import { describe, expect, test } from "bun:test";

import { openEnvelope } from "../dsse.js";
import { publicKeySchema, trustedKey } from "../public_key.js";
import { parseTrustFile } from "../trust_file.js";
import { signStatement, type ProvStatement } from "../predicates.js";
import { makeAuthor, utf8 } from "./log_entries.js";

const jwkOf = (hex: string) => ({ kty: "OKP" as const, crv: "Ed25519" as const, x: Buffer.from(hex, "hex").toString("base64url") });

/** Each encoding of a point of small order: seven values of `y`, each with the two values of the sign bit. */
const SMALL_ORDER = [
    `${"00".repeat(31)}00`,
    `01${"00".repeat(30)}00`,
    `ec${"ff".repeat(30)}7f`,
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    `ed${"ff".repeat(30)}7f`,
    `ee${"ff".repeat(30)}7f`,
].flatMap((hex) => [hex, hex.slice(0, 62) + (Number.parseInt(hex.slice(62), 16) | 0x80).toString(16)]);

// `vectors.test.ts` shows which keys are correct. These tests show the attack, and each place that takes a key.
describe("a public key that is not permitted", () => {
    test.each(SMALL_ORDER)("small order: %s", async (hex) => {
        const jwk = jwkOf(hex);
        const message = new Uint8Array(8);
        // R is the identity point and S is 0: no private key is necessary.
        const signature = new Uint8Array(64);
        signature[0] = 1;
        const key = await crypto.subtle.importKey("jwk", jwk, "Ed25519", true, ["verify"]);
        let forged = 0;
        for (let i = 0; i < 128; i++) {
            message[0] = i;
            if (await crypto.subtle.verify("Ed25519", key, signature, message)) forged++;
        }
        expect(forged).toBeGreaterThan(0);

        expect((await trustedKey(jwk))._unsafeUnwrapErr()).toEqual({ type: "public-key" });
        const row = { publicKey: jwk, status: "active", since: "2026-12-22", custody: "kms" };
        expect(parseTrustFile(JSON.stringify({ format: "inflexa.ai/prov/trust/v1", logKeys: [row] }))._unsafeUnwrapErr()).toEqual({
            type: "trust-file",
            field: "logKeys.0.publicKey.x",
        });
        const { signer } = await makeAuthor();
        const bind: ProvStatement = { kind: "key", predicate: { action: "bind", publicKey: jwk, role: "cli" } };
        expect((await signStatement(signer, bind))._unsafeUnwrapErr()).toEqual({ type: "predicate", field: "publicKey.x" });
    });

    test("a key of the usual order passes", async () => {
        const { jwk, key, signer } = await makeAuthor();
        expect(publicKeySchema.parse(jwk)).toEqual(jwk);
        const signed = (await signStatement(signer, { kind: "key", predicate: { action: "bind", publicKey: jwk, role: "cli" } }))._unsafeUnwrap();
        expect((await openEnvelope(utf8(signed), [key])).isOk()).toBe(true);
    });
});
