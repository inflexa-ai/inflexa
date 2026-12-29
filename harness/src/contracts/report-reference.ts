/**
 * A reference binds a report block to the evidence that justifies it. It is the one canonical way a
 * block points at a value, a table, a derived quantity, or an external source.
 *
 * The reference lives here, in `contracts/`, because a consumer reads it back after a run. The consumer
 * imports this module without the harness's own dependencies, thus it holds a reference as plain data.
 *
 * Resolution reads the evidence again at render time. The `assert` field is the authored belief, and
 * the resolver matches the fresh read against it.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

/**
 * The shape of a content hash, as lowercase `algorithm:hex`, for example `sha256:9f86d0...`. The
 * resolver compares this text against a fresh read with exact string equality, and the producer emits
 * lowercase only. Thus the pattern rejects an uppercase hex digit, which would pass a case-insensitive
 * match here but never resolve against the lowercase producer.
 */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the hash shape is algorithm:hex with lowercase hex only; the case rule is what makes the exact equality comparison resolve.
const HASH_PATTERN = /^[a-z0-9]+:[0-9a-f]+$/;

/**
 * The pin that ties an artifact reference to one immutable file. It names the analysis-relative path and
 * the content hash, and it can name the run that made the file. The optional `snapshot` names a
 * point-in-time copy when a host keeps one.
 *
 * `path` is the path of an output of the analysis (`cortex_outputs`), and it is unique in the analysis. Thus the path
 * spans the whole analysis and it already holds the run segment for a run output, for example
 * `runs/{runId}/{stepId}/output/de.csv`.
 */
const artifactPinShape = {
    run: z.string().min(1).optional().describe("The analysis run id that produced the artifact. It is absent for a file that no run produced."),
    path: z.string().min(1).describe("The analysis-relative path of the artifact, the path of its item."),
    hash: z.string().regex(HASH_PATTERN).describe("The content hash as `algorithm:hex`, for example `sha256:...`."),
    snapshot: z.string().optional().describe("An optional point-in-time snapshot id."),
};

/**
 * The authored belief about the one value that a reference resolves to. `tolerance` gives the permitted
 * numeric difference.
 *
 * `value` is mandatory, thus an assert that asserts nothing is unrepresentable. A `tolerance` alone has
 * nothing to compare against, and an empty assert reads as a belief that the resolver silently ignores.
 *
 * There is no hash field here. An artifact reference already pins `hash`, and resolution compares that
 * pin against the fresh read and gives `hash-mismatch`. A second hash in the assert would compare the
 * reference against itself, thus it adds no evidence.
 */
const AssertValueSchema = z.strictObject({
    value: z.union([z.string(), z.number()]).describe("The value the author expects at resolution time."),
    tolerance: z.number().optional().describe("The permitted absolute difference for a numeric match."),
});

/**
 * The display hints that every reference kind can carry. `unit` and `format` tell a renderer how to show
 * the resolved value.
 */
const displayShape = {
    unit: z.string().optional().describe("The unit of the resolved value, for example `%` or `kb`."),
    format: z.string().optional().describe("A display format hint for the resolved value."),
};

/**
 * The address of exactly one value inside an artifact. `column` names the field. Exactly one of
 * `rowFilter` or `row` selects the row. The refine makes the "exactly one" rule a parse failure, and
 * not a separate check that runs later.
 */
const LocatorSchema = z
    .strictObject({
        column: z.string().describe("The column that holds the value."),
        rowFilter: z
            .strictObject({
                column: z.string(),
                op: z.literal("eq"),
                value: z.union([z.string(), z.number()]),
            })
            .optional()
            .describe("The documented default: the row where a column equals a value."),
        row: z.number().int().nonnegative().optional().describe("A fixed row index. Use it only for an artifact with a stable row order."),
    })
    .refine((v) => (v.rowFilter !== undefined) !== (v.row !== undefined), {
        message: "A locator needs exactly one of `rowFilter` or `row`.",
    });

/**
 * A reference to one scalar value inside an artifact, addressed by a locator. It resolves to a scalar,
 * thus it carries the value assert.
 */
export const ArtifactValueReferenceSchema = z.strictObject({
    kind: z.literal("artifact-value"),
    ...artifactPinShape,
    locator: LocatorSchema.describe("The address of the one value that this reference binds."),
    assert: AssertValueSchema.optional().describe("The authored belief that resolution matches against."),
    ...displayShape,
});

/**
 * What one column of a table holds, as a closed set of five.
 *
 * A meaning states the content of the column. It is not a format: the design source keeps the one rule for
 * how each meaning reads on the page, thus no block carries a format field.
 */
export const ColumnMeaningSchema = z.enum(["p-value", "effect", "count", "identifier", "category"]);

/**
 * The row bound of a whole-table binding: the top rows by one column.
 *
 * The bound is content and not presentation. The resolution applies it, thus the resolved table, the
 * rendered card, the staged data, and the gate all read one bounded set.
 */
export const RowBoundSchema = z.strictObject({
    column: z.string().min(1).describe("The column that ranks the rows. The artifact must hold it, and the bound refuses a name that it does not."),
    count: z
        .number()
        .int()
        .positive()
        .describe("How many rows to keep. The bound takes the first rows of the ranked order, and a `bar` chart with no `orderBy` draws its bars in it."),
    order: z
        .enum(["desc", "asc"])
        .optional()
        .describe(
            "The rank direction. Omit it for `desc`, which keeps the largest values. Use `asc` for a column where the smallest value ranks first, such as a p-value.",
        ),
});

/**
 * A reference to a whole table artifact. It carries no locator, because it binds every row.
 *
 * It carries no assert. A table is not one value, thus the only belief that an author can hold about it
 * is its bytes, and the pinned `hash` already carries that belief.
 *
 * The two declaration maps state what the columns are and what to call them. They ride the whole-table
 * binding, thus one declaration serves the table block and the chart block alike.
 */
export const ArtifactTableReferenceSchema = z.strictObject({
    kind: z.literal("artifact-table"),
    ...artifactPinShape,
    rowBound: RowBoundSchema.optional().describe(
        "The primary size control of a table: the top rows by one column. Bind the whole artifact and bound it here, and never bind a pre-cut copy of the file. A binding with no bound resolves every row of the artifact.",
    ),
    columns: z.array(z.string()).optional().describe("An optional column subset to render. Omit to bind every column."),
    columnMeanings: z
        .record(z.string(), ColumnMeaningSchema)
        .optional()
        .describe(
            "What each column holds, keyed by the raw column name. A meaning is the content of the column, and it is not a format: `p-value` is a probability, `effect` is a signed magnitude such as a fold change, `count` is a whole tally, `identifier` is a name that is written with digits, and `category` is a label. You read the artifact, thus you know which column is which. Declare the columns that you know, and omit the rest. A key that names no column of the artifact has no effect.",
        ),
    columnLabels: z
        // A label replaces the column name on the page. Empty text names nothing, thus it would blank the
        // header and the axis title. Omit the key instead, which is the way to declare no label.
        .record(z.string(), z.string().min(1))
        .optional()
        .describe(
            "The display name of each column, keyed by the raw column name. A label names what the column measures, for example `Adjusted p-value` for `padj`. The page shows the label in the table header and in the axis title, and the raw name stays on hover. Name the raw column, never a transform of it: the header shows the raw values, and a chart channel with a transform states the transform on its axis itself, for example `log10(Normalized count)`. A key that names no column of the artifact has no effect.",
        ),
    ...displayShape,
});

/**
 * A reference to a whole artifact file, for example an image. It carries no locator and no columns,
 * because a file is pinned whole and has no addressable cell inside it. It carries no assert, for the
 * same reason as a table reference.
 */
export const ArtifactFileReferenceSchema = z.strictObject({
    kind: z.literal("artifact-file"),
    ...artifactPinShape,
    ...displayShape,
});

/**
 * A reference to an external source, addressed by an external identifier. It resolves to the prefixed
 * key, thus its assert compares against that key and carries no hash.
 */
export const CitationReferenceSchema = z.strictObject({
    kind: z.literal("citation"),
    idKind: z.enum(["doi", "pmid", "arxiv"]).describe("The external identifier space."),
    id: z.string().describe("The external identifier value."),
    raw: z.string().describe("The original citation text."),
    assert: z
        .strictObject({
            // The value is a string and not the wider scalar union of a value assert. Resolution gives the
            // key as text, thus a number here can never match and the schema would admit a belief that
            // always fails.
            value: z.string().describe("The expected citation key in the prefixed `idKind:id` form, for example `pmid:12345`, and not the bare id."),
        })
        .optional()
        .describe("The authored belief about the citation key that resolution gives."),
    ...displayShape,
});

/**
 * The one reference kind that a derivation can consume.
 *
 * The arithmetic needs a scalar, and `artifact-value` is the only reference that resolves to one without
 * itself being a derivation. A table, a file, and a citation resolve to something else, thus each is
 * unrepresentable here rather than a parse that succeeds and then always fails at resolution. A
 * derivation is out of the set too, thus a derivation over a derivation stays unrepresentable.
 */
export const DerivationInputReferenceSchema = ArtifactValueReferenceSchema;

/**
 * A reference to a value computed from other references. Each of the three operations takes two inputs,
 * thus `inputs` holds exactly two scalar-resolving references and no other count is representable. The
 * result is computed and not artifact-backed, thus its assert carries the value fields only.
 */
export const DerivationReferenceSchema = z.strictObject({
    kind: z.literal("derivation"),
    op: z
        .enum(["ratio", "delta", "pctChange"])
        .describe(
            "The operation over the two inputs `a` and `b`: `ratio` gives `a / b`, `delta` gives `a - b`, and `pctChange` gives `(a - b) / b` as a fraction and not as a percent. A change of one half resolves to 0.5, thus an `assert.value` states the fraction and a `unit` of `%` is a display hint only.",
        ),
    inputs: z
        .array(DerivationInputReferenceSchema)
        .length(2)
        .describe("The two input references. Each operation takes exactly two, and each one must resolve to a scalar."),
    assert: AssertValueSchema.optional().describe("The authored belief that resolution matches against."),
    ...displayShape,
});

/** The full reference union. A block binds to one of these. */
export const ReferenceSchema = z.discriminatedUnion("kind", [
    ArtifactValueReferenceSchema,
    ArtifactTableReferenceSchema,
    ArtifactFileReferenceSchema,
    DerivationReferenceSchema,
    CitationReferenceSchema,
]);

/**
 * The references that resolve to one scalar value. A metric's value slot admits only these, thus no
 * numeric literal can sit in the slot: the type admits a reference only.
 */
export const ScalarReferenceSchema = z.discriminatedUnion("kind", [ArtifactValueReferenceSchema, DerivationReferenceSchema]);

/**
 * The reason that a reference did not resolve.
 *
 * Two of the reasons are easy to confuse. `artifact-missing` means that the snapshot holds no entry for
 * the path. `unreadable-artifact` means that the entry exists, and that the resolver cannot read the
 * artifact as a table. Two conditions give the second reason. The file type refuses a read of a cell, or
 * the bytes are unrecoverable.
 *
 * `extraction-unavailable` means that the host read cannot give the cells: the file is over the cap of the
 * host read, a parse fault stopped it, or its extension names no tabular format. No other reader exists.
 */
export const UnresolvedReasonSchema = z.enum([
    "artifact-missing",
    "hash-mismatch",
    "locator-out-of-range",
    "ambiguous-match",
    "assertion-failed",
    "unreadable-artifact",
    "extraction-unavailable",
]);

/**
 * The reference of a refusal.
 *
 * The validate, finish, and resolver paths refuse a reference that parsed, so it rides as a `Reference`.
 * The hash stamp runs before the parse, so its refusal carries the object as the author wrote it: a pinned
 * kind and a path, with every other field unvalidated author text. One type carries both, and no consumer
 * re-derives which arm a refusal holds.
 */
export const AuthoredPinRecordSchema = z.looseObject({
    kind: z.enum(["artifact-value", "artifact-table", "artifact-file"]),
    path: z.string(),
});

/** A reference that resolution could not bind, with the reason and an optional detail. */
export const UnresolvedReferenceSchema = z.strictObject({
    reference: z.union([ReferenceSchema, AuthoredPinRecordSchema]),
    reason: UnresolvedReasonSchema,
    detail: z.string().optional(),
});

export type ArtifactValueReference = z.infer<typeof ArtifactValueReferenceSchema>;
export type ArtifactTableReference = z.infer<typeof ArtifactTableReferenceSchema>;
export type RowBound = z.infer<typeof RowBoundSchema>;
export type ColumnMeaning = z.infer<typeof ColumnMeaningSchema>;
export type ArtifactFileReference = z.infer<typeof ArtifactFileReferenceSchema>;
export type CitationReference = z.infer<typeof CitationReferenceSchema>;
export type DerivationInputReference = z.infer<typeof DerivationInputReferenceSchema>;
export type DerivationReference = z.infer<typeof DerivationReferenceSchema>;
export type Reference = z.infer<typeof ReferenceSchema>;
export type ScalarReference = z.infer<typeof ScalarReferenceSchema>;
export type UnresolvedReason = z.infer<typeof UnresolvedReasonSchema>;
export type AuthoredPinRecord = z.infer<typeof AuthoredPinRecordSchema>;
export type UnresolvedReference = z.infer<typeof UnresolvedReferenceSchema>;

/**
 * The declaration that a binding holds for one column, or `undefined` when it holds none.
 *
 * A key that names no column of the artifact never reaches this reader, thus a stale declaration after a
 * re-derivation has no effect. The reader takes an own key alone. Thus a column that carries the name of a
 * member of the object prototype gives no value, and the declared type stays true at runtime.
 */
export function declaredForColumn<T>(declarations: Record<string, T> | undefined, column: string): T | undefined {
    if (declarations === undefined || !Object.prototype.hasOwnProperty.call(declarations, column)) {
        return undefined;
    }
    return declarations[column];
}

/** The URI scheme and version for a serialized reference. The payload after it is opaque. */
const REFERENCE_URI_PREFIX = "inflexa-ref:v1:";

/** The alphabet of a non-empty base64url payload. `atob` also accepts white space and the characters of plain base64. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the base64url alphabet check, which `atob` does not make.
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/** The base64url text of the UTF-8 bytes of a text. A browser calls it, thus it uses no `Buffer`. */
function toBase64Url(text: string): string {
    let binary = "";
    for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** The text whose UTF-8 bytes a base64url text holds. A length that no byte sequence gives throws. */
function fromBase64Url(payload: string): string {
    const binary = atob(payload.replaceAll("-", "+").replaceAll("_", "/"));
    return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

/** The module imports no value from outside `contracts/`, so the generic record schema lives here. */
const UnknownRecordSchema = z.record(z.string(), z.unknown());

/**
 * Sort the keys of every object so that serialization is deterministic. An array keeps its order,
 * because the order of a derivation's inputs carries meaning.
 */
function sortKeysDeep(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(sortKeysDeep);
    }
    const parsedRecord = UnknownRecordSchema.safeParse(value);
    if (!parsedRecord.success) return value;
    const record = parsedRecord.data;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
        sorted[key] = sortKeysDeep(record[key]);
    }
    return sorted;
}

/**
 * The citation key of an external id, in the prefixed `idKind:id` form. A DOI is case-insensitive, thus
 * its key is lower case: an author can type a DOI in any case, and the pin, the resolver, and the
 * renderer then read one key.
 */
export function citationKey(idKind: CitationReference["idKind"], id: string): string {
    return idKind === "doi" ? `doi:${id.toLowerCase()}` : `${idKind}:${id}`;
}

/** A citation key in the prefixed form, with a DOI key in lower case. A text with no known prefix is kept as it is. */
export function normalizeCitationKey(key: string): string {
    return key.startsWith("doi:") ? key.toLowerCase() : key;
}

/**
 * Serialize a reference to a canonical URI.
 *
 * The payload is an opaque base64url of the canonical JSON, and not a structured URI with a field for
 * each property. The reference object is the source of truth. A structured URI re-parses field by
 * field, and it drifts from the object as the shape grows. An opaque payload cannot drift, because it
 * round-trips the whole object.
 */
export function serializeReference(reference: Reference): string {
    const json = JSON.stringify(sortKeysDeep(reference));
    return REFERENCE_URI_PREFIX + toBase64Url(json);
}

/**
 * The reason that a reference URI did not parse. Each of the four modes is distinct: a wrong prefix, a
 * payload that is empty or holds a character outside the base64url alphabet, JSON that does not parse,
 * and a value that the schema rejects. A caller reads the `kind` to tell them apart. `detail` carries no
 * secret, thus a schema mismatch gives the kind alone.
 */
export type ParseReferenceError = {
    kind: "bad-prefix" | "invalid-payload" | "invalid-json" | "schema-mismatch";
    detail?: string;
};

/**
 * Parse a reference URI. Each failure mode gives its own `Err` `kind`, thus a caller tells a wrong
 * prefix from malformed bytes, malformed JSON, and a schema mismatch. This function never throws, thus a
 * caller treats a failed parse as a normal condition.
 */
export function parseReference(uri: string): Result<Reference, ParseReferenceError> {
    if (!uri.startsWith(REFERENCE_URI_PREFIX)) {
        return err({ kind: "bad-prefix" });
    }
    const payload = uri.slice(REFERENCE_URI_PREFIX.length);
    if (!BASE64URL_PATTERN.test(payload)) {
        return err({ kind: "invalid-payload" });
    }
    let json: string;
    try {
        json = fromBase64Url(payload);
    } catch {
        return err({ kind: "invalid-payload" });
    }
    let decoded: unknown;
    try {
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- contracts/ imports no value from lib/, and ReferenceSchema checks the result on the next line.
        decoded = JSON.parse(json);
    } catch {
        return err({ kind: "invalid-json" });
    }
    const parsed = ReferenceSchema.safeParse(decoded);
    return parsed.success ? ok(parsed.data) : err({ kind: "schema-mismatch" });
}
