import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { computePayloadDigest, signHexDigest } from "@inflexa-ai/prov-kernel";

import { verifyExportFile } from "../modules/prov/verify_file.ts";
import { awaitOk } from "./result.ts";

/** Write a validly signed `provenance.json` and its released-form `.sig.json` into `dir`, signed with a fresh key. */
export async function writeLegacyExport(dir: string): Promise<{ provPath: string; sigPath: string; provJson: string }> {
    const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const provJson = '{"entity":{"inflexa:analysis-legacy":{}}}';
    const digest = (await computePayloadDigest(provJson))._unsafeUnwrap();
    const signature = (await signHexDigest(kp.privateKey, digest))._unsafeUnwrap();
    const publicKey = await crypto.subtle.exportKey("jwk", kp.publicKey);
    const provPath = join(dir, "provenance.json");
    const sigPath = `${provPath}.sig.json`;
    writeFileSync(provPath, provJson, "utf8");
    writeFileSync(
        sigPath,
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
    return { provPath, sigPath, provJson };
}

/** What `inflexa prov verify-file` says about the bytes of the old document at `path`. A good signature gives `LEGACY_FORMAT` alone. */
export async function legacyReasonsOf(path: string): Promise<string[]> {
    const outcome = await awaitOk(verifyExportFile(path));
    if (outcome.kind !== "legacy") throw new Error(`no old document: ${outcome.kind}`);
    return outcome.verdict.results.bytes.reasons.map(({ code }) => code);
}
