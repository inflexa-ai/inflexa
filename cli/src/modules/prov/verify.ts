import { existsSync } from "node:fs";
import { type Result, err } from "neverthrow";
import {
    auditProvPhi,
    buildAttestation as buildAttestationWithSigner,
    createKeypairSigner,
    formatBundleVerdict,
    formatPhiAuditReport,
    keyIdOf,
    verifyProvenance,
    type ProvAttestation,
    type ProvSigningError,
} from "@inflexa-ai/prov-kernel";
import type { ProvenanceVerification } from "../../api/provenance.ts";
import { getAnalysisIntegrity } from "../../db/primary_query.ts";
import { visibleRow } from "../../lib/env.ts";
import { readFileResult } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { damagedKeyMessage, keyPath, loadOrGenerateKeypair, loadPublicJwk, loadPublicKey } from "./signing.ts";
import { fail } from "../../lib/cli.ts";
import { describeVerifyFileError, formatTrustLine, verifyExportFile, verifyOutcomeExitCode } from "./verify_file.ts";

// The cli's verification surface: the storage reads (DB integrity columns, the key file), the wiring
// around `@inflexa-ai/prov-kernel`'s verify/attestation primitives, and the standalone actions of
// `prov`. The read of an exported file and its `.sig.json` is in `verify_file.ts`, because the TUI
// client runs it too. The verification logic and the attestation schema are the kernel's.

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

/** Options for {@link runVerifyFile}. */
export type RunVerifyFileOptions = {
    readonly receipt?: string[];
    readonly trust?: string;
};

/**
 * CLI action for `inflexa prov verify-file <path>`: verify a proof bundle (directory or ZIP)
 * offline with `verifyBundle`, or a released legacy export against `<path>.sig.json` with
 * `verifyLegacyCopy`. Prints the kernel verdict verbatim plus the trust source for bundles, and
 * exits `0` only on `confirmed`, `2` on `cannot confirm` / valid legacy / missing sidecar / no
 * release trust file, and `1` on `failed`, damaged/oversized legacy `.sig.json`, or I/O/archive error.
 */
export async function runVerifyFile(path: string, options: RunVerifyFileOptions = {}): Promise<void> {
    const outcome = (
        await verifyExportFile(path, {
            trustPath: options.trust,
            receiptPaths: options.receipt,
        })
    ).match(
        (result) => result,
        (error) => fail(describeVerifyFileError(error)),
    );

    switch (outcome.kind) {
        case "bundle":
            console.log(`${formatTrustLine(outcome.trust)}\n${formatBundleVerdict(outcome.verdict)}`);
            break;
        case "no-trust":
            console.log("Cannot confirm. This release has no trust file yet. Pass --trust <path> to verify against a trust file.");
            break;
        case "legacy":
            console.log(formatBundleVerdict(outcome.verdict));
            break;
        case "no-attestation":
            console.log(`Cannot confirm. No proof bundle or .sig.json attestation found for ${visibleRow(path)}.`);
            break;
        default: {
            const exhaustive: never = outcome;
            throw new Error(`unhandled verify outcome: ${JSON.stringify(exhaustive)}`);
        }
    }

    const exitCode = verifyOutcomeExitCode(outcome);
    if (exitCode !== 0) process.exitCode = exitCode;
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

/**
 * CLI action for `inflexa prov key show`: print the id, the public key, and the path of the key that signs the provenance
 * of this machine. It never makes or changes the key file. With no key, or a damaged one, it exits `1`.
 */
export async function runKeyShow(options: { readonly json?: boolean } = {}): Promise<void> {
    const publicKey = (await loadPublicJwk()).match(
        (key) => key,
        (error) => fail(damagedKeyMessage(error)),
    );
    const path = keyPath();
    if (publicKey === null) {
        fail(`There is no provenance signing key at ${visibleRow(path)} yet. Inflexa makes one when it first records provenance.`);
    }
    const keyId = keyIdOf(publicKey);
    if (options.json) {
        console.log(JSON.stringify({ keyId, publicKey, path }, null, 2));
        return;
    }
    console.log(`Key id:     ${keyId}\nPublic key: ${JSON.stringify(publicKey)}\nKey file:   ${visibleRow(path)}`);
}
