import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUIDv7 } from "bun";

import { computeChainHash, computePayloadDigest, deidentifyProvDocument, signHexDigest, verifyProvenance, verifyPayload } from "@inflexa-ai/prov-kernel";
import { z } from "zod";

import { runAuditPhi, runVerifyFile } from "../verify.ts";
import { loadOrGenerateKeypair, resetSigningForTests } from "../signing.ts";
import { present } from "../../../lib/present.ts";
import { parsedJson } from "../../../test_support/json.ts";

let tempDir: string | null = null;

function useTempKeyDir(): string {
    const dir = join(tmpdir(), `prov-verify-test-${randomUUIDv7()}`);
    mkdirSync(dir, { recursive: true });
    resetSigningForTests(join(dir, "prov_key.json"));
    tempDir = dir;
    return dir;
}

afterEach(() => {
    resetSigningForTests(null);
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
        output += msg;
    };
    try {
        await fn();
        return { output, exitCode: process.exitCode };
    } finally {
        console.log = origLog;
        // Bun ignores an `undefined` assignment to process.exitCode (Node treats it as a reset), so a
        // captured failure code must be cleared with an explicit 0 — otherwise it leaks out of this
        // helper and fails the whole single-process `bun test` run despite 0 failing tests. An unset
        // code and 0 exit identically, so the substitution is behavior-preserving.
        process.exitCode = origExitCode ?? 0;
    }
}

describe("runVerifyFile (file-based verification, no DB)", () => {
    async function writeSignedProvFile(dir: string): Promise<{ provPath: string; provJson: string }> {
        const kp = (await loadOrGenerateKeypair())._unsafeUnwrap();

        const provJson = '{"entity":{"inflexa:analysis-file-test":{}}}';
        const digest = (await computePayloadDigest(provJson))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, digest))._unsafeUnwrap();

        const publicKey = await crypto.subtle.exportKey("jwk", kp.publicKey);

        const provPath = join(dir, "provenance.json");
        writeFileSync(provPath, provJson);

        const attestation = {
            payloadType: "application/json; profile=prov-json",
            payloadDigestAlgorithm: "SHA-256",
            payloadDigest: digest,
            payloadDigestMethod: "verbatim",
            signatureAlgorithm: "Ed25519",
            signature,
            publicKey,
        };
        writeFileSync(`${provPath}.sig.json`, JSON.stringify(attestation, null, 2));
        return { provPath, provJson };
    }

    test("valid: provenance file + attestation verify successfully", async () => {
        useTempKeyDir();
        const { provPath } = await writeSignedProvFile(present(tempDir));

        const { output } = await captureConsole(() => runVerifyFile(provPath));
        expect(output).toContain("verified");
    });

    test("tampered: modified provenance file is detected", async () => {
        useTempKeyDir();
        const { provPath } = await writeSignedProvFile(present(tempDir));

        writeFileSync(provPath, '{"entity":{"inflexa:analysis-file-test":{"tampered":true}}}');

        const { output, exitCode } = await captureConsole(() => runVerifyFile(provPath));
        expect(output).toContain("FAILED");
        expect(exitCode).toBe(1);
    });

    test("missing attestation: reports that verification is not possible", async () => {
        useTempKeyDir();
        const provPath = join(present(tempDir), "no-attestation.json");
        writeFileSync(provPath, '{"entity":{}}');

        const { output, exitCode } = await captureConsole(() => runVerifyFile(provPath));
        expect(output).toContain("No attestation found");
        expect(exitCode ?? 0).toBe(0);
    });

    test("missing provenance file: the command exits 1 and names the file", async () => {
        const missing = join(tmpdir(), `no-such-provenance-${randomUUIDv7()}.json`);
        const exit = spyOn(process, "exit").mockImplementation((code): never => {
            throw new Error(`exit ${String(code)}`);
        });
        const stderr = spyOn(console, "error").mockImplementation(() => undefined);
        try {
            await expect(runVerifyFile(missing)).rejects.toThrow("exit 1");
            expect(stderr.mock.calls[0]?.[0]).toBe(`File not found: ${missing}`);
        } finally {
            exit.mockRestore();
            stderr.mockRestore();
        }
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
        const digest = (await computePayloadDigest(provJson))._unsafeUnwrap();
        const signature = (await signHexDigest(kp.privateKey, digest))._unsafeUnwrap();
        const publicKey = await crypto.subtle.exportKey("jwk", kp.publicKey);

        const provPath = join(dir, "provenance.json");
        writeFileSync(provPath, provJson);
        writeFileSync(
            `${provPath}.sig.json`,
            JSON.stringify({
                payloadType: "application/json; profile=prov-json",
                payloadDigestAlgorithm: "SHA-256",
                payloadDigest: digest,
                payloadDigestMethod: "verbatim",
                signatureAlgorithm: "Ed25519",
                signature,
                publicKey,
            }),
        );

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
