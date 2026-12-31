import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUIDv7 } from "bun";

import { computeChainHash, computePayloadDigest, deidentifyProvDocument, signHexDigest, verifyProvenance, verifyPayload } from "@inflexa-ai/prov-kernel";
import { z } from "zod";

import { runAuditPhi, runVerifyFile } from "../verify.ts";
import { MAX_SMALL_FILE, __setReleaseTrustJsonForTest } from "../verify_file.ts";
import { loadOrGenerateKeypair, resetSigningForTests } from "../signing.ts";
import { buildProgram, isOfflineCommand } from "../../../cli/index.ts";
import { present } from "../../../lib/present.ts";
import { logServiceFixture, writeBundleDir } from "../../../test_support/bundle_dir.ts";
import { runCliAsync } from "../../../test_support/cli.ts";
import { captureConsole, type CapturedConsole } from "../../../test_support/console_capture.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { writeLegacyExport } from "../../../test_support/legacy_export.ts";
import { filesToZip } from "./zip_fixture.ts";

let tempDir: string | null = null;

function useTempKeyDir(): string {
    const dir = join(tmpdir(), `prov-verify-test-${randomUUIDv7()}`);
    mkdirSync(dir, { recursive: true });
    resetSigningForTests(join(dir, "prov_key.json"));
    tempDir = dir;
    return dir;
}

afterEach(() => {
    __setReleaseTrustJsonForTest(null);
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

describe("runVerifyFile (file-based verification, no DB)", () => {
    test("valid legacy export: reports integrity only, legacy format, key not bound and exits 2", async () => {
        const { provPath } = await writeLegacyExport(useTempKeyDir());

        const { stdout, exitCode } = await captureConsole(() => runVerifyFile(provPath));
        expect(stdout).toContain("Cannot confirm. Integrity only, legacy format, key not bound.");
        expect(exitCode).toBe(2);
    });

    test("tampered legacy export: reports Failed with LEGACY_DIFFERS and exits 1", async () => {
        const { provPath } = await writeLegacyExport(useTempKeyDir());

        writeFileSync(provPath, '{"entity":{"inflexa:analysis-file-test":{"tampered":true}}}');

        const { stdout, exitCode } = await captureConsole(() => runVerifyFile(provPath));
        expect(stdout).toContain("Failed.");
        expect(stdout).toContain("LEGACY_DIFFERS");
        expect(exitCode).toBe(1);
    });

    test("damaged legacy .sig.json: reports FILE_UNREADABLE and keeps exit 1", async () => {
        const { provPath } = await writeLegacyExport(useTempKeyDir());
        writeFileSync(`${provPath}.sig.json`, "{not valid json");

        const { stdout, exitCode } = await captureConsole(() => runVerifyFile(provPath));
        expect(stdout).toContain("FILE_UNREADABLE");
        expect(exitCode).toBe(1);
    });

    test("missing attestation: reports cannot confirm and exits 2", async () => {
        useTempKeyDir();
        const provPath = join(present(tempDir), "no-attestation.json");
        writeFileSync(provPath, '{"entity":{}}');

        const { stdout, exitCode } = await captureConsole(() => runVerifyFile(provPath));
        expect(stdout).toContain("Cannot confirm.");
        expect(stdout).toContain("No proof bundle or .sig.json attestation found");
        expect(exitCode).toBe(2);
    });

    test("confirmed proof bundle prints verbatim verdict and Trust source (both --trust and release)", async () => {
        const dir = useTempKeyDir();
        const bundleDir = join(dir, "bundle");
        writeBundleDir(bundleDir, logServiceFixture.files);
        const trustPath = join(dir, "trust.json");
        const receiptPath = join(dir, "receipt.txt");
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));
        writeFileSync(receiptPath, logServiceFixture.receipts[0] ?? "");

        const withCustomTrust = await captureConsole(() => runVerifyFile(bundleDir, { trust: trustPath, receipt: [receiptPath] }));
        expect(withCustomTrust.stdout).toStartWith(`Trust: file "${trustPath}"\nConfirmed.\n`);
        expect(withCustomTrust.exitCode ?? 0).toBe(0);

        __setReleaseTrustJsonForTest(JSON.stringify(logServiceFixture.trust));
        const withReleaseTrust = await captureConsole(() => runVerifyFile(bundleDir));
        expect(withReleaseTrust.stdout).toStartWith("Trust: of this release.\nConfirmed. No receipt was compared.\n");
        expect(withReleaseTrust.exitCode ?? 0).toBe(0);

        __setReleaseTrustJsonForTest(null);
        const withoutTrust = await captureConsole(() => runVerifyFile(bundleDir));
        expect(withoutTrust.stdout).toContain("Cannot confirm.");
        expect(withoutTrust.stdout).toContain("no trust file");
        expect(withoutTrust.exitCode).toBe(2);

        // Cannot confirm bundle (missing head claim) -> exit 2 + Trust:
        const noHeadDir = join(dir, "no-head");
        writeBundleDir(noHeadDir, { ...logServiceFixture.files, "head.intoto.json": null });
        const cannotConfirm = await captureConsole(() => runVerifyFile(noHeadDir, { trust: trustPath }));
        expect(cannotConfirm.stdout).toStartWith(`Trust: file "${trustPath}"\nCannot confirm.`);
        expect(cannotConfirm.exitCode).toBe(2);

        // Failed bundle (tampered document) -> exit 1 + Trust:
        const tamperedDir = join(dir, "tampered");
        writeBundleDir(tamperedDir, { ...logServiceFixture.files, "document.prov.json": '{"prefix":{"inflexa":"https://inflexa.ai/prov#"}}' });
        const failed = await captureConsole(() => runVerifyFile(tamperedDir, { trust: trustPath }));
        expect(failed.stdout).toStartWith(`Trust: file "${trustPath}"\nFailed.`);
        expect(failed.stdout).toContain("DOCUMENT_DIFFERS");
        expect(failed.exitCode).toBe(1);

        // Stored ZIP bundle -> Confirmed + exit 0
        const zipPath = join(dir, "bundle.zip");
        writeFileSync(zipPath, filesToZip(logServiceFixture.files, { method: 0 }));
        const zipOut = await captureConsole(() => runVerifyFile(zipPath, { trust: trustPath }));
        expect(zipOut.stdout).toStartWith(`Trust: file "${trustPath}"\nConfirmed. No receipt was compared.\n`);
        expect(zipOut.exitCode ?? 0).toBe(0);
    });

    test("missing provenance file, missing --receipt, invalid --trust, and symlinked bundle exit 1 with path on stderr", async () => {
        const dir = useTempKeyDir();
        const bundleDir = join(dir, "bundle");
        writeBundleDir(bundleDir, logServiceFixture.files);
        const trustPath = join(dir, "trust.json");
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));
        const badTrust = join(dir, "bad-trust.json");
        writeFileSync(badTrust, "{bad json");
        const missing = join(tmpdir(), `no-such-provenance-${randomUUIDv7()}.json`);
        const missingReceipt = join(dir, "no-such-receipt.txt");

        const symlinkDir = join(dir, "symlink-bundle");
        mkdirSync(symlinkDir, { recursive: true });
        symlinkSync(trustPath, join(symlinkDir, "manifest.json"));

        const exit = spyOn(process, "exit").mockImplementation((code): never => {
            throw new Error(`exit ${String(code)}`);
        });
        const stderr = spyOn(console, "error").mockImplementation(() => undefined);
        try {
            await expect(runVerifyFile(missing)).rejects.toThrow("exit 1");
            expect(stderr.mock.calls.at(-1)?.[0]).toBe(`File not found: ${missing}`);

            await expect(runVerifyFile(bundleDir, { trust: badTrust })).rejects.toThrow("exit 1");
            expect(stderr.mock.calls.at(-1)?.[0]).toContain(`Could not read trust file ${badTrust}`);

            await expect(runVerifyFile(bundleDir, { trust: trustPath, receipt: [missingReceipt] })).rejects.toThrow("exit 1");
            expect(stderr.mock.calls.at(-1)?.[0]).toContain(`Could not read receipt ${missingReceipt}`);

            await expect(runVerifyFile(symlinkDir, { trust: trustPath })).rejects.toThrow("exit 1");
            expect(stderr.mock.calls.at(-1)?.[0]).toContain("Refused unsafe path in bundle (manifest.json)");
        } finally {
            exit.mockRestore();
            stderr.mockRestore();
        }
    });

    test("isOfflineCommand resolves prov verify-file through registered root options and --", () => {
        const program = buildProgram();
        expect(isOfflineCommand(program, ["prov", "verify-file", "bundle.zip"])).toBe(true);
        expect(isOfflineCommand(program, ["--project", "p1", "prov", "verify-file", "bundle.zip"])).toBe(true);
        expect(isOfflineCommand(program, ["--project=p1", "--analysis", "a1", "prov", "verify-file", "bundle.zip"])).toBe(true);
        expect(isOfflineCommand(program, ["prov", "--project", "p1", "verify-file", "bundle.zip"])).toBe(true);
        expect(isOfflineCommand(program, ["--analysis", "prov", "prov", "verify-file", "bundle.zip"])).toBe(true);
        expect(isOfflineCommand(program, ["--", "prov", "verify-file", "bundle.zip"])).toBe(true);
        expect(isOfflineCommand(program, ["prov", "--", "verify-file", "bundle.zip"])).toBe(true);
        expect(isOfflineCommand(program, ["--project", "p1", "--", "prov", "verify-file", "bundle.zip"])).toBe(true);
        expect(isOfflineCommand(program, ["--", "--project", "p1", "prov", "verify-file", "bundle.zip"])).toBe(false);
        expect(isOfflineCommand(program, ["--", "--", "prov", "verify-file", "bundle.zip"])).toBe(false);
        expect(isOfflineCommand(program, ["--project", "prov", "verify-file", "bundle.zip"])).toBe(false);
        expect(isOfflineCommand(program, ["prov", "verify", "a1"])).toBe(false);
        expect(isOfflineCommand(program, ["ls", "prov", "verify-file"])).toBe(false);
        expect(isOfflineCommand(program, [])).toBe(false);
    });

    test("Commander wires --trust and repeatable --receipt on prov verify-file", async () => {
        const dir = useTempKeyDir();
        const bundleDir = join(dir, "bundle");
        writeBundleDir(bundleDir, logServiceFixture.files);
        const trustPath = join(dir, "trust.json");
        // Each receipt gives a reason of its own, thus the verdict shows that the verifier got both.
        const damaged = join(dir, "damaged.txt");
        const oversized = join(dir, "oversized.txt");
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));
        writeFileSync(damaged, "not a signed checkpoint note\n");
        writeFileSync(oversized, "x".repeat(MAX_SMALL_FILE + 1));

        const { stdout, exitCode } = await captureConsole(async () => {
            await buildProgram().parseAsync(["prov", "verify-file", bundleDir, "--trust", trustPath, "--receipt", damaged, "--receipt", oversized], {
                from: "user",
            });
        });
        expect(stdout).toContain("[RECEIPT_UNREADABLE, receipt 1]");
        expect(stdout).toContain("[LIMIT, receipt 2]");
        expect(stdout).toContain(`Trust: file "${trustPath}"`);
        expect(exitCode).toBe(2);
    });

    test("CLI entrypoint skips OTel HTTP export for prov verify-file (with positive control on non-offline command)", async () => {
        const dir = useTempKeyDir();
        const bundleDir = join(dir, "bundle");
        writeBundleDir(bundleDir, logServiceFixture.files);
        const trustPath = join(dir, "trust.json");
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));
        const configHome = join(dir, "config");
        mkdirSync(join(configHome, "inflexa"), { recursive: true });
        writeFileSync(join(configHome, "inflexa", "config.json"), JSON.stringify({ telemetry: true }));

        let otelRequests = 0;
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: () => {
                otelRequests++;
                return new Response("", { status: 200 });
            },
        });
        const configEnvVar = process.platform === "win32" ? "APPDATA" : "XDG_CONFIG_HOME";
        const otelEnv = {
            [configEnvVar]: configHome,
            OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${String(server.port)}`,
        };
        try {
            // Positive control: a non-offline invocation exports startup logs to the local OTLP listener.
            const control = await runCliAsync(["--version"], { env: otelEnv });
            expect(control.exitCode).toBe(0);
            expect(otelRequests).toBeGreaterThan(0);

            otelRequests = 0;
            const result = await runCliAsync(["--project", "p1", "prov", "verify-file", bundleDir, "--trust", trustPath], { env: otelEnv });
            expect(result.exitCode).toBe(0);
            expect(result.stdout).toStartWith(`Trust: file "${trustPath}"\nConfirmed. No receipt was compared.\n`);
            expect(otelRequests).toBe(0);
        } finally {
            await server.stop(true);
        }
    }, 30_000);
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

    test("clean de-identified signed export passes runAuditPhi (--json) and reports legacy integrity-only (exit 2) in runVerifyFile", async () => {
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
        expect(verifyOut.stdout).toContain("Integrity only, legacy format, key not bound.");
        expect(verifyOut.exitCode).toBe(2);

        const auditOut = await captureConsole(() => Promise.resolve(runAuditPhi(provPath, { json: true, allowPath: ["runs/r1"] })));
        expect(auditOut.exitCode ?? 0).toBe(0);
        const report = parsedJson(auditOut.stdout, auditReportSchema);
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
        const report = parsedJson(res.stdout, auditReportSchema);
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

describe("prov key show", () => {
    class ExitCalled extends Error {}
    const shownSchema = z.strictObject({
        keyId: z.string(),
        publicKey: z.strictObject({ kty: z.literal("OKP"), crv: z.literal("Ed25519"), x: z.string() }),
        path: z.string(),
    });
    const storedSchema = z.object({ publicKey: z.object({ x: z.string() }), privateKey: z.object({ d: z.string() }) });

    /** Run `inflexa prov key show` with `flags`, and give what it printed. */
    async function show(...flags: string[]): Promise<CapturedConsole> {
        const exit = spyOn(process, "exit").mockImplementation((code): never => {
            process.exitCode = code ?? undefined;
            throw new ExitCalled();
        });
        try {
            return await captureConsole(async () => {
                process.exitCode = 0;
                try {
                    await buildProgram().parseAsync(["prov", "key", "show", ...flags], { from: "user" });
                } catch (cause) {
                    if (!(cause instanceof ExitCalled)) throw cause;
                }
            });
        } finally {
            exit.mockRestore();
        }
    }

    test("shows the RFC 9278 id, the public key, and the path, and never the private key", async () => {
        const file = join(useTempKeyDir(), "prov_key.json");
        (await loadOrGenerateKeypair())._unsafeUnwrap();
        const body = readFileSync(file, "utf8");
        const { publicKey, privateKey } = parsedJson(body, storedSchema);
        const thumbprint = createHash("sha256").update(`{"crv":"Ed25519","kty":"OKP","x":"${publicKey.x}"}`).digest("base64url");
        const keyId = `urn:ietf:params:oauth:jwk-thumbprint:sha-256:${thumbprint}`;

        // From the file, as a new process reads it.
        resetSigningForTests(file);
        const text = await show();
        expect(text).toEqual({
            stdout: `Key id:     ${keyId}\nPublic key: {"kty":"OKP","crv":"Ed25519","x":"${publicKey.x}"}\nKey file:   ${file}\n`,
            stderr: "",
            exitCode: 0,
        });

        const json = await show("--json");
        expect(parsedJson(json.stdout, shownSchema)).toEqual({ keyId, publicKey: { kty: "OKP", crv: "Ed25519", x: publicKey.x }, path: file });
        expect(json.exitCode).toBe(0);
        expect(text.stdout + json.stdout).not.toContain(privateKey.d);
        expect(readFileSync(file, "utf8")).toBe(body);
    });

    test("with no key file, it fails and makes none", async () => {
        const file = join(useTempKeyDir(), "prov_key.json");
        for (const flags of [[], ["--json"]]) {
            const shown = await show(...flags);
            expect(shown).toMatchObject({ stdout: "", exitCode: 1 });
            expect(shown.stderr).toContain(`There is no provenance signing key at ${file} yet.`);
        }
        expect(existsSync(file)).toBe(false);
    });

    test.skipIf(process.platform === "win32")("the text for a person has no control character of the path, and the JSON gives the exact path", async () => {
        const file = join(useTempKeyDir(), "\u009b31mkey.json");
        resetSigningForTests(file);
        const absent = await show();
        expect(absent.stderr).toContain("31mkey.json yet.");
        expect(absent.stderr).not.toContain("\u009b");

        (await loadOrGenerateKeypair())._unsafeUnwrap();
        const text = await show();
        expect(text.stdout).toContain("31mkey.json");
        expect(text.stdout).not.toContain("\u009b");
        expect(parsedJson((await show("--json")).stdout, shownSchema).path).toBe(file);
    });

    test("with a damaged key file, it gives the refusal, not the private key, and keeps the file", async () => {
        const file = join(useTempKeyDir(), "prov_key.json");
        (await loadOrGenerateKeypair())._unsafeUnwrap();
        const { privateKey } = parsedJson(readFileSync(file, "utf8"), storedSchema);
        const damaged = JSON.stringify({ privateKey });
        writeFileSync(file, damaged);
        resetSigningForTests(file);

        const shown = await show("--json");
        expect(shown).toMatchObject({ stdout: "", exitCode: 1 });
        expect(shown.stderr).toContain(`The provenance signing key ${file} is damaged.`);
        expect(shown.stderr).not.toContain(privateKey.d);
        expect(readFileSync(file, "utf8")).toBe(damaged);
    });
});
