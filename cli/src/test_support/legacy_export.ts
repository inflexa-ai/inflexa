import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { computePayloadDigest, signHexDigest } from "@inflexa-ai/prov-kernel";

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
