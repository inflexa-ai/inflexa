import { describe, expect, test } from "bun:test";
import { computeChainHash, computePayloadDigest, createKeypairSigner, publicKeyFingerprint, signHexDigest } from "../signing.js";
import type { ProvChainLink } from "../types.js";
import {
    buildAttestation,
    formatVerifyResult,
    attestationSchema,
    verifyPayload,
    verifyProvenance,
    verifyProvenanceChain,
    verifyAttestation,
} from "../verify.js";

async function makeKeypair(): Promise<CryptoKeyPair> {
    return crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
}

const provJson = `{"prefix":{"inflexa":"https://inflexa.ai/prov#"}}`;

describe("verifyProvenance", () => {
    test("a correct chain link with a matching signature is valid", async () => {
        const kp = await makeKeypair();
        const chainHash = (await computeChainHash(null, provJson))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, chainHash))._unsafeUnwrap();
        expect(await verifyProvenance(provJson, null, chainHash, signature, kp.publicKey)).toEqual({ status: "valid" });
    });

    test("a wrong prev chain hash reads tampered", async () => {
        const kp = await makeKeypair();
        const chainHash = (await computeChainHash(null, provJson))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, chainHash))._unsafeUnwrap();
        expect(await verifyProvenance(provJson, "ab".repeat(32), chainHash, signature, kp.publicKey)).toMatchObject({ status: "tampered" });
    });

    test("a signature over a different digest reads tampered", async () => {
        const kp = await makeKeypair();
        const chainHash = (await computeChainHash(null, provJson))._unsafeUnwrap();
        const wrongSignature = (await signHexDigest(kp.privateKey, (await computePayloadDigest("other"))._unsafeUnwrap()))._unsafeUnwrap();
        expect(await verifyProvenance(provJson, null, chainHash, wrongSignature, kp.publicKey)).toMatchObject({ status: "tampered" });
    });

    test("the guard statuses: empty, unsigned, no-key", async () => {
        const kp = await makeKeypair();
        expect(await verifyProvenance(null, null, null, null, null)).toEqual({ status: "empty" });
        expect(await verifyProvenance(provJson, null, null, null, kp.publicKey)).toEqual({ status: "unsigned" });
        expect(await verifyProvenance(provJson, null, "ab".repeat(32), "cd".repeat(64), null)).toEqual({ status: "no-key" });
    });
});

describe("attestation", () => {
    test("buildAttestation output parses under attestationSchema and verifies", async () => {
        const kp = await makeKeypair();
        const signer = createKeypairSigner(kp);

        const attestationResult = await buildAttestation(signer, provJson);
        expect(attestationResult.isOk()).toBe(true);
        const attestation = attestationSchema.parse(attestationResult._unsafeUnwrap());
        expect(attestation.payloadDigest).toBe((await computePayloadDigest(provJson))._unsafeUnwrap());
        expect(await verifyAttestation(provJson, attestation)).toEqual({ status: "valid" });
    });

    test("a kid rides the attestation and does not affect verification", async () => {
        const kp = await makeKeypair();
        const attestation = (await buildAttestation(createKeypairSigner(kp), provJson, { kid: "signer-1" }))._unsafeUnwrap();
        expect(attestationSchema.parse(attestation).kid).toBe("signer-1");
        expect(await verifyAttestation(provJson, attestation)).toEqual({ status: "valid" });
    });

    test("a missing kid leaves the key off the attestation", async () => {
        const kp = await makeKeypair();
        const attestation = (await buildAttestation(createKeypairSigner(kp), provJson))._unsafeUnwrap();
        expect("kid" in attestation).toBe(false);
        expect(JSON.parse(JSON.stringify(attestation))).not.toHaveProperty("kid");
        expect(await verifyAttestation(provJson, attestation)).toEqual({ status: "valid" });
    });

    test("a modified payload reads tampered", async () => {
        const kp = await makeKeypair();
        const attestation = (await buildAttestation(createKeypairSigner(kp), provJson))._unsafeUnwrap();
        expect(await verifyAttestation(`${provJson} `, attestation)).toMatchObject({ status: "tampered" });
    });

    test("a structurally valid but cryptographically wrong key reads invalid-key", async () => {
        const kp = await makeKeypair();
        const attestation = (await buildAttestation(createKeypairSigner(kp), provJson))._unsafeUnwrap();
        const corrupt = attestationSchema.parse({ ...attestation, publicKey: { kty: "OKP", crv: "Ed25519", x: "AAAA" } });
        expect(await verifyAttestation(provJson, corrupt)).toEqual({ status: "invalid-key" });
    });

    test("a JWK that is not an Ed25519 OKP key fails the schema; further JWK members parse", async () => {
        const kp = await makeKeypair();
        const attestation = (await buildAttestation(createKeypairSigner(kp), provJson))._unsafeUnwrap();
        expect(attestationSchema.safeParse({ ...attestation, publicKey: { kty: "EC" } }).success).toBe(false);
        expect(attestationSchema.safeParse({ ...attestation, publicKey: { kty: "OKP", crv: "X25519", x: "ab" } }).success).toBe(false);
        expect(attestationSchema.safeParse({ ...attestation, publicKey: { kty: "OKP", crv: "Ed25519" } }).success).toBe(false);
        const parsed = attestationSchema.parse({ ...attestation, publicKey: { ...attestation.publicKey, use: "sig", kid: "signer-1" } });
        expect(parsed.publicKey.kid).toBe("signer-1");

        // Reject private parameter `d`, uppercase hex, odd-length hex, and non-hex fields in attestationSchema.
        expect(
            attestationSchema.safeParse({
                ...attestation,
                publicKey: { ...attestation.publicKey, d: "nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A" },
            }).success,
        ).toBe(false);
        expect(attestationSchema.safeParse({ ...attestation, payloadDigest: attestation.payloadDigest.toUpperCase() }).success).toBe(false);
        expect(attestationSchema.safeParse({ ...attestation, signature: attestation.signature.toUpperCase() }).success).toBe(false);
        expect(attestationSchema.safeParse({ ...attestation, payloadDigest: "zz".repeat(32) }).success).toBe(false);
        expect(attestationSchema.safeParse({ ...attestation, signature: attestation.signature.slice(0, -1) }).success).toBe(false);
    });

    test("verifyAttestation enforces canonical publicKeyFingerprint even when trustedFingerprints is omitted", async () => {
        const kp = await makeKeypair();
        const attestation = (await buildAttestation(createKeypairSigner(kp), provJson))._unsafeUnwrap();
        // Flip the final character of x to set a non-canonical trailing padding bit (RFC 4648).
        const x = attestation.publicKey.x;
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        const lastIdx = alphabet.indexOf(x[x.length - 1]);
        const nonCanonicalX = `${x.slice(0, -1)}${alphabet[lastIdx | 1]}`;
        expect(nonCanonicalX).not.toBe(x);

        const nonCanonicalAtt = { ...attestation, publicKey: { ...attestation.publicKey, x: nonCanonicalX } };
        expect(await verifyAttestation(provJson, nonCanonicalAtt)).toEqual({ status: "invalid-key" });

        const withPrivateD = {
            ...attestation,
            publicKey: { ...attestation.publicKey, d: "nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A" },
        };
        expect(await verifyAttestation(provJson, withPrivateD)).toEqual({ status: "invalid-key" });
    });

    test("verifyPayload and verifyProvenance reject malformed or uppercase hex as tampered", async () => {
        const kp = await makeKeypair();
        const digest = (await computePayloadDigest(provJson))._unsafeUnwrap();
        const sig = (await signHexDigest(kp.privateKey, digest))._unsafeUnwrap();
        const chainHash = (await computeChainHash(null, provJson))._unsafeUnwrap();
        const chainSig = (await signHexDigest(kp.privateKey, chainHash))._unsafeUnwrap();

        expect((await verifyPayload(provJson, digest.toUpperCase(), sig, kp.publicKey)).status).toBe("tampered");
        expect((await verifyPayload(provJson, digest, sig.toUpperCase(), kp.publicKey)).status).toBe("tampered");
        expect((await verifyPayload(provJson, digest, "zz".repeat(64), kp.publicKey)).status).toBe("tampered");
        expect((await verifyPayload(provJson, digest, sig.slice(0, -1), kp.publicKey)).status).toBe("tampered");

        expect((await verifyProvenance(provJson, null, chainHash.toUpperCase(), chainSig, kp.publicKey)).status).toBe("tampered");
        expect((await verifyProvenance(provJson, null, chainHash, chainSig.toUpperCase(), kp.publicKey)).status).toBe("tampered");
        expect((await verifyProvenance(provJson, "AB".repeat(32), chainHash, chainSig, kp.publicKey)).status).toBe("tampered");
        expect((await verifyProvenance(provJson, null, chainHash, "zz".repeat(64), kp.publicKey)).status).toBe("tampered");
    });
});

describe("formatVerifyResult", () => {
    test("every status renders a line", () => {
        expect(formatVerifyResult({ status: "valid" })).toContain("verified");
        expect(formatVerifyResult({ status: "tampered", detail: "x" })).toContain("x");
        expect(formatVerifyResult({ status: "unsigned" })).toContain("unsigned");
        expect(formatVerifyResult({ status: "untrusted-key", actualFingerprint: "sha256:aa", detail: "not pinned" })).toContain("sha256:aa");
        expect(formatVerifyResult({ status: "incomplete", droppedCount: 2, detail: "builder failed" })).toContain("2 dropped events");
    });
});

describe("pinned verifyAttestation", () => {
    test("Pinned attestation accepts a trusted key and rejects an unpinned valid keypair", async () => {
        const keyA = await makeKeypair();
        const keyB = await makeKeypair();
        const jwkA = (await createKeypairSigner(keyA).exportPublicKeyJwk())._unsafeUnwrap();
        const jwkB = (await createKeypairSigner(keyB).exportPublicKeyJwk())._unsafeUnwrap();
        expect(jwkA).not.toBeNull();
        expect(jwkB).not.toBeNull();
        if (jwkA === null || jwkB === null) return;
        const fpA = publicKeyFingerprint(jwkA)._unsafeUnwrap();
        const fpB = publicKeyFingerprint(jwkB)._unsafeUnwrap();

        const attA = (await buildAttestation(createKeypairSigner(keyA), provJson))._unsafeUnwrap();
        const attB = (await buildAttestation(createKeypairSigner(keyB), provJson))._unsafeUnwrap();

        expect(await verifyAttestation(provJson, attA, { trustedFingerprints: [fpA] })).toEqual({ status: "valid" });
        expect(await verifyAttestation(provJson, attB, { trustedFingerprints: [fpA] })).toMatchObject({
            status: "untrusted-key",
            actualFingerprint: fpB,
        });
        expect(await verifyAttestation(provJson, attB, { trustedFingerprints: [] })).toMatchObject({
            status: "untrusted-key",
            actualFingerprint: fpB,
        });
    });

    test("Cryptographic tampering takes precedence over untrusted origin", async () => {
        const keyA = await makeKeypair();
        const keyB = await makeKeypair();
        const jwkA = (await createKeypairSigner(keyA).exportPublicKeyJwk())._unsafeUnwrap();
        expect(jwkA).not.toBeNull();
        if (jwkA === null) return;
        const fpA = publicKeyFingerprint(jwkA)._unsafeUnwrap();
        const attB = (await buildAttestation(createKeypairSigner(keyB), provJson))._unsafeUnwrap();

        expect(await verifyAttestation(`${provJson} tampered`, attB, { trustedFingerprints: [fpA] })).toMatchObject({
            status: "tampered",
        });

        // Tampered signature with an untrusted key must also report tampered before untrusted-key.
        const badSig = { ...attB, signature: `${attB.signature.slice(0, -2)}${attB.signature.endsWith("00") ? "ff" : "00"}` };
        expect(await verifyAttestation(provJson, badSig, { trustedFingerprints: [fpA] })).toMatchObject({
            status: "tampered",
        });
    });
});

describe("verifyProvenanceChain", () => {
    async function buildChain(kp: CryptoKeyPair, payloads: string[]): Promise<ProvChainLink[]> {
        const links: ProvChainLink[] = [];
        let prev: string | null = null;
        for (let i = 0; i < payloads.length; i++) {
            const payloadJson = payloads[i];
            const chainHash: string = (await computeChainHash(prev, payloadJson))._unsafeUnwrap();
            const signature = (await signHexDigest(kp.privateKey, chainHash))._unsafeUnwrap();
            links.push({ seq: i + 1, payloadKind: "delta", payloadJson, prevChainHash: prev, chainHash, signature });
            prev = chainHash;
        }
        return links;
    }

    test("Multi-link chain verifies end to end", async () => {
        const kp = await makeKeypair();
        const links = await buildChain(kp, [`{"n":1}`, `{"n":2}`, `{"n":3}`]);
        expect(await verifyProvenanceChain(links, kp.publicKey)).toEqual({ status: "valid" });
    });

    test("empty and no-key guard statuses", async () => {
        const kp = await makeKeypair();
        const links = await buildChain(kp, [`{"n":1}`]);
        expect(await verifyProvenanceChain([], kp.publicKey)).toEqual({ status: "empty" });
        expect(await verifyProvenanceChain(links, null)).toEqual({ status: "no-key" });
    });

    test("Tampered, deleted, or swapped middle link is detected", async () => {
        const kp = await makeKeypair();
        const links = await buildChain(kp, [`{"n":1}`, `{"n":2}`, `{"n":3}`]);
        const [first, , third] = links;

        // Tampered payload at seq 2
        const tamperedPayload = links.map((l) => (l.seq === 2 ? { ...l, payloadJson: `{"n":999}` } : l));
        const resPayload = await verifyProvenanceChain(tamperedPayload, kp.publicKey);
        expect(resPayload.status).toBe("tampered");
        if (resPayload.status === "tampered") expect(resPayload.detail).toContain("seq 2");

        // Deleted middle link (seq jumps 1 -> 3)
        const gapLinks = [first, third];
        const resGap = await verifyProvenanceChain(gapLinks, kp.publicKey);
        expect(resGap.status).toBe("tampered");
        if (resGap.status === "tampered") expect(resGap.detail).toContain("seq 3");

        // Discontinuous prevChainHash at seq 2
        const forked = links.map((l) => (l.seq === 2 ? { ...l, prevChainHash: "00".repeat(32) } : l));
        const resFork = await verifyProvenanceChain(forked, kp.publicKey);
        expect(resFork.status).toBe("tampered");
        if (resFork.status === "tampered") expect(resFork.detail).toContain("seq 2");

        // Genesis delta link with non-null prevChainHash
        const badGenesis = [{ ...first, prevChainHash: "ab".repeat(32) }];
        expect((await verifyProvenanceChain(badGenesis, kp.publicKey)).status).toBe("tampered");

        // Legacy snapshot at seq 1 with non-null historical prevChainHash is permitted
        const legacyPrev = "ab".repeat(32);
        const legacyHash = (await computeChainHash(legacyPrev, `{"legacy":true}`))._unsafeUnwrap();
        const legacySig = (await signHexDigest(kp.privateKey, legacyHash))._unsafeUnwrap();
        const legacyLink: ProvChainLink = {
            seq: 1,
            payloadKind: "legacy_snapshot",
            payloadJson: `{"legacy":true}`,
            prevChainHash: legacyPrev,
            chainHash: legacyHash,
            signature: legacySig,
        };
        const deltaHash = (await computeChainHash(legacyHash, `{"delta":2}`))._unsafeUnwrap();
        const deltaSig = (await signHexDigest(kp.privateKey, deltaHash))._unsafeUnwrap();
        const deltaLink: ProvChainLink = {
            seq: 2,
            payloadKind: "delta",
            payloadJson: `{"delta":2}`,
            prevChainHash: legacyHash,
            chainHash: deltaHash,
            signature: deltaSig,
        };
        expect(await verifyProvenanceChain([legacyLink, deltaLink], kp.publicKey)).toEqual({ status: "valid" });
    });

    test("External monotonic anchor detects rollback and fork without false positives", async () => {
        const kp = await makeKeypair();
        const links = await buildChain(kp, [`{"n":1}`, `{"n":2}`, `{"n":3}`]);
        const second = links[1];
        const anchor = { seq: 2, chainHash: second.chainHash };

        // DB leading anchor after crash between commit and anchor write is valid.
        expect(await verifyProvenanceChain(links, kp.publicKey, { anchor })).toEqual({ status: "valid" });
        // Exact match is valid.
        expect(await verifyProvenanceChain(links.slice(0, 2), kp.publicKey, { anchor })).toEqual({ status: "valid" });
        // Rollback to seq 1 is tampered.
        expect((await verifyProvenanceChain(links.slice(0, 1), kp.publicKey, { anchor })).status).toBe("tampered");
        // Complete wipe (empty chain) with existing anchor is tampered.
        expect((await verifyProvenanceChain([], kp.publicKey, { anchor })).status).toBe("tampered");
        // Fork at seq 2 is tampered.
        const forked = await buildChain(kp, [`{"n":1}`, `{"n":200}`, `{"n":3}`]);
        expect((await verifyProvenanceChain(forked, kp.publicKey, { anchor })).status).toBe("tampered");

        // Partial rollback, fork, or structural tampering must STILL report tampered (never no-key) when publicKey is null.
        expect((await verifyProvenanceChain(links.slice(0, 1), null, { anchor })).status).toBe("tampered");
        expect((await verifyProvenanceChain(forked, null, { anchor })).status).toBe("tampered");
        const tamperedHash = links.map((l) => (l.seq === 2 ? { ...l, payloadJson: `{"n":999}` } : l));
        expect((await verifyProvenanceChain(tamperedHash, null)).status).toBe("tampered");
        expect(await verifyProvenanceChain(links, null, { anchor })).toEqual({ status: "no-key" });
    });

    test("rejects legacy_snapshot after seq 1, bad signature over valid hash, malformed hex, and invalid anchor seq", async () => {
        const kp = await makeKeypair();
        const links = await buildChain(kp, [`{"n":1}`, `{"n":2}`]);

        // legacy_snapshot at seq 2
        const badKind = links.map((l) => (l.seq === 2 ? { ...l, payloadKind: "legacy_snapshot" as const } : l));
        expect((await verifyProvenanceChain(badKind, kp.publicKey)).status).toBe("tampered");

        // Bad signature over valid chainHash
        const badSig = links.map((l) => (l.seq === 2 ? { ...l, signature: `${l.signature.slice(0, -2)}${l.signature.endsWith("00") ? "ff" : "00"}` } : l));
        expect((await verifyProvenanceChain(badSig, kp.publicKey)).status).toBe("tampered");

        // Malformed or uppercase hex on prevChainHash, chainHash, signature, and anchor.chainHash
        expect(
            (
                await verifyProvenanceChain(
                    links.map((l) => (l.seq === 2 ? { ...l, prevChainHash: "not-hex" } : l)),
                    kp.publicKey,
                )
            ).status,
        ).toBe("tampered");
        expect(
            (
                await verifyProvenanceChain(
                    links.map((l) => (l.seq === 1 ? { ...l, chainHash: "short" } : l)),
                    kp.publicKey,
                )
            ).status,
        ).toBe("tampered");
        expect(
            (
                await verifyProvenanceChain(
                    links.map((l) => (l.seq === 1 ? { ...l, signature: "zz".repeat(64) } : l)),
                    kp.publicKey,
                )
            ).status,
        ).toBe("tampered");
        expect(
            (
                await verifyProvenanceChain(
                    links.map((l) => (l.seq === 1 ? { ...l, chainHash: l.chainHash.toUpperCase() } : l)),
                    kp.publicKey,
                )
            ).status,
        ).toBe("tampered");
        expect(
            (
                await verifyProvenanceChain(
                    links.map((l) => (l.seq === 1 ? { ...l, signature: l.signature.toUpperCase() } : l)),
                    kp.publicKey,
                )
            ).status,
        ).toBe("tampered");

        // Invalid anchor seq <= 0, non-integer, or malformed anchor.chainHash
        expect((await verifyProvenanceChain(links, kp.publicKey, { anchor: { seq: 0, chainHash: "00".repeat(32) } })).status).toBe("verify-error");
        expect((await verifyProvenanceChain(links, kp.publicKey, { anchor: { seq: -1, chainHash: "00".repeat(32) } })).status).toBe("verify-error");
        expect((await verifyProvenanceChain(links, kp.publicKey, { anchor: { seq: 1.5, chainHash: "00".repeat(32) } })).status).toBe("verify-error");
        expect((await verifyProvenanceChain(links, kp.publicKey, { anchor: { seq: 1, chainHash: "GG".repeat(32) } })).status).toBe("verify-error");
        expect((await verifyProvenanceChain(links, kp.publicKey, { anchor: { seq: 1, chainHash: "AA".repeat(32) } })).status).toBe("verify-error");
    });
});
