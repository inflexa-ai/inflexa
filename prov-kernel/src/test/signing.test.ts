import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
    computeChainHash,
    computePayloadDigest,
    createKeypairSigner,
    importPrivateKeyJwk,
    importPublicKeyJwk,
    publicKeyFingerprint,
    signHexDigest,
    verifyHexDigest,
} from "../signing.js";

async function makeKeypair(): Promise<CryptoKeyPair> {
    return crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
}

function sha256Hex(data: Buffer): string {
    return createHash("sha256").update(data).digest("hex");
}

describe("chain hash", () => {
    test("the first link seeds with SHA-256 of the empty string", async () => {
        const json = `{"prefix":{"inflexa":"https://inflexa.ai/prov#"}}`;
        const seed = createHash("sha256").update(Buffer.alloc(0)).digest();
        const expected = sha256Hex(Buffer.concat([seed, Buffer.from(json, "utf8")]));
        expect((await computeChainHash(null, json))._unsafeUnwrap()).toBe(expected);
    });

    test("a later link chains SHA-256(prev || json)", async () => {
        const h1 = (await computeChainHash(null, `{"a":1}`))._unsafeUnwrap();
        const h2 = (await computeChainHash(h1, `{"b":2}`))._unsafeUnwrap();
        const expected = sha256Hex(Buffer.concat([Buffer.from(h1, "hex"), Buffer.from(`{"b":2}`, "utf8")]));
        expect(h2).toBe(expected);
        expect(h2).not.toBe((await computeChainHash(null, `{"b":2}`))._unsafeUnwrap());
    });
});

describe("payload digest", () => {
    test("computePayloadDigest is SHA-256 over the exact payload bytes", async () => {
        const json = `{"a":1}`;
        expect((await computePayloadDigest(json))._unsafeUnwrap()).toBe(sha256Hex(Buffer.from(json, "utf8")));
    });
});

describe("Ed25519 sign/verify", () => {
    test("a signed digest verifies with the matching public key", async () => {
        const kp = await makeKeypair();
        const digest = (await computePayloadDigest(`{"a":1}`))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, digest))._unsafeUnwrap();
        expect(signature).toMatch(/^[0-9a-f]{128}$/);
        expect((await verifyHexDigest(kp.publicKey, signature, digest))._unsafeUnwrap()).toBe(true);
    });

    test("a tampered digest or foreign signature fails verification", async () => {
        const kp = await makeKeypair();
        const digest = (await computePayloadDigest(`{"a":1}`))._unsafeUnwrap();
        const other = (await computePayloadDigest(`{"a":2}`))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, digest))._unsafeUnwrap();
        expect((await verifyHexDigest(kp.publicKey, signature, other))._unsafeUnwrap()).toBe(false);

        const foreign = await makeKeypair();
        expect((await verifyHexDigest(foreign.publicKey, signature, digest))._unsafeUnwrap()).toBe(false);
    });

    test("a JWK-imported keypair signs and verifies", async () => {
        const kp = await makeKeypair();
        const privateJwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
        const publicJwk = await crypto.subtle.exportKey("jwk", kp.publicKey);

        const privateKey = (await importPrivateKeyJwk({ ...privateJwk }))._unsafeUnwrap();
        const publicKey = (await importPublicKeyJwk({ ...publicJwk }))._unsafeUnwrap();
        const digest = (await computePayloadDigest(`{"a":1}`))._unsafeUnwrap();
        const signature = (await signHexDigest(privateKey, digest))._unsafeUnwrap();
        expect((await verifyHexDigest(publicKey, signature, digest))._unsafeUnwrap()).toBe(true);

        expect((await importPublicKeyJwk({ kty: "OKP" }))._unsafeUnwrapErr().type).toBe("crypto_failed");
    });

    test("the keypair signer binds sign and JWK export to its pair", async () => {
        const kp = await makeKeypair();
        const signer = createKeypairSigner(kp);
        const digest = (await computePayloadDigest(`{"a":1}`))._unsafeUnwrap();
        const signature = (await signer.sign(digest))._unsafeUnwrap();
        expect((await verifyHexDigest(kp.publicKey, signature, digest))._unsafeUnwrap()).toBe(true);

        const jwk = (await signer.exportPublicKeyJwk())._unsafeUnwrap();
        expect(jwk).toMatchObject({ kty: "OKP", crv: "Ed25519" });
    });
});

describe("publicKeyFingerprint", () => {
    test("matches the RFC 8037 Appendix A.3 Ed25519 JWK thumbprint vector", () => {
        // RFC 8037 Appendix A.3 base64url thumbprint: kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k
        const expectedHex = Buffer.from("kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k", "base64url").toString("hex");
        const jwk = { kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" };
        expect(publicKeyFingerprint(jwk)._unsafeUnwrap()).toBe(`sha256:${expectedHex}`);
    });

    test("ignores extra optional JWK members and matches the minimal JWK", async () => {
        const kp = await makeKeypair();
        const exported = await crypto.subtle.exportKey("jwk", kp.publicKey);
        const minimal = { kty: exported.kty, crv: exported.crv, x: exported.x };
        const enriched = { ...minimal, kid: "machine-1", use: "sig", ext: true, key_ops: ["verify"] };

        const fpMinimal = publicKeyFingerprint(minimal)._unsafeUnwrap();
        const fpEnriched = publicKeyFingerprint(enriched)._unsafeUnwrap();
        expect(fpMinimal).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(fpEnriched).toBe(fpMinimal);
    });

    test("rejects non-Ed25519 keys, wrong-length x, padding, and non-canonical trailing bits", () => {
        expect(publicKeyFingerprint({ kty: "EC", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" })._unsafeUnwrapErr().type).toBe(
            "keypair_corrupt",
        );
        expect(publicKeyFingerprint({ kty: "OKP", crv: "X25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" })._unsafeUnwrapErr().type).toBe(
            "keypair_corrupt",
        );
        // Too short (< 32 bytes)
        expect(publicKeyFingerprint({ kty: "OKP", crv: "Ed25519", x: "AAAA" })._unsafeUnwrapErr().type).toBe("keypair_corrupt");
        // Padded base64url rejected
        expect(publicKeyFingerprint({ kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo=" })._unsafeUnwrapErr().type).toBe(
            "keypair_corrupt",
        );
        // Non-canonical trailing bits: last char 'o' (40, low 2 bits 00) flipped to 'p' (41, low 2 bits 01)
        expect(publicKeyFingerprint({ kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURp" })._unsafeUnwrapErr().type).toBe(
            "keypair_corrupt",
        );
        // Private key parameter `d` is rejected on public JWK inputs.
        expect(
            publicKeyFingerprint({
                kty: "OKP",
                crv: "Ed25519",
                x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
                d: "nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A",
            })._unsafeUnwrapErr().type,
        ).toBe("keypair_corrupt");
    });

    test("strict hex decoding rejects odd-length, empty, and non-hex strings; importPublicKeyJwk rejects private d", async () => {
        const kp = await makeKeypair();
        const validDigest = (await computePayloadDigest(`{"a":1}`))._unsafeUnwrap();
        const validSig = (await signHexDigest(kp.privateKey, validDigest))._unsafeUnwrap();

        // Odd-length, non-hex, and empty prevChainHash fail cleanly instead of truncating or coercing NaN -> 0x00.
        expect((await computeChainHash("abc", `{"a":1}`))._unsafeUnwrapErr().type).toBe("crypto_failed");
        expect((await computeChainHash("zz".repeat(32), `{"a":1}`))._unsafeUnwrapErr().type).toBe("crypto_failed");
        expect((await computeChainHash("", `{"a":1}`))._unsafeUnwrapErr().type).toBe("crypto_failed");

        expect((await signHexDigest(kp.privateKey, "abc"))._unsafeUnwrapErr().type).toBe("crypto_failed");
        expect((await signHexDigest(kp.privateKey, "zz".repeat(32)))._unsafeUnwrapErr().type).toBe("crypto_failed");

        expect((await verifyHexDigest(kp.publicKey, "abc", validDigest))._unsafeUnwrapErr().type).toBe("crypto_failed");
        expect((await verifyHexDigest(kp.publicKey, "zz".repeat(64), validDigest))._unsafeUnwrapErr().type).toBe("crypto_failed");
        expect((await verifyHexDigest(kp.publicKey, validSig, "zz".repeat(32)))._unsafeUnwrapErr().type).toBe("crypto_failed");

        const privJwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
        expect((await importPublicKeyJwk({ ...privJwk }))._unsafeUnwrapErr().type).toBe("crypto_failed");
    });
});
