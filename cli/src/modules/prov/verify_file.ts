import { existsSync, readFileSync } from "node:fs";
import { attestationSchema, verifyAttestation, type ProvAttestation } from "@inflexa-ai/prov-kernel";

import type { VerifyResult } from "../../types/prov.ts";
import { describeTrustedKeyError, resolveTrustedFingerprints } from "./trust.ts";

// The verification of an exported provenance file against its `.sig.json` attestation. It reads only
// local files (the export, its attestation, the local machine public key, and `prov_trusted_keys.json`)
// — no database, no server, no bus — thus a colleague who receives the export can run it standalone
// and the TUI client can import it directly without crossing the client/server boundary.

/** Options controlling origin key pinning during export verification. */
export type VerifyExportFileOptions = {
    /** Pin verification strictly to this single key file (public JWK / `prov_key.json` / `.sig.json`) or `sha256:<64 hex>` fingerprint. */
    readonly key?: string;
    /** Opt into cryptographic integrity verification without origin trust pinning. */
    readonly allowUntrusted?: boolean;
};

/** Parse a `.sig.json` attestation file, returning `null` on missing/corrupt/malformed. */
function readAttestation(sigPath: string): ProvAttestation | null {
    try {
        return JSON.parseWith(readFileSync(sigPath, "utf-8"), attestationSchema);
    } catch {
        return null;
    }
}

/**
 * Verify an exported provenance file against its `.sig.json` attestation. Shared by the CLI
 * `prov verify-file` action and the TUI "Verify provenance (export)" command.
 *
 * By default (no `--allow-untrusted`), fails closed unless the attestation's signer fingerprint
 * matches either `--key`, this machine's local signing key, or a pinned entry in
 * `prov_trusted_keys.json`. Cryptographic integrity is verified first so tampered files always
 * report `tampered`, never `untrusted-key`. A corrupt keyring fails closed with `verify-error`.
 */
export async function verifyExportFile(provPath: string, opts: VerifyExportFileOptions = {}): Promise<VerifyResult | null> {
    const sigPath = `${provPath}.sig.json`;
    if (!existsSync(sigPath)) return null;

    const attestation = readAttestation(sigPath);
    if (!attestation) return { status: "invalid-attestation", detail: `attestation at ${sigPath} is invalid or missing required fields` };

    let provJson: string;
    try {
        provJson = readFileSync(provPath, "utf-8");
    } catch {
        return { status: "tampered", detail: `provenance file at ${provPath} is missing or unreadable` };
    }

    if (opts.allowUntrusted === true && opts.key === undefined) {
        return verifyAttestation(provJson, attestation);
    }

    const trusted = resolveTrustedFingerprints(opts.key);
    if (trusted.isErr()) {
        return { status: "verify-error", detail: describeTrustedKeyError(trusted.error) };
    }
    return verifyAttestation(provJson, attestation, { trustedFingerprints: trusted.value });
}
