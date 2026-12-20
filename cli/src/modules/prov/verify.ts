import { existsSync } from "node:fs";
import { type Result, err } from "neverthrow";
import {
    auditProvPhi,
    buildAttestation as buildAttestationWithSigner,
    createKeypairSigner,
    formatPhiAuditReport,
    formatVerifyResult,
    mergeProvChunks,
    verifyProvenanceChain,
    type ProvAttestation,
    type ProvChainLink,
    type ProvSigningError,
} from "@inflexa-ai/prov-kernel";
import type { VerifyResult } from "../../types/prov.ts";
import { getAnalysisVerificationSnapshot } from "../../db/primary_query.ts";
import { describeCause } from "../../lib/cause.ts";
import { readFileResult } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { fail } from "../../lib/cli.ts";
import { checkLegacyProvenanceConsistency } from "./document.ts";
import { readChainHeadAnchor, type ChainHeadAnchorError } from "./head_anchor.ts";
import { loadOrGenerateKeypair, loadPublicKey } from "./signing.ts";
import { verifyExportFile, type VerifyExportFileOptions } from "./verify_file.ts";

// The cli's verification surface: storage reads (append-only `provenance_chain`, pending spool,
// drop ledger, external head anchor, local signing key) and command wiring around
// `@inflexa-ai/prov-kernel`'s verify/attestation primitives. Standalone export verification lives
// in `verify_file.ts` so the TUI client can import it without crossing the client/server boundary.

const log = getLogger("prov:verify");

function describeAnchorError(error: ChainHeadAnchorError): string {
    switch (error.type) {
        case "anchor_corrupt":
            return `external chain-head anchor at ${error.path} is corrupt: ${error.detail}`;
        case "anchor_rollback":
            return `chain rollback detected: anchor expects seq >= ${error.anchorSeq}, found ${error.actualSeq}`;
        case "anchor_fork":
            return `chain fork detected at seq ${error.seq}`;
        case "lock_timed_out":
            return `timed out waiting for chain-head anchor lock at ${error.path}`;
        case "io_failed":
            return `could not read external chain-head anchor at ${error.path}: ${describeCause(error.cause)}`;
        default: {
            const exhaustive: never = error;
            throw new Error(`unhandled chain-head anchor error: ${String(exhaustive)}`);
        }
    }
}

/**
 * Verify an analysis's full provenance chain from genesis (`seq = 1`) to tip against the local
 * Ed25519 public key and the external monotonic head anchor (`prov_chain_heads.json`), plus
 * unsealed pending-spool and dropped-event ledgers.
 *
 * Writer commits SQLite first and updates `prov_chain_heads.json` second, so this reader ALWAYS
 * reads `prov_chain_heads.json` FIRST and then reads all SQLite provenance tables inside ONE
 * `BEGIN` read transaction (`getAnalysisVerificationSnapshot`), guaranteeing zero torn reads and
 * zero false-positive rollback verdicts under concurrent flushes.
 *
 * Precedence:
 * 1. Corrupt/unreadable external anchor → `verify-error`; unknown analysis row → `null`.
 * 2. Inconsistent legacy `analyses.provenance*` columns → `tampered`.
 * 3. Full genesis-to-tip chain + external anchor verification → `tampered` / `no-key` / `verify-error`
 *    (crypto tampering and rollback/fork checks always run BEFORE `no-key` and take precedence over
 *    `incomplete` or unsealed pending rows; a corrupt local `prov_key.json` fails closed as
 *    `verify-error`, never degrading to `no-key`).
 * 4. Stored chunk parseability check via `mergeProvChunks` → `tampered` if corrupt.
 * 5. Remaining unsealed rows in `provenance_pending_events` → `verify-error` (fail closed).
 * 6. Recorded rows in `provenance_drops` → `incomplete` with `droppedCount`.
 * 7. Otherwise `valid` (or `unsigned` / `empty` when no chain links exist).
 */
export async function verifyAnalysisIntegrity(analysisId: string): Promise<VerifyResult | null> {
    const anchorResult = readChainHeadAnchor(analysisId);
    if (anchorResult.isErr()) {
        log.error({ analysisId, err: anchorResult.error }, "failed to read external chain-head anchor");
        return { status: "verify-error", detail: describeAnchorError(anchorResult.error) };
    }
    const anchor = anchorResult.value;

    const snapshotResult = getAnalysisVerificationSnapshot(analysisId);
    if (snapshotResult.isErr()) {
        log.error({ analysisId, err: snapshotResult.error.type, cause: snapshotResult.error.cause }, "failed to read provenance verification snapshot");
        return { status: "verify-error", detail: `failed to read provenance snapshot (${snapshotResult.error.type})` };
    }
    const snapshot = snapshotResult.value;
    if (snapshot === null) return null;

    const { links, pendingCount, droppedCount } = snapshot;

    const legacyInconsistency = checkLegacyProvenanceConsistency(snapshot);
    if (legacyInconsistency !== null) {
        return { status: "tampered", detail: legacyInconsistency };
    }

    if (links.length === 0) {
        if (anchor !== null) {
            return verifyProvenanceChain([], null, { anchor });
        }
        if (snapshot.legacyProvenance !== null) {
            const parsed = mergeProvChunks([snapshot.legacyProvenance]);
            if (parsed.isErr()) {
                return { status: "tampered", detail: "stored unsigned legacy PROV-JSON is corrupt" };
            }
            if (pendingCount > 0) {
                return { status: "verify-error", detail: `${pendingCount} unsealed provenance event(s) remain in provenance_pending_events` };
            }
            if (droppedCount > 0) {
                return { status: "incomplete", droppedCount, detail: `${droppedCount} provenance event(s) failed to record` };
            }
            return { status: "unsigned" };
        }
        if (pendingCount > 0) {
            return { status: "verify-error", detail: `${pendingCount} unsealed provenance event(s) remain in provenance_pending_events` };
        }
        if (droppedCount > 0) {
            return { status: "incomplete", droppedCount, detail: `${droppedCount} provenance event(s) failed to record` };
        }
        return { status: "empty" };
    }

    const kernelLinks: ProvChainLink[] = links.map((row) => ({
        seq: row.seq,
        payloadKind: row.payloadKind,
        payloadJson: row.payloadJson,
        prevChainHash: row.prevChainHash,
        chainHash: row.chainHash,
        signature: row.signature,
    }));

    const publicKeyResult = await loadPublicKey();
    if (publicKeyResult.isErr()) {
        // Check structural/hash/anchor integrity AND stored PROV-JSON parseability even if the key
        // file is corrupt so tampering always takes precedence, then fail closed with `verify-error`
        // rather than degrading to `no-key`.
        const structural = await verifyProvenanceChain(kernelLinks, null, anchor !== null ? { anchor } : undefined);
        if (structural.status === "tampered") return structural;
        const materialized = mergeProvChunks(links.map((row) => row.payloadJson));
        if (materialized.isErr()) {
            return { status: "tampered", detail: "stored PROV-JSON chunk in provenance_chain is corrupt" };
        }
        return {
            status: "verify-error",
            detail: `local provenance signing keypair is corrupt (${publicKeyResult.error.type})`,
        };
    }

    const chainResult = await verifyProvenanceChain(kernelLinks, publicKeyResult.value, anchor !== null ? { anchor } : undefined);
    if (chainResult.status !== "valid" && chainResult.status !== "no-key") return chainResult;

    const materialized = mergeProvChunks(links.map((row) => row.payloadJson));
    if (materialized.isErr()) {
        return { status: "tampered", detail: "stored PROV-JSON chunk in provenance_chain is corrupt" };
    }

    if (pendingCount > 0) {
        return { status: "verify-error", detail: `${pendingCount} unsealed provenance event(s) remain in provenance_pending_events` };
    }
    if (droppedCount > 0) {
        return { status: "incomplete", droppedCount, detail: `${droppedCount} provenance event(s) failed to record` };
    }
    return chainResult;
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
 * CLI action for `inflexa prov verify-file <path> [--key <file|fingerprint>] [--allow-untrusted]`:
 * verify an exported provenance file against its `.sig.json` attestation and origin trust pins.
 * No database or analysis row needed — a colleague who receives the exported files can run this.
 */
export async function runVerifyFile(path: string, options: VerifyExportFileOptions = {}): Promise<void> {
    if (!existsSync(path)) fail(`File not found: ${path}`);
    if (options.key !== undefined && options.allowUntrusted === true) {
        fail("Cannot combine --key with --allow-untrusted; choose either explicit key pinning or --allow-untrusted.");
    }

    const result = await verifyExportFile(path, options);
    if (!result) {
        console.log("No attestation found: the provenance file cannot be verified without a .sig.json attestation.");
        process.exitCode = 1;
        return;
    }
    console.log(formatVerifyResult(result));
    if (result.status === "untrusted-key") {
        console.log(`To pin this signer key, run:\n  inflexa prov key trust <name> ${result.actualFingerprint}`);
        console.log("To verify cryptographic integrity without origin pinning, re-run with --allow-untrusted.");
    }
    if (
        result.status === "tampered" ||
        result.status === "untrusted-key" ||
        result.status === "incomplete" ||
        result.status === "invalid-attestation" ||
        result.status === "invalid-key" ||
        result.status === "verify-error"
    ) {
        process.exitCode = 1;
    }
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
