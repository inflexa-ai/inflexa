import { existsSync } from "node:fs";
import { type Result, err } from "neverthrow";
import {
    auditProvPhi,
    buildAttestation as buildAttestationWithSigner,
    createKeypairSigner,
    formatPhiAuditReport,
    formatVerifyResult,
    verifyProvenance,
    type ProvAttestation,
    type ProvSigningError,
} from "@inflexa-ai/prov-kernel";
import type { ProvenanceVerification } from "../../api/provenance.ts";
import { getAnalysisIntegrity } from "../../db/primary_query.ts";
import { readFileResult } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { damagedKeyMessage, loadOrGenerateKeypair, loadPublicKey } from "./signing.ts";
import { fail } from "../../lib/cli.ts";
import { verifyExportFile } from "./verify_file.ts";

// The cli's verification surface: the storage reads (DB integrity columns, the key file) and the
// command wiring around `@inflexa-ai/prov-kernel`'s verify/attestation primitives. The read of an
// exported file and its `.sig.json` is in `verify_file.ts`, because the TUI client runs it too. The
// verification logic and the attestation schema are the kernel's.

const log = getLogger("prov:verify");

/**
 * Verify an analysis's stored provenance from its DB integrity columns: load the integrity data,
 * load the public key, and run the kernel's chained verification. Returns `null` when the analysis row
 * does not exist, or when its integrity columns cannot be read. The chain hash of the result comes from the same read as the
 * document that the kernel checks, because the recorder can store a newer document after it. The route `GET {A}/provenance/verify`
 * serves it to the `prov verify` command and to the TUI palette command.
 */
export async function verifyAnalysisIntegrity(analysisId: string): Promise<ProvenanceVerification | null> {
    const integrity = getAnalysisIntegrity(analysisId).match(
        (i) => i,
        (e) => {
            log.error({ analysisId, err: e.type, cause: e.cause }, "failed to read integrity columns");
            return null;
        },
    );
    if (!integrity) return null;

    const checked = integrity.provenance === null ? {} : { chainHash: integrity.chainHash ?? "" };
    const publicKey = await loadPublicKey();
    // Before the kernel sees the chain: a damaged key also stops the record, thus "empty" or "unsigned" would hide the cause.
    if (publicKey.isErr()) return { status: "verify-error", detail: damagedKeyMessage(publicKey.error), ...checked };
    const result = await verifyProvenance(integrity.provenance, integrity.prevChainHash, integrity.chainHash, integrity.signature, publicKey.value);
    return { ...result, ...checked };
}

/**
 * Build an attestation for an exported provenance file, signed with THIS machine's keypair file
 * (generated on first use). Returns `err(ProvSigningError)` when the signing key is unavailable —
 * provenance is never exported unsigned.
 */
export async function buildAttestation(provJson: string): Promise<Result<ProvAttestation, ProvSigningError>> {
    const kpResult = await loadOrGenerateKeypair();
    if (kpResult.isErr()) return err(kpResult.error);
    return buildAttestationWithSigner(createKeypairSigner(kpResult.value), provJson);
}

/**
 * CLI action for `inflexa prov verify-file <path>`: verify an exported provenance file against
 * its `.sig.json` attestation. No database or analysis row needed — a colleague who receives the
 * exported files can run this to confirm integrity.
 */
export async function runVerifyFile(path: string): Promise<void> {
    if (!existsSync(path)) fail(`File not found: ${path}`);

    const result = await verifyExportFile(path);
    if (!result) {
        console.log("No attestation found: the provenance file cannot be verified without a .sig.json attestation.");
        return;
    }
    console.log(formatVerifyResult(result));
    if (result.status === "tampered" || result.status === "invalid-attestation" || result.status === "invalid-key" || result.status === "verify-error")
        process.exitCode = 1;
}

/**
 * CLI action for `inflexa prov audit-phi <path>`: inspect an exported PROV-JSON document for
 * PHI/PII leaks and optional path-allowlist violations. Read-only, no database required.
 * Sets `process.exitCode = 1` when any finding is reported.
 */
export function runAuditPhi(path: string, options: { json?: boolean; allowPath?: string[]; forbidPattern?: string[] } = {}): void {
    if (!existsSync(path)) fail(`File not found: ${path}`);

    const provJson = readFileResult(path, "auditPhi:read").match(
        (text) => text,
        () => fail(`Could not read provenance file: ${path}`),
    );

    const report = auditProvPhi(provJson, {
        allowedPathPrefixes: options.allowPath,
        forbiddenPatterns: options.forbidPattern,
    }).match(
        (r) => r,
        (e) => {
            switch (e.type) {
                case "invalid_json":
                    return fail(`Invalid JSON in ${path}.`);
                case "invalid_prov_document":
                    return fail(`Invalid PROV-JSON document in ${path}: ${e.detail}`);
                case "invalid_pattern":
                    return fail(`Invalid --forbid-pattern "${e.pattern}".`);
                default: {
                    const exhaustive: never = e;
                    throw new Error(`unhandled audit error: ${String(exhaustive)}`);
                }
            }
        },
    );

    console.log(options.json === true ? JSON.stringify(report, null, 2) : formatPhiAuditReport(report));
    if (!report.passed) process.exitCode = 1;
}
