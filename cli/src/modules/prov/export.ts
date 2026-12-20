import { dirname, join } from "node:path";
import type { BuiltinProvFormat } from "@inflexa-ai/tsprov";
import { deidentifyProvDocument, PROV_UNIFY_OPTIONS, type DeidentifyProvError, type ProvAttestation, type ProvSigningError } from "@inflexa-ai/prov-kernel";
import { errAsync, ok, okAsync, ResultAsync, type Result } from "neverthrow";

import { mkdirResultAsync, writeFileResultAsync, type FsError } from "../../lib/fs.ts";
import type { Analysis } from "../../types/analysis.ts";
import { resolveOutputDir, type WorkspaceError } from "../analysis/output.ts";
import { provModel, provSubject, serializeVerifiedProvenance, type ProvDocumentReadError } from "./document.ts";
import { buildAttestation } from "./verify.ts";

// The export lives in the `prov` module. Its one cross-module import is `analysis/output.ts` for the
// default destination (the analysis's own `.inflexa` output folder); `output.ts` imports
// `anchor`/`env`, NOT `prov`, so this opens no dependency cycle back into `prov`.

/** Why an export wrote nothing, or wrote the document without its attestation. */
export type ExportProvenanceError =
    | { type: "output_dir"; error: WorkspaceError }
    /** Stored provenance is corrupt, quarantined, or rolled back; nothing was written. */
    | { type: "corrupt"; detail: string; cause?: unknown }
    /** Unsealed pending provenance events remain after flush; nothing was written. */
    | { type: "unsealed"; pendingCount: number; detail: string }
    | { type: "serialize"; cause: unknown }
    /** De-identification failed before signing, thus nothing was written. */
    | { type: "deidentify"; error: DeidentifyProvError }
    /** No signing key: provenance is never exported unsigned, thus nothing was written. */
    | { type: "signing"; error: ProvSigningError }
    | { type: "write"; path: string; cause: unknown }
    /** The document landed at `path`, but its attestation did not. */
    | { type: "attestation_write"; path: string; cause: unknown };

/** Where an export landed. `attestationPath` is absent for PROV-N. */
export type ExportedProvenance = { path: string; attestationPath?: string };

/** Controls optional pre-signing transformations on the exported PROV document. */
export type ExportProvenanceMode = {
    /** Strip `inflexa:email` and rewrite user agent QNames to opaque actor ids before signing. */
    readonly deidentify?: boolean;
    /** Optional caller-chosen opaque actor id used when `deidentify` is true. */
    readonly opaqueActorId?: string;
};

/** The edges the export reads through. A test replaces them, to assert the ORDER on disk without a signing key or an anchored workspace. */
export type ExportProvenanceOpts = {
    /** The default destination folder: the live workspace root of the analysis. */
    readonly resolveOutputDir: typeof resolveOutputDir;
    readonly serializeProvenance: (
        analysis: Analysis,
        format: BuiltinProvFormat,
    ) => Result<string, ProvDocumentReadError> | Promise<Result<string, ProvDocumentReadError>>;
    readonly buildAttestation: typeof buildAttestation;
};

/** The production {@link ExportProvenanceOpts}. */
export const DEFAULT_EXPORT_PROVENANCE_OPTS: ExportProvenanceOpts = {
    resolveOutputDir,
    serializeProvenance: serializeVerifiedProvenance,
    buildAttestation,
};

function mapReadError(error: ProvDocumentReadError): ExportProvenanceError {
    switch (error.type) {
        case "corrupt":
            return { type: "corrupt", detail: error.detail, cause: error.cause };
        case "unsealed":
            return { type: "unsealed", pendingCount: error.pendingCount, detail: error.detail };
        case "storage":
            return { type: "serialize", cause: error.cause };
        default: {
            const exhaustive: never = error;
            throw new Error(`unhandled prov read error: ${String(exhaustive)}`);
        }
    }
}

/**
 * Serialize the provenance of `analysis` to `output`, or to `provenance.<format>` in its output folder,
 * with the signed `.sig.json` attestation beside a JSON export. The caller flushes the recorder first.
 *
 * The attestation is built BEFORE either file is written, and a signing failure writes neither: an
 * unsigned document on disk would contradict the rule that provenance is never exported unsigned, and
 * the delete of an analysis exports on the user's behalf without being asked.
 *
 * When `mode.deidentify` is true, user agent QNames are rewritten to opaque ids and `inflexa:email` is
 * omitted BEFORE signing, so the exported file and its attestation verify cleanly with no user email.
 *
 * Only a JSON export gets an attestation. The attestation claims the PROV-JSON payload type, and PROV-N
 * is a lossy rendering that the chain hash does not cover.
 *
 * The signature makes THIS document tamper-evident: a verifier can prove that the exported JSON was not
 * altered after signing, and its artifact hashes are recomputed host-side from disk. It does NOT attest
 * that the lineage the document records is a faithful account of what untrusted code did: the
 * read/write/delete edges are self-reported by hooks inside the sandbox, at the uid of the workload.
 */
export function exportAnalysisProvenance(
    analysis: Analysis,
    format: BuiltinProvFormat,
    output: string | undefined,
    opts: ExportProvenanceOpts = DEFAULT_EXPORT_PROVENANCE_OPTS,
    mode: ExportProvenanceMode = {},
): ResultAsync<ExportedProvenance, ExportProvenanceError> {
    // An `output` path names a file in a folder that the caller chose, thus the workspace is not resolved for it.
    const destination: ResultAsync<string, ExportProvenanceError> =
        output === undefined
            ? opts
                  .resolveOutputDir(analysis)
                  .map((dir) => join(dir, `provenance.${format}`))
                  .mapErr((error): ExportProvenanceError => ({ type: "output_dir", error }))
            : okAsync(output);
    return destination
        .andThen((path) => serializeForExport(analysis, format, opts, mode).map((document) => ({ path, document })))
        .andThen(({ path, document }) =>
            signIfJson(document, format, opts).andThen((attestation) => writeExport(path, document, attestation, output === undefined)),
        );
}

function serializeForExport(
    analysis: Analysis,
    format: BuiltinProvFormat,
    opts: ExportProvenanceOpts,
    mode: ExportProvenanceMode,
): ResultAsync<string, ExportProvenanceError> {
    if (mode.deidentify !== true) {
        return ResultAsync.fromSafePromise(Promise.resolve(opts.serializeProvenance(analysis, format))).andThen((res) =>
            res.isOk() ? okAsync(res.value) : errAsync(mapReadError(res.error)),
        );
    }
    const deidOpts = mode.opaqueActorId === undefined ? {} : { opaqueActorId: mode.opaqueActorId };
    return ResultAsync.fromSafePromise(Promise.resolve(opts.serializeProvenance(analysis, "json")))
        .andThen((res) => (res.isOk() ? okAsync(res.value) : errAsync(mapReadError(res.error))))
        .andThen((rawJson) => deidentifyProvDocument(rawJson, deidOpts).mapErr((error): ExportProvenanceError => ({ type: "deidentify", error })))
        .andThen((deidJson): Result<string, ExportProvenanceError> => {
            if (format === "json") return ok(deidJson);
            return provModel
                .loadDocument(provSubject(analysis), deidJson)
                .map((doc) => doc.unified(PROV_UNIFY_OPTIONS).serialize(format))
                .mapErr((e): ExportProvenanceError => ({
                    type: "corrupt",
                    detail: "de-identified PROV-JSON could not be serialized to target format",
                    cause: e.cause,
                }));
        });
}

function signIfJson(document: string, format: BuiltinProvFormat, opts: ExportProvenanceOpts): ResultAsync<ProvAttestation | null, ExportProvenanceError> {
    if (format !== "json") return okAsync(null);
    return ResultAsync.fromSafePromise(opts.buildAttestation(document)).andThen((attestation) =>
        attestation.isOk() ? okAsync(attestation.value) : errAsync<ProvAttestation, ExportProvenanceError>({ type: "signing", error: attestation.error }),
    );
}

function writeExport(
    path: string,
    document: string,
    attestation: ProvAttestation | null,
    inWorkspace: boolean,
): ResultAsync<ExportedProvenance, ExportProvenanceError> {
    // The workspace folder is made here, after the signature, thus a signing failure leaves no folder
    // behind. The folder of an `output` path is not made: the caller chose it.
    const folder = inWorkspace ? mkdirResultAsync(dirname(path), "exportProvenance:mkdir") : okAsync<undefined, FsError>(undefined);
    return folder
        .andThen(() => writeFileResultAsync(path, document, "exportProvenance:write"))
        .mapErr((e): ExportProvenanceError => ({ type: "write", path, cause: e.cause }))
        .andThen((): ResultAsync<ExportedProvenance, ExportProvenanceError> => {
            if (attestation === null) return okAsync({ path });
            const attestationPath = `${path}.sig.json`;
            return writeFileResultAsync(attestationPath, JSON.stringify(attestation, null, 2), "exportProvenance:attestation")
                .map((): ExportedProvenance => ({ path, attestationPath }))
                .mapErr((e): ExportProvenanceError => ({ type: "attestation_write", path, cause: e.cause }));
        });
}
