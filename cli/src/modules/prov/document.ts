import { randomUUIDv7 } from "bun";
import { err, ok, Result } from "neverthrow";
import type { BuiltinProvFormat } from "@inflexa-ai/tsprov";
import { createProvDocumentModel, PROV_UNIFY_OPTIONS, type ProvDocumentModel, type ProvSubject } from "@inflexa-ai/prov-kernel";
import type { Analysis } from "../../types/analysis.ts";
import type { DbError } from "../../db/errors.ts";
import { getAnalysis, getAnalysisProvenance } from "../../db/primary_query.ts";

// The cli's construction of the kernel document model, plus the cli-specific serialization that
// reads the stored column. The dialect itself — QName derivation, statement builders, unify
// policy — is `@inflexa-ai/prov-kernel`'s; nothing here appends a core statement.

/**
 * The cli's historical QName digest: `Bun.hash(s).toString(36)`. Every file/command/model-agent QName in
 * an existing local document embeds this derivation, and documents are immutable and signed —
 * switching to the kernel's default digest would fork the identifier space, so re-emission after
 * an upgrade would mint new QNames for the same files and `unified()` would keep both. Pinned by
 * the kernel-compat fixture test; never change this expression.
 */
export function cliProvDigest(s: string): string {
    return Bun.hash(s).toString(36);
}

/**
 * The one document model every cli producer and reader shares. `digest` is the continuity-pinned
 * historical derivation above; `mintActionId` keeps lifecycle action ids on the cli's single
 * time-sortable id scheme (`randomUUIDv7`).
 */
export const provModel = createProvDocumentModel({ digest: cliProvDigest, mintActionId: randomUUIDv7 });

/** The kernel subject for an analysis — the identity fields its PROV subject entity carries. */
export function provSubject(analysis: Analysis): ProvSubject {
    return { analysisId: analysis.id, name: analysis.name, slug: analysis.slug };
}

/** The document of the stored text `json`. A `null` text gives a document that holds only the analysis. */
export function loadStoredDocument(analysis: Analysis, json: string | null): ReturnType<ProvDocumentModel["loadDocument"]> {
    // The kernel takes an empty text as an absent one.
    if (json === "") return err({ type: "prov_corrupt", cause: new Error("the stored text is empty") });
    return provModel.loadDocument(provSubject(analysis), json);
}

/** Why a stored document did not become the text of a format. */
export type SerializeProvenanceError =
    | DbError
    /** The document holds a value that the format has no text for. PROV-JSON holds each value, PROV-N does not. */
    | { type: "unwritable_value"; cause: unknown };

/**
 * Load the stored PROV-JSON text `json` ({@link loadStoredDocument}) and write it in `format`. It uses the
 * last-write-wins merge of the flush ({@link PROV_UNIFY_OPTIONS}), so the export and the signed column resolve any
 * re-emitted record to the same survivor.
 */
export function convertProvenance(analysis: Analysis, json: string | null, format: BuiltinProvFormat): Result<string, SerializeProvenanceError> {
    return loadStoredDocument(analysis, json)
        .mapErr((e): SerializeProvenanceError => ({ type: "query_failed", op: "convertProvenance:deserialize", cause: e.cause }))
        .andThen((doc) =>
            Result.fromThrowable(
                () => doc.unified(PROV_UNIFY_OPTIONS).serialize(format),
                (cause): SerializeProvenanceError => ({ type: "unwritable_value", cause }),
            )(),
        );
}

/**
 * Serialize an analysis's provenance for export. For JSON format, returns the **exact stored bytes**
 * from the DB column — the same bytes the chain hash was computed over, so the export is verifiable
 * against the attestation. For other formats (PROV-N), deserializes and re-serializes into the target
 * format; this is a lossy conversion that cannot be verified against the chain hash (which is
 * always over the JSON form).
 */
export function serializeProvenance(analysis: Analysis, format: BuiltinProvFormat): Result<string, SerializeProvenanceError> {
    return getAnalysisProvenance(analysis.id).andThen((json): Result<string, SerializeProvenanceError> => {
        if (format === "json" && json !== null) return ok(json);
        if (json !== null) return convertProvenance(analysis, json, format);
        // Another process can delete the analysis at each moment. A new document in place of the stored one would then get a signature.
        return getAnalysis(analysis.id).andThen((row): Result<string, SerializeProvenanceError> =>
            row === null
                ? err({ type: "query_failed", op: "serializeProvenance", cause: new Error("the database does not have the analysis now") })
                : convertProvenance(analysis, null, format),
        );
    });
}
