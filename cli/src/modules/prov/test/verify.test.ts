import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUIDv7 } from "bun";

import {
    computeChainHash,
    computePayloadDigest,
    deidentifyProvDocument,
    publicKeyFingerprint,
    signHexDigest,
    verifyPayload,
    verifyProvenance,
} from "@inflexa-ai/prov-kernel";
import { z } from "zod";

import { db } from "../../../db/primary.ts";
import { getProvenanceAnchorCheckSnapshot } from "../../../db/primary_query.ts";
import { appendPendingProvenanceEvent, commitProvenanceChainLink, insertAnchor, insertProvenanceDrop } from "../../../db/primary_mutation.ts";
import { asStr256 } from "../../../lib/types.ts";
import { present } from "../../../lib/present.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { isLowerHex } from "../../../test_support/text_shapes.ts";
import type { Analysis } from "../../../types/analysis.ts";
import { recordChainHeadAnchor, resetChainHeadsForTests } from "../head_anchor.ts";
import { runProvKeyLs, runProvKeyRm, runProvKeyShow, runProvKeyTrust } from "../key_commands.ts";
import { loadOrGenerateKeypair, resetSigningForTests } from "../signing.ts";
import { addTrustedKey, describeTrustedKeyError, loadLocalKeyIdentity, loadTrustedKeys, removeTrustedKey, resetTrustedKeysForTests } from "../trust.ts";
import { runCliAsync } from "../../../test_support/cli.ts";
import { runAuditPhi, runVerifyFile, verifyAnalysisIntegrity } from "../verify.ts";
import { verifyExportFile } from "../verify_file.ts";

let tempDir: string | null = null;

function useTempKeyDir(): string {
    const dir = join(tmpdir(), `prov-verify-test-${randomUUIDv7()}`);
    mkdirSync(dir, { recursive: true });
    resetSigningForTests(join(dir, "prov_key.json"));
    resetTrustedKeysForTests(join(dir, "prov_trusted_keys.json"));
    resetChainHeadsForTests(join(dir, "prov_chain_heads.json"));
    tempDir = dir;
    return dir;
}

afterEach(() => {
    resetSigningForTests(null);
    resetTrustedKeysForTests(null);
    resetChainHeadsForTests(null);
    if (tempDir) {
        rmSync(tempDir, { recursive: true, force: true });
        tempDir = null;
    }
});

describe("verifyProvenance (DB-path, chain hash verification)", () => {
    test("empty: null provenance → status empty", async () => {
        const result = await verifyProvenance(null, null, null, null, null);
        expect(result.status).toBe("empty");
    });

    test("unsigned: provenance present but no chain hash or signature", async () => {
        const result = await verifyProvenance('{"some":"prov"}', null, null, null, null);
        expect(result.status).toBe("unsigned");
    });

    test("no-key: signature exists but no public key provided", async () => {
        const result = await verifyProvenance('{"some":"prov"}', null, "abcd".repeat(16), "ef01".repeat(32), null);
        expect(result.status).toBe("no-key");
    });

    test("valid: correct chain hash and signature (first flush, prevChainHash = null)", async () => {
        useTempKeyDir();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();

        const provJson = '{"entity":{"inflexa:analysis-a1":{}}}';
        const chainHash = (await computeChainHash(null, provJson))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, chainHash))._unsafeUnwrap();

        const result = await verifyProvenance(provJson, null, chainHash, signature, kp.publicKey);
        expect(result.status).toBe("valid");
    });

    test("valid: correct chain hash and signature (second flush, prevChainHash set)", async () => {
        useTempKeyDir();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();

        const firstJson = '{"entity":{"inflexa:analysis-a1":{}}}';
        const firstHash = (await computeChainHash(null, firstJson))._unsafeUnwrap();

        const secondJson = '{"entity":{"inflexa:analysis-a1":{"extra":true}}}';
        const secondHash = (await computeChainHash(firstHash, secondJson))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, secondHash))._unsafeUnwrap();

        const result = await verifyProvenance(secondJson, firstHash, secondHash, signature, kp.publicKey);
        expect(result.status).toBe("valid");
    });

    test("tampered: modified PROV-JSON produces chain hash mismatch", async () => {
        useTempKeyDir();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();

        const originalJson = '{"entity":{"inflexa:analysis-a1":{}}}';
        const chainHash = (await computeChainHash(null, originalJson))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, chainHash))._unsafeUnwrap();

        const tamperedJson = '{"entity":{"inflexa:analysis-a1":{"tampered":true}}}';
        const result = await verifyProvenance(tamperedJson, null, chainHash, signature, kp.publicKey);
        expect(result.status).toBe("tampered");
        expect(result.status === "tampered" && result.detail).toContain("chain hash mismatch");
    });

    test("tampered: modified signature fails Ed25519 verification", async () => {
        useTempKeyDir();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();

        const provJson = '{"entity":{"inflexa:analysis-a1":{}}}';
        const chainHash = (await computeChainHash(null, provJson))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, chainHash))._unsafeUnwrap();
        const flipped = signature.slice(0, -2) + (signature.slice(-2) === "00" ? "01" : "00");

        const result = await verifyProvenance(provJson, null, chainHash, flipped, kp.publicKey);
        expect(result.status).toBe("tampered");
        expect(result.status === "tampered" && result.detail).toContain("signature verification failed");
    });
});

describe("verifyPayload (file-path, simple content digest)", () => {
    test("valid: correct digest and signature", async () => {
        useTempKeyDir();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();

        const provJson = '{"entity":{"inflexa:analysis-a1":{}}}';
        const digest = (await computePayloadDigest(provJson))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, digest))._unsafeUnwrap();

        const result = await verifyPayload(provJson, digest, signature, kp.publicKey);
        expect(result.status).toBe("valid");
    });

    test("tampered: modified file produces digest mismatch", async () => {
        useTempKeyDir();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();

        const originalJson = '{"entity":{"inflexa:analysis-a1":{}}}';
        const digest = (await computePayloadDigest(originalJson))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, digest))._unsafeUnwrap();

        const tamperedJson = '{"entity":{"inflexa:analysis-a1":{"tampered":true}}}';
        const result = await verifyPayload(tamperedJson, digest, signature, kp.publicKey);
        expect(result.status).toBe("tampered");
        expect(result.status === "tampered" && result.detail).toContain("payload digest mismatch");
    });
});

/**
 * Run `fn` with console.log captured into a string. Restores console.log and process.exitCode
 * on exit (even if `fn` throws), so one test's side effects don't leak into the next.
 */
async function captureConsole(fn: () => Promise<void>): Promise<{ output: string; exitCode: typeof process.exitCode }> {
    const origLog = console.log;
    const origExitCode = process.exitCode;
    let output = "";
    console.log = (msg: string) => {
        output += `${msg}\n`;
    };
    try {
        await fn();
        return { output, exitCode: process.exitCode };
    } finally {
        console.log = origLog;
        // Bun ignores an `undefined` assignment to process.exitCode (Node treats it as a reset), so a
        // captured failure code must be cleared with an explicit 0 — otherwise it leaks out of this
        // helper and fails the whole single-process `bun test` run despite 0 failing tests.
        process.exitCode = origExitCode ?? 0;
    }
}

async function writeSignedProvFileWithKeypair(
    dir: string,
    fileName: string,
    kp: { publicKey: CryptoKey; privateKey: CryptoKey },
    provJson = '{"entity":{"inflexa:analysis-file-test":{}}}',
): Promise<{ provPath: string; sigPath: string; fingerprint: string; publicKey: Record<string, unknown> }> {
    const digest = (await computePayloadDigest(provJson))._unsafeUnwrap();
    const signature = (await signHexDigest(kp.privateKey, digest))._unsafeUnwrap();
    const publicKey = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)) };
    const fingerprint = publicKeyFingerprint(publicKey)._unsafeUnwrap();

    const provPath = join(dir, fileName);
    const sigPath = `${provPath}.sig.json`;
    writeFileSync(provPath, provJson);
    writeFileSync(
        sigPath,
        JSON.stringify(
            {
                payloadType: "application/json; profile=prov-json",
                payloadDigestAlgorithm: "SHA-256",
                payloadDigest: digest,
                payloadDigestMethod: "verbatim",
                signatureAlgorithm: "Ed25519",
                signature,
                publicKey,
            },
            null,
            2,
        ),
    );
    return { provPath, sigPath, fingerprint, publicKey };
}

describe("runVerifyFile & origin key pinning (R5)", () => {
    test("valid: file signed by this machine's local key verifies with zero setup", async () => {
        const dir = useTempKeyDir();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const { provPath } = await writeSignedProvFileWithKeypair(dir, "provenance.json", kp);

        const { output, exitCode } = await captureConsole(() => runVerifyFile(provPath));
        expect(output).toContain("verified");
        expect(exitCode ?? 0).toBe(0);
    });

    test("swapped-pair attack signed by an unpinned key fails closed with untrusted-key and exit 1", async () => {
        const dir = useTempKeyDir();
        // Local machine has its own key, while an attacker signs a forged file+sig pair with a fresh keypair.
        (await loadOrGenerateKeypair())._unsafeUnwrap();
        const attackerKp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
        const { provPath, sigPath, fingerprint } = await writeSignedProvFileWithKeypair(dir, "forged.json", attackerKp);

        const { output, exitCode } = await captureConsole(() => runVerifyFile(provPath));
        expect(exitCode).toBe(1);
        expect(output).toContain("not trusted");
        expect(output).toContain(fingerprint);
        expect(output).toContain(`inflexa prov key trust <name> ${fingerprint}`);
        expect(output).toContain("--allow-untrusted");

        // Explicit --allow-untrusted opts into cryptographic integrity-only check.
        const untrustedAllowed = await captureConsole(() => runVerifyFile(provPath, { allowUntrusted: true }));
        expect(untrustedAllowed.exitCode ?? 0).toBe(0);
        expect(untrustedAllowed.output).toContain("verified");

        // Explicit --key accepts bare fingerprint or .sig.json, and rejects a mismatched key even if it is the local key.
        const pinnedFp = await captureConsole(() => runVerifyFile(provPath, { key: fingerprint }));
        expect(pinnedFp.exitCode ?? 0).toBe(0);

        const pinnedSig = await captureConsole(() => runVerifyFile(provPath, { key: sigPath }));
        expect(pinnedSig.exitCode ?? 0).toBe(0);

        const localMismatch = await captureConsole(() => runVerifyFile(provPath, { key: join(dir, "prov_key.json") }));
        expect(localMismatch.exitCode).toBe(1);
        expect(localMismatch.output).toContain("not trusted");
    });

    test("tampered payload signed by an untrusted key still reports tampered (not untrusted-key)", async () => {
        const dir = useTempKeyDir();
        const otherKp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
        const { provPath } = await writeSignedProvFileWithKeypair(dir, "tampered-untrusted.json", otherKp);
        writeFileSync(provPath, '{"entity":{"inflexa:analysis-file-test":{"tampered":true}}}');

        const result = await verifyExportFile(provPath);
        expect(result?.status).toBe("tampered");

        const { output, exitCode } = await captureConsole(() => runVerifyFile(provPath));
        expect(exitCode).toBe(1);
        expect(output).toContain("FAILED");
    });

    test("corrupt prov_trusted_keys.json fails closed with verify-error and exit 1", async () => {
        const dir = useTempKeyDir();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const { provPath } = await writeSignedProvFileWithKeypair(dir, "local.json", kp);
        writeFileSync(join(dir, "prov_trusted_keys.json"), "{broken keyring", { mode: 0o600 });

        const result = await verifyExportFile(provPath);
        expect(result?.status).toBe("verify-error");
        expect(result?.status === "verify-error" && result.detail).toContain("corrupt");

        const { exitCode } = await captureConsole(() => runVerifyFile(provPath));
        expect(exitCode).toBe(1);
    });

    test("prov key show/trust/ls/rm manage pinned keys and strip private fields from prov_key.json", async () => {
        const dir = useTempKeyDir();

        // `prov key show --json` generates local key on first use and prints consistent minimal { kty, crv, x } on first and second runs (F13).
        const shown = await captureConsole(() => runProvKeyShow({ json: true }));
        const shownObj = parsedJson(
            shown.output,
            z.object({ fingerprint: z.string(), publicKey: z.object({ kty: z.literal("OKP"), crv: z.literal("Ed25519"), x: z.string() }).strict() }),
        );
        expect(shownObj.fingerprint.startsWith("sha256:")).toBe(true);
        expect(isLowerHex(shownObj.fingerprint.slice("sha256:".length), 64)).toBe(true);
        expect("d" in shownObj.publicKey).toBe(false);

        const shownAgain = await captureConsole(() => runProvKeyShow({ json: true }));
        expect(shownAgain.output).toBe(shown.output);

        // Pin collaborator 1 from a keypair file (private `d` must be stripped) and collaborator 2 by bare fingerprint.
        const collab1Kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
        const collab1KeyFile = join(dir, "collab1_prov_key.json");
        writeFileSync(
            collab1KeyFile,
            JSON.stringify({
                publicKey: await crypto.subtle.exportKey("jwk", collab1Kp.publicKey),
                privateKey: await crypto.subtle.exportKey("jwk", collab1Kp.privateKey),
            }),
        );
        const { provPath, fingerprint: collab1Fp } = await writeSignedProvFileWithKeypair(dir, "collab1.json", collab1Kp);

        const trust1 = await captureConsole(() => runProvKeyTrust("collab-1", collab1KeyFile));
        expect(trust1.output).toContain(collab1Fp);
        // Keyring file is created with mode 0600 (F19).
        expect(statSync(join(dir, "prov_trusted_keys.json")).mode & 0o777).toBe(0o600);

        const collab2Fp = `sha256:${"ab".repeat(32)}`;
        const trust2 = await captureConsole(() => runProvKeyTrust("collab-2", collab2Fp));
        expect(trust2.output).toContain(collab2Fp);

        // Stored keyring holds minimal publicKey (no `d`) for collab-1 and null publicKey for bare-fingerprint collab-2.
        const keyring = loadTrustedKeys()._unsafeUnwrap();
        expect(keyring.keys).toHaveLength(2);
        const entry1 = present(keyring.keys.find((k) => k.name === "collab-1"));
        expect(entry1.publicKey).not.toBeNull();
        expect(entry1.publicKey !== null && "d" in entry1.publicKey).toBe(false);
        const entry2 = present(keyring.keys.find((k) => k.name === "collab-2"));
        expect(entry2.publicKey).toBeNull();

        // Now bare runVerifyFile accepts collab-1's signed export!
        const verified = await captureConsole(() => runVerifyFile(provPath));
        expect(verified.exitCode ?? 0).toBe(0);
        expect(verified.output).toContain("verified");

        // `prov key ls --json` includes self + both pinned keys.
        const listed = await captureConsole(() => Promise.resolve(runProvKeyLs({ json: true })));
        const listObj = parsedJson(
            listed.output,
            z.object({
                self: z.object({ name: z.literal("self"), fingerprint: z.string() }),
                trusted: z.array(z.object({ name: z.string(), fingerprint: z.string() })),
            }),
        );
        expect(listObj.self.fingerprint).toBe(shownObj.fingerprint);
        expect(listObj.trusted.map((k) => k.name)).toEqual(["collab-1", "collab-2"]);

        // Removing collab-1 causes collab-1's export to become untrusted-key again.
        await captureConsole(() => runProvKeyRm("collab-1"));
        const afterRm = await verifyExportFile(provPath);
        expect(afterRm?.status).toBe("untrusted-key");

        // Removing collab-2 by bare fingerprint works, and removing an unknown ref reports not_found (F19).
        expect((await removeTrustedKey(collab2Fp))._unsafeUnwrap().name).toBe("collab-2");
        expect((await removeTrustedKey("ghost-key"))._unsafeUnwrapErr()).toEqual({ type: "not_found", ref: "ghost-key" });
    });

    test("trust store rejects reserved/duplicate names, thumbprint mismatches, corrupt local key, and serializes concurrent writes (F13, F19, F21, DB-16)", async () => {
        const dir = useTempKeyDir();
        const fpA = `sha256:${"aa".repeat(32)}`;
        const fpB = `sha256:${"bb".repeat(32)}`;

        expect((await addTrustedKey("self", fpA))._unsafeUnwrapErr().type).toBe("invalid_name");
        expect((await addTrustedKey("   ", fpA))._unsafeUnwrapErr().type).toBe("invalid_name");

        (await addTrustedKey("alice", fpA))._unsafeUnwrap();
        expect((await addTrustedKey("alice", fpB))._unsafeUnwrapErr()).toEqual({ type: "duplicate_name", name: "alice" });
        expect((await addTrustedKey("alice-dup", fpA))._unsafeUnwrapErr()).toEqual({
            type: "duplicate_fingerprint",
            fingerprint: fpA,
            existingName: "alice",
        });

        // Concurrent mutations serialize cleanly under advisory lock (no lost updates).
        await Promise.all(
            Array.from({ length: 6 }, (_, i) =>
                addTrustedKey(
                    `peer-${i}`,
                    `sha256:${String(i + 1)
                        .padStart(2, "0")
                        .repeat(32)}`,
                ),
            ),
        );
        expect(loadTrustedKeys()._unsafeUnwrap().keys).toHaveLength(7);

        // Keyring entry whose embedded publicKey thumbprint does not match its fingerprint fails closed.
        const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
        const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
        writeFileSync(
            join(dir, "prov_trusted_keys.json"),
            JSON.stringify({
                version: 1,
                keys: [{ name: "tampered", fingerprint: fpA, publicKey: { kty: "OKP", crv: "Ed25519", x: jwk.x }, addedAt: new Date().toISOString() }],
            }),
            { mode: 0o600 },
        );
        expect(loadTrustedKeys()._unsafeUnwrapErr().type).toBe("keyring_corrupt");

        // Corrupt local prov_key.json reports local_key_corrupt at the active override path (not "Trusted keyring").
        const localKeyPath = join(dir, "prov_key.json");
        writeFileSync(localKeyPath, "{corrupt local key", { mode: 0o600 });
        const localErr = loadLocalKeyIdentity()._unsafeUnwrapErr();
        expect(localErr.type).toBe("local_key_corrupt");
        if (localErr.type === "local_key_corrupt") {
            expect(localErr.path).toBe(localKeyPath);
        }
        expect(describeTrustedKeyError(localErr)).toContain("Local provenance signing keypair");
        expect(describeTrustedKeyError(localErr)).toContain(localKeyPath);
    });

    test("CLI rejects --key combined with --allow-untrusted and fails closed on corrupt prov_trusted_keys.json in prov key ls (F19)", async () => {
        const dir = useTempKeyDir();
        const provPath = join(dir, "sample.json");
        writeFileSync(provPath, '{"entity":{}}');
        const combo = await runCliAsync(["prov", "verify-file", provPath, "--key", `sha256:${"aa".repeat(32)}`, "--allow-untrusted"]);
        expect(combo.exitCode).toBe(1);
        expect(combo.stderr).toContain("Cannot combine --key with --allow-untrusted");

        const configDir = join(dir, "xdg-cfg");
        mkdirSync(join(configDir, "inflexa"), { recursive: true, mode: 0o700 });
        writeFileSync(join(configDir, "inflexa", "prov_trusted_keys.json"), "{corrupt", { mode: 0o600 });
        const lsRes = await runCliAsync(["prov", "key", "ls"], { env: { XDG_CONFIG_HOME: configDir } });
        expect(lsRes.exitCode).toBe(1);
        expect(lsRes.stderr).toContain("Trusted keyring");
    });

    test("missing attestation fails closed with exit code 1 (T2)", async () => {
        const dir = useTempKeyDir();
        const provPath = join(dir, "no-attestation.json");
        writeFileSync(provPath, '{"entity":{}}');

        const { output, exitCode } = await captureConsole(() => runVerifyFile(provPath));
        expect(output).toContain("No attestation found");
        expect(exitCode).toBe(1);

        const withKey = await captureConsole(() => runVerifyFile(provPath, { key: `sha256:${"aa".repeat(32)}` }));
        expect(withKey.output).toContain("No attestation found");
        expect(withKey.exitCode).toBe(1);
    });
});

describe("verifyAnalysisIntegrity (DB chain, head anchor, pending spool W1, drop ledger R6)", () => {
    const ANALYSIS: Analysis = {
        id: "ana-verify-1",
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        name: asStr256("Verify Study"),
        slug: "verify-study",
        anchorId: "anc-verify-1",
        projectId: "proj-verify-1",
    };

    function seedAnalysis(): void {
        freshDb();
        insertAnchor({ id: ANALYSIS.anchorId, createdAt: 1, updatedAt: 1, cachedPath: "/tmp/v", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis(ANALYSIS);
    }

    async function appendSignedLinks(count: number): Promise<{ seq: number; chainHash: string }[]> {
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const committed: { seq: number; chainHash: string }[] = [];
        let prev: string | null = null;
        for (let seq = 1; seq <= count; seq++) {
            const payloadJson = JSON.stringify({
                prefix: { inflexa: "https://inflexa.ai/prov#" },
                entity: { [`inflexa:e-${seq}`]: { "prov:type": "inflexa:File", "inflexa:path": `runs/r1/s${seq}/out.csv` } },
            });
            const chainHash: string = (await computeChainHash(prev, payloadJson))._unsafeUnwrap();
            const signature = (await signHexDigest(kp.privateKey, chainHash))._unsafeUnwrap();
            commitProvenanceChainLink({
                seq,
                payloadJson,
                prevChainHash: prev,
                chainHash,
                signature,
                analysisId: ANALYSIS.id,
                maxPendingId: null,
            })._unsafeUnwrap();
            committed.push({ seq, chainHash });
            prev = chainHash;
        }
        return committed;
    }

    test("verifies multi-link chain and detects tampered middle link and deleted middle link (R3)", async () => {
        useTempKeyDir();
        seedAnalysis();
        expect(await verifyAnalysisIntegrity("missing-id")).toBeNull();
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toEqual({ status: "empty" });

        const links = await appendSignedLinks(3);
        const head = present(links.at(-1));
        (
            await recordChainHeadAnchor(ANALYSIS.id, head, (nextSeq, existingSeq) => getProvenanceAnchorCheckSnapshot(ANALYSIS.id, nextSeq, existingSeq))
        )._unsafeUnwrap();
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toEqual({ status: "valid" });

        // Crash between DB commit (seq 3) and anchor write (anchor behind at seq 2 with matching hash) -> still valid (no false positive).
        resetChainHeadsForTests(join(present(tempDir), "behind_heads.json"));
        (
            await recordChainHeadAnchor(ANALYSIS.id, present(links[1]), (nextSeq, existingSeq) =>
                getProvenanceAnchorCheckSnapshot(ANALYSIS.id, nextSeq, existingSeq),
            )
        )._unsafeUnwrap();
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toEqual({ status: "valid" });

        // Tamper middle link seq = 2 -> tampered!
        const conn = db()._unsafeUnwrap();
        conn.run("DROP TRIGGER trg_prov_chain_no_update");
        conn.query("UPDATE provenance_chain SET payload_json = ? WHERE analysis_id = ? AND seq = 2").run('{"prefix":{},"entity":{"tampered":{}}}', ANALYSIS.id);
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "tampered" });

        // Delete middle link seq = 2 (sequence gap 1, 3) -> tampered!
        conn.run("DROP TRIGGER trg_prov_chain_no_delete");
        conn.query("DELETE FROM provenance_chain WHERE analysis_id = ? AND seq = 2").run(ANALYSIS.id);
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "tampered" });
    });

    test("detects wiped chain rollback, head rollback, fork at anchor, and corrupt anchor file (R3)", async () => {
        const dir = useTempKeyDir();
        seedAnalysis();
        const links = await appendSignedLinks(2);
        const anchorPath = join(dir, "prov_chain_heads.json");

        // Anchor at seq 2, then rollback DB to seq 1 -> tampered.
        writeFileSync(anchorPath, JSON.stringify({ version: 1, heads: { [ANALYSIS.id]: present(links[1]) } }), { mode: 0o600 });
        const conn = db()._unsafeUnwrap();
        conn.run("DROP TRIGGER trg_prov_chain_no_delete");
        conn.query("DELETE FROM provenance_chain WHERE analysis_id = ? AND seq = 2").run(ANALYSIS.id);
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "tampered" });

        // Wiped empty chain vs anchor -> tampered.
        conn.query("DELETE FROM provenance_chain WHERE analysis_id = ?").run(ANALYSIS.id);
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "tampered" });

        // Forked chain at anchor seq 1 -> tampered.
        const freshLinks = await appendSignedLinks(2);
        writeFileSync(anchorPath, JSON.stringify({ version: 1, heads: { [ANALYSIS.id]: { seq: 1, chainHash: "ff".repeat(32) } } }), { mode: 0o600 });
        expect(freshLinks).toHaveLength(2);
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "tampered" });

        // Corrupt prov_chain_heads.json -> verify-error (fail closed).
        writeFileSync(anchorPath, "not json", { mode: 0o600 });
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "verify-error" });
    });

    test("fails closed on unsealed pending spool, reports incomplete on drops (R6), and gives tampered precedence", async () => {
        useTempKeyDir();
        seedAnalysis();
        await appendSignedLinks(1);

        // Unsealed row in provenance_pending_events -> verify-error (W1).
        appendPendingProvenanceEvent(ANALYSIS.id, '{"prefix":{}}')._unsafeUnwrap();
        const unsealed = await verifyAnalysisIntegrity(ANALYSIS.id);
        expect(unsealed).toMatchObject({ status: "verify-error" });
        expect(unsealed !== null && "detail" in unsealed && unsealed.detail).toContain("unsealed");

        // Clear pending spool and insert a drop -> incomplete with droppedCount = 1 (R6).
        const conn = db()._unsafeUnwrap();
        conn.query("DELETE FROM provenance_pending_events WHERE analysis_id = ?").run(ANALYSIS.id);
        insertProvenanceDrop({
            analysisId: ANALYSIS.id,
            eventType: "prov.file_written",
            errorMessage: "builder failed",
            eventJson: "{}",
        })._unsafeUnwrap();
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "incomplete", droppedCount: 1 });

        // Tamper the link while drop is present -> tampered MUST take precedence over incomplete!
        conn.run("DROP TRIGGER trg_prov_chain_no_update");
        conn.query("UPDATE provenance_chain SET payload_json = ? WHERE analysis_id = ? AND seq = 1").run('{"prefix":{},"tampered":true}', ANALYSIS.id);
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "tampered" });
    });

    test("corrupt local prov_key.json fails closed with verify-error (never no-key), while tampering still takes precedence (R5, F5, DB-15)", async () => {
        const dir = useTempKeyDir();
        seedAnalysis();
        await appendSignedLinks(1);

        // Overwrite prov_key.json with corrupt JSON and clear signing cache.
        const keyPath = join(dir, "prov_key.json");
        writeFileSync(keyPath, "{corrupt keypair", { mode: 0o600 });
        resetSigningForTests(keyPath);

        const res = await verifyAnalysisIntegrity(ANALYSIS.id);
        expect(res).toMatchObject({ status: "verify-error" });
        expect(res !== null && "detail" in res && res.detail).toContain("corrupt");

        // Structural/hash tampering must still take precedence over corrupt local key.
        const conn = db()._unsafeUnwrap();
        conn.run("DROP TRIGGER trg_prov_chain_no_update");
        conn.query("UPDATE provenance_chain SET payload_json = ? WHERE analysis_id = ? AND seq = 1").run('{"prefix":{},"tampered":true}', ANALYSIS.id);
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "tampered" });
    });

    test("corrupt payload_json with valid chain hash reports tampered even when local prov_key.json is corrupt or missing (25, DB-20, F24)", async () => {
        const dir = useTempKeyDir();
        seedAnalysis();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const corruptJson = "{not valid prov json";
        const chainHash = (await computeChainHash(null, corruptJson))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, chainHash))._unsafeUnwrap();
        commitProvenanceChainLink({
            seq: 1,
            payloadJson: corruptJson,
            prevChainHash: null,
            chainHash,
            signature,
            analysisId: ANALYSIS.id,
            maxPendingId: null,
        })._unsafeUnwrap();

        // 1. Corrupt local key: mergeProvChunks must still report tampered (not verify-error).
        const keyPath = join(dir, "prov_key.json");
        writeFileSync(keyPath, "{corrupt json", { mode: 0o600 });
        resetSigningForTests(keyPath);
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "tampered" });

        // 2. Missing local key (ENOENT): mergeProvChunks must still report tampered (not no-key).
        rmSync(keyPath, { force: true });
        resetSigningForTests(keyPath);
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "tampered" });
    });

    test("missing prov_key.json (no-key) still checks unsealed pending spool and drops before returning no-key (25, DB-20, F24)", async () => {
        const dir = useTempKeyDir();
        seedAnalysis();
        await appendSignedLinks(1);

        // Remove prov_key.json so loadPublicKey() returns ok(null) (ENOENT).
        const keyPath = join(dir, "prov_key.json");
        rmSync(keyPath, { force: true });
        resetSigningForTests(keyPath);

        // Clean chain with missing key -> no-key.
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toEqual({ status: "no-key" });

        // Unsealed pending spool row with missing key -> verify-error (must NOT mask as exit-0 no-key!).
        appendPendingProvenanceEvent(ANALYSIS.id, '{"prefix":{}}')._unsafeUnwrap();
        const withPending = await verifyAnalysisIntegrity(ANALYSIS.id);
        expect(withPending).toMatchObject({ status: "verify-error" });
        expect(withPending !== null && "detail" in withPending && withPending.detail).toContain("unsealed");

        // Clear pending spool and record a drop -> incomplete (must NOT mask as exit-0 no-key!).
        const conn = db()._unsafeUnwrap();
        conn.query("DELETE FROM provenance_pending_events WHERE analysis_id = ?").run(ANALYSIS.id);
        insertProvenanceDrop({
            analysisId: ANALYSIS.id,
            eventType: "prov.file_written",
            errorMessage: "builder threw",
            eventJson: "{}",
        })._unsafeUnwrap();
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "incomplete", droppedCount: 1 });
    });

    test("inconsistent legacy analyses.provenance* columns report tampered (R2, R7, DB-08)", async () => {
        useTempKeyDir();
        seedAnalysis();
        const conn = db()._unsafeUnwrap();

        // 1. Signed legacy triple present while provenance_chain is empty -> tampered (never empty).
        conn.query("UPDATE analyses SET provenance = ?, provenance_chain_hash = ?, provenance_signature = ? WHERE id = ?").run(
            '{"prefix":{}}',
            "aa".repeat(32),
            "bb".repeat(64),
            ANALYSIS.id,
        );
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "tampered" });

        // 2. Partial integrity columns present without provenance payload -> tampered.
        conn.query("UPDATE analyses SET provenance = NULL, provenance_chain_hash = ?, provenance_signature = NULL WHERE id = ?").run(
            "aa".repeat(32),
            ANALYSIS.id,
        );
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "tampered" });

        // 3. Clean legacy columns cleared, sign seq = 1, then leave stray legacy column alongside non-empty chain -> tampered.
        conn.query(
            "UPDATE analyses SET provenance = NULL, provenance_prev_chain_hash = NULL, provenance_chain_hash = NULL, provenance_signature = NULL WHERE id = ?",
        ).run(ANALYSIS.id);
        await appendSignedLinks(1);
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toEqual({ status: "valid" });
        conn.query("UPDATE analyses SET provenance = ? WHERE id = ?").run('{"prefix":{}}', ANALYSIS.id);
        expect(await verifyAnalysisIntegrity(ANALYSIS.id)).toMatchObject({ status: "tampered" });
    });
});

describe("runAuditPhi (standalone zero-PHI audit gate)", () => {
    const auditReportSchema = z.object({
        schemaVersion: z.literal("1.0"),
        passed: z.boolean(),
        payloadDigest: z.string(),
        findings: z.array(
            z.object({
                rule: z.string(),
                fieldPath: z.string(),
                attribute: z.string().nullable(),
            }),
        ),
    });

    test("clean de-identified signed export passes both runAuditPhi (--json) and runVerifyFile", async () => {
        const dir = useTempKeyDir();
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();
        const rawDoc = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            entity: {
                "inflexa:analysis-a1": { "prov:type": "inflexa:Analysis", "inflexa:name": "Deid Study" },
                "inflexa:file-1": { "prov:type": "inflexa:File", "inflexa:path": "runs/r1/s1/output/summary.csv", "inflexa:hash": "sha256:aaa" },
            },
            agent: { "inflexa:agent-user-alice_example_com": { "prov:type": "prov:Person", "inflexa:email": "alice@example.com" } },
            wasAttributedTo: { "_:id1": { "prov:entity": "inflexa:analysis-a1", "prov:agent": "inflexa:agent-user-alice_example_com" } },
        });
        const provJson = deidentifyProvDocument(rawDoc)._unsafeUnwrap();
        const { provPath } = await writeSignedProvFileWithKeypair(dir, "provenance.json", kp, provJson);
        const digest = (await computePayloadDigest(provJson))._unsafeUnwrap();

        const verifyOut = await captureConsole(() => runVerifyFile(provPath));
        expect(verifyOut.output).toContain("verified");
        expect(verifyOut.exitCode ?? 0).toBe(0);

        const auditOut = await captureConsole(() => Promise.resolve(runAuditPhi(provPath, { json: true, allowPath: ["runs/r1"] })));
        expect(auditOut.exitCode ?? 0).toBe(0);
        const report = parsedJson(auditOut.output, auditReportSchema);
        expect(report.passed).toBe(true);
        expect(report.payloadDigest).toBe(digest);
        expect(report.findings).toEqual([]);
    });

    test("fails with exitCode 1 and exact field paths on email, MRN, and non-allowlisted paths", async () => {
        const dir = useTempKeyDir();
        const leakyPath = join(dir, "leaky.json");
        writeFileSync(
            leakyPath,
            JSON.stringify({
                prefix: { inflexa: "https://inflexa.ai/prov#" },
                entity: {
                    "inflexa:file-1": { "prov:type": "inflexa:File", "inflexa:path": "raw/MRN-441209/counts.csv" },
                },
                activity: {
                    "inflexa:cmd-1": { "prov:type": "inflexa:Command", "inflexa:args": "--email doc@clinic.org" },
                    "inflexa:run-1": { "prov:type": "inflexa:Run", "inflexa:planSummary": "Cohort run" },
                    "inflexa:act-1": { "prov:type": "inflexa:SetReportTitle", "inflexa:title": "PatientBirthDate report" },
                },
                agent: {
                    "inflexa:agent-user-bob_clinic_org": { "prov:type": "prov:Person", "inflexa:email": "bob@clinic.org" },
                },
            }),
        );

        const res = await captureConsole(() => Promise.resolve(runAuditPhi(leakyPath, { json: true, allowPath: ["runs/"], forbidPattern: ["Cohort"] })));
        expect(res.exitCode).toBe(1);
        const report = parsedJson(res.output, auditReportSchema);
        expect(report.passed).toBe(false);
        expect(report.findings.map((f) => `${f.rule}@${f.fieldPath}`)).toEqual([
            'mrn_identifier@entity["inflexa:file-1"]["inflexa:path"]',
            'path_not_allowlisted@entity["inflexa:file-1"]["inflexa:path"]',
            'email_address@activity["inflexa:cmd-1"]["inflexa:args"]',
            'forbidden_pattern@activity["inflexa:run-1"]["inflexa:planSummary"]',
            'dicom_phi_tag@activity["inflexa:act-1"]["inflexa:title"]',
            'agent_identifier_leak@agent["inflexa:agent-user-bob_clinic_org"]',
            'email_attribute@agent["inflexa:agent-user-bob_clinic_org"]["inflexa:email"]',
            'email_address@agent["inflexa:agent-user-bob_clinic_org"]["inflexa:email"]',
        ]);
    });
});
