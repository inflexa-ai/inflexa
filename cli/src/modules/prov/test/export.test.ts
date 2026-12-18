import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditProvPhi, type ProvAttestation, type ProvSigningError } from "@inflexa-ai/prov-kernel";
import { err, errAsync, ok, okAsync } from "neverthrow";
import { z } from "zod";

import type { ProvDocumentReadError } from "../document.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import type { WorkspaceError } from "../../analysis/output.ts";
import { exportAnalysisProvenance, type ExportProvenanceOpts } from "../export.ts";
import { parsedJson } from "../../../test_support/json.ts";

// The export's ordering is only observable on disk: "signed before written" and "written then signed"
// differ solely in what survives a signing failure. These drive the real `mkdir`/`writeFile` against a
// temp directory for that reason — a recorded call list would prove the calls happened in an order,
// not that a failure left the destination untouched.
describe("exportAnalysisProvenance", () => {
    const ANALYSIS = buildAnalysis();
    const DOCUMENT = '{"prefix":{},"entity":{}}';
    const ATTESTATION: ProvAttestation = {
        payloadType: "application/json; profile=prov-json",
        payloadDigestAlgorithm: "SHA-256",
        payloadDigest: "8f43",
        payloadDigestMethod: "verbatim",
        signatureAlgorithm: "Ed25519",
        signature: "3a91",
        publicKey: { kty: "OKP", crv: "Ed25519", x: "abc" },
    };

    let root: string;
    let out: string;
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "inflexa-prov-export-"));
        // Deliberately NOT created: the export's own `mkdir` is what brings it into being, so its
        // absence afterwards proves nothing was written rather than merely that a file is missing.
        out = join(root, "analyses", "alpha");
    });
    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    /** The three edges, with the signature outcome the case is about. */
    function opts(attestation: ExportProvenanceOpts["buildAttestation"]): ExportProvenanceOpts {
        return {
            resolveOutputDir: () => okAsync<string, WorkspaceError>(out),
            serializeProvenance: () => ok<string, ProvDocumentReadError>(DOCUMENT),
            buildAttestation: attestation,
        };
    }

    test("a signing failure writes neither the document nor the attestation", async () => {
        const failure = (
            await exportAnalysisProvenance(
                ANALYSIS,
                "json",
                undefined,
                opts(() => Promise.resolve(err<ProvAttestation, ProvSigningError>({ type: "keypair_race_lost" }))),
            )
        )._unsafeUnwrapErr();

        expect(failure).toEqual({ type: "signing", error: { type: "keypair_race_lost" } });
        expect(existsSync(join(out, "provenance.json"))).toBe(false);
        expect(existsSync(join(out, "provenance.json.sig.json"))).toBe(false);
        // Nothing at all, not even the directory the write would have needed: an unsigned document
        // beneath a notice claiming provenance is never exported unsigned is the failure being fixed.
        expect(existsSync(out)).toBe(false);
    });

    test("a successful signature writes the document and its attestation together", async () => {
        const exported = await exportAnalysisProvenance(
            ANALYSIS,
            "json",
            undefined,
            opts(() => Promise.resolve(ok<ProvAttestation, ProvSigningError>(ATTESTATION))),
        );

        const path = join(out, "provenance.json");
        expect(exported._unsafeUnwrap()).toEqual({ path, attestationPath: `${path}.sig.json` });
        expect(readFileSync(path, "utf8")).toBe(DOCUMENT);
        const written: unknown = parsedJson(readFileSync(`${path}.sig.json`, "utf8"), z.json());
        expect(written).toEqual(ATTESTATION);
    });

    test("a PROV-N export is never signed: the attestation claims the PROV-JSON payload type", async () => {
        let signed = false;
        const exported = await exportAnalysisProvenance(
            ANALYSIS,
            "provn",
            undefined,
            opts(() => {
                signed = true;
                return Promise.resolve(ok<ProvAttestation, ProvSigningError>(ATTESTATION));
            }),
        );

        expect(exported._unsafeUnwrap()).toEqual({ path: join(out, "provenance.provn") });
        expect(signed).toBe(false);
        expect(existsSync(join(out, "provenance.provn.sig.json"))).toBe(false);
    });

    test("an `output` path is written as given, and the workspace is not resolved for it", async () => {
        const output = join(root, "elsewhere.json");
        const exported = await exportAnalysisProvenance(ANALYSIS, "json", output, {
            ...opts(() => Promise.resolve(ok<ProvAttestation, ProvSigningError>(ATTESTATION))),
            resolveOutputDir: () => errAsync<string, WorkspaceError>({ type: "workspace_unavailable", message: "not writable" }),
        });

        expect(exported._unsafeUnwrap()).toEqual({ path: output, attestationPath: `${output}.sig.json` });
        expect(readFileSync(output, "utf8")).toBe(DOCUMENT);
    });

    test("deidentify strips inflexa:email and replaces user agent QName before signing", async () => {
        const docWithEmail = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            entity: { "inflexa:analysis-a1": { "prov:type": "inflexa:Analysis", "inflexa:name": "Study" } },
            agent: { "inflexa:agent-user-alice_hospital_org": { "prov:type": "prov:Person", "inflexa:email": "alice@hospital.org" } },
            wasAttributedTo: { "_:id1": { "prov:entity": "inflexa:analysis-a1", "prov:agent": "inflexa:agent-user-alice_hospital_org" } },
        });
        let signedDoc = "";
        const exported = await exportAnalysisProvenance(
            ANALYSIS,
            "json",
            undefined,
            {
                resolveOutputDir: () => okAsync<string, WorkspaceError>(out),
                serializeProvenance: () => ok<string, ProvDocumentReadError>(docWithEmail),
                buildAttestation: (doc) => {
                    signedDoc = doc;
                    return Promise.resolve(ok<ProvAttestation, ProvSigningError>(ATTESTATION));
                },
            },
            { deidentify: true },
        );

        const path = join(out, "provenance.json");
        expect(exported._unsafeUnwrap()).toEqual({ path, attestationPath: `${path}.sig.json` });
        const written = readFileSync(path, "utf8");
        expect(written).toBe(signedDoc);
        expect(written).not.toContain("alice@hospital.org");
        expect(written).not.toContain("inflexa:email");
        expect(written).not.toContain("alice_hospital_org");
        expect(auditProvPhi(written)._unsafeUnwrap().passed).toBe(true);
    });

    test("deidentify with an invalid opaqueActorId fails before signing or writing", async () => {
        let signed = false;
        const failure = (
            await exportAnalysisProvenance(
                ANALYSIS,
                "json",
                undefined,
                {
                    resolveOutputDir: () => okAsync<string, WorkspaceError>(out),
                    serializeProvenance: () => ok<string, ProvDocumentReadError>(DOCUMENT),
                    buildAttestation: () => {
                        signed = true;
                        return Promise.resolve(ok<ProvAttestation, ProvSigningError>(ATTESTATION));
                    },
                },
                { deidentify: true, opaqueActorId: "bad@example.com" },
            )
        )._unsafeUnwrapErr();

        expect(failure.type).toBe("deidentify");
        expect(signed).toBe(false);
        expect(existsSync(out)).toBe(false);
    });
});
