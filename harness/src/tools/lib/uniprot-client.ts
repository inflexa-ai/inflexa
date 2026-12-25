/**
 * Pure async client functions for the UniProt REST API
 * (https://rest.uniprot.org/uniprotkb/).
 *
 * Absence policy: the OpenAPI document of UniProt marks no field as required,
 * and the API omits the key of an absent value. Thus a maybe-absent field
 * carries `.optional()`, not `.nullable()`.
 */

import { z } from "zod";

import { apiFetchValidated, describeApiError } from "./api-utils.js";
import { UNIPROT_BASE, UNIPROT_HEADERS } from "./uniprot-config.js";

/** One protein of a UniProtKB search. */
export type UniProtProtein = {
    accession: string;
    /** The UniProtKB ID, for example `BRCA1_HUMAN`. */
    uniProtkbId: string | null;
    proteinName: string | null;
    geneNames: string[];
    sequenceLength: number | null;
    /** The curated FUNCTION comment, trimmed to a readable length. */
    function: string | null;
    /** The distinct curated subcellular locations, in the order UniProt lists them. */
    subcellularLocations: string[];
    /** True for a Swiss-Prot entry, false for a TrEMBL entry. */
    reviewed: boolean;
};

const SEARCH_FIELDS = ["accession", "id", "protein_name", "gene_names", "length", "cc_function", "cc_subcellular_location"].join(",");

/** A FUNCTION comment runs to several hundred words; this is what one answer carries. */
const MAX_FUNCTION_CHARS = 1200;

/**
 * `entryType` reads `UniProtKB reviewed (Swiss-Prot)` or
 * `UniProtKB unreviewed (TrEMBL)`. The unreviewed value HOLDS the reviewed one
 * as a substring, thus the negative test must run first. A test for `reviewed`
 * alone answers true for every entry of either kind.
 */
const REVIEWED_ENTRY_TYPE = "reviewed";
const UNREVIEWED_ENTRY_TYPE = "unreviewed";

/** Is the entry a curated Swiss-Prot record, as opposed to a machine-annotated TrEMBL one? */
function isReviewedEntry(entryType: string | undefined): boolean {
    const value = (entryType ?? "").toLowerCase();
    if (value.includes(UNREVIEWED_ENTRY_TYPE)) return false;
    return value.includes(REVIEWED_ENTRY_TYPE);
}

const SearchCommentSchema = z.object({
    commentType: z.string().optional(),
    texts: z.array(z.object({ value: z.string().optional() })).optional(),
    subcellularLocations: z.array(z.object({ location: z.object({ value: z.string().optional() }).optional() })).optional(),
});

const ProteinNameSchema = z.object({ fullName: z.object({ value: z.string().optional() }).optional() });

/**
 * One result row of `uniprotkb/search`. UniProt omits the key of an absent value,
 * thus every field carries `.optional()` and none carries `.nullable()`.
 *
 * A TrEMBL row can carry `submissionNames` in place of `recommendedName`
 * (`X5D778` is one), thus the name reader falls back rather than reporting the
 * protein as unnamed.
 */
export const UniProtSearchResultSchema = z.object({
    primaryAccession: z.string().optional(),
    uniProtkbId: z.string().optional(),
    entryType: z.string().optional(),
    proteinDescription: z
        .object({
            recommendedName: ProteinNameSchema.optional(),
            submissionNames: z.array(ProteinNameSchema).optional(),
        })
        .optional(),
    genes: z.array(z.object({ geneName: z.object({ value: z.string().optional() }).optional() })).optional(),
    sequence: z.object({ length: z.number().optional() }).optional(),
    comments: z.array(SearchCommentSchema).optional(),
});

/** The search envelope. It is exported so that the golden-fixture table drives it. */
export const UniProtSearchResponseSchema = z.object({
    results: z.array(UniProtSearchResultSchema).optional(),
});

type UniProtSearchResult = z.infer<typeof UniProtSearchResultSchema>;

/** Read the protein name, preferring the recommended name over a submitted one. */
function extractProteinName(raw: UniProtSearchResult): string | null {
    const description = raw.proteinDescription;
    const recommended = description?.recommendedName?.fullName?.value?.trim();
    if (recommended) return recommended;
    for (const submitted of description?.submissionNames ?? []) {
        const value = submitted.fullName?.value?.trim();
        if (value) return value;
    }
    return null;
}

/** Read the first FUNCTION comment, capped at {@link MAX_FUNCTION_CHARS}. */
function extractFunctionText(raw: UniProtSearchResult): string | null {
    for (const comment of raw.comments ?? []) {
        if (comment.commentType !== "FUNCTION") continue;
        for (const text of comment.texts ?? []) {
            const value = text.value?.trim();
            if (value) return value.length > MAX_FUNCTION_CHARS ? `${value.slice(0, MAX_FUNCTION_CHARS)}…` : value;
        }
    }
    return null;
}

/**
 * Read the distinct subcellular locations. UniProt splits them over more than
 * one SUBCELLULAR LOCATION comment, and it repeats a location across them, thus
 * the reader collects across every comment and keeps the first occurrence only.
 */
function extractSubcellularLocations(raw: UniProtSearchResult): string[] {
    const locations: string[] = [];
    const seen = new Set<string>();
    for (const comment of raw.comments ?? []) {
        if (comment.commentType !== "SUBCELLULAR LOCATION") continue;
        for (const entry of comment.subcellularLocations ?? []) {
            const value = entry.location?.value?.trim();
            if (!value || seen.has(value)) continue;
            seen.add(value);
            locations.push(value);
        }
    }
    return locations;
}

function toProtein(raw: UniProtSearchResult): UniProtProtein {
    return {
        accession: raw.primaryAccession ?? "",
        uniProtkbId: raw.uniProtkbId ?? null,
        proteinName: extractProteinName(raw),
        geneNames: (raw.genes ?? []).flatMap((gene) => {
            const name = gene.geneName?.value;
            return name ? [name] : [];
        }),
        sequenceLength: raw.sequence?.length ?? null,
        function: extractFunctionText(raw),
        subcellularLocations: extractSubcellularLocations(raw),
        reviewed: isReviewedEntry(raw.entryType),
    };
}

/**
 * The accession forms that UniProt itself documents: the six-character form and
 * the ten-character form, with an optional isoform suffix.
 *
 * The shape does NOT tell an accession from a gene symbol, because the two
 * spaces overlap: `P2RY12`, `B3GAT1`, and their siblings are real gene symbols
 * that match this form. Thus the match decides only whether the `accession:`
 * clause is SAFE to send, never which space the query names.
 */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the full UniProt accession grammar, both entry-class arms with the optional isoform suffix; the shape overlap with gene symbols is why the match decides safety only.
const ACCESSION_RE = /^(?:[OPQ][0-9][A-Z0-9]{3}[0-9]|[A-NR-Z][0-9](?:[A-Z][A-Z0-9]{2}[0-9]){1,2})(?:-\d+)?$/i;

/**
 * Can the query ride in an `accession:` clause?
 *
 * UniProt validates the value of that clause, and it answers HTTP 400 for a
 * value that is not accession-shaped. Thus a plain symbol such as `BRCA1` must
 * never reach one, because the 400 fails the whole request.
 */
export function isUniProtAccession(query: string): boolean {
    return ACCESSION_RE.test(query.trim());
}

/**
 * Build the UniProtKB query.
 *
 * The organism filter and the reviewed filter narrow an ambiguous SYMBOL
 * search. An accession is a unique key, thus the filters must not reach it: a
 * lookup of `P02769` under the human default would otherwise answer nothing,
 * although the accession names bovine serum albumin.
 *
 * An accession-shaped input is ambiguous, because the two identifier spaces
 * overlap. Such an input searches both, and the unfiltered accession clause is
 * OR-ed with the filtered symbol clause. An input that is not
 * accession-shaped searches the symbol space alone.
 *
 * The accession side carries `active:true`, and that is the one filter it
 * takes. A deleted accession still answers an `accession:` query, as an
 * `Inactive` row with no name and no function, and `UniProtProtein` has no
 * field for the deletion reason. `B3GAT1` is such a case: the gene symbol also
 * names a deleted TrEMBL accession, thus without the filter the answer holds
 * the human protein and a hollow second row.
 */
function buildSearchQuery(query: string, organismId: number | undefined, reviewedOnly: boolean): string {
    const symbolClauses = [`gene_exact:${query}`];
    if (organismId !== undefined) symbolClauses.push(`organism_id:${organismId}`);
    if (reviewedOnly) symbolClauses.push("reviewed:true");
    const symbolQuery = symbolClauses.join(" AND ");

    if (!isUniProtAccession(query)) return symbolQuery;
    return `((accession:${query} AND active:true) OR (${symbolQuery}))`;
}

export type SearchProteinsOptions = {
    /** NCBI taxonomy id; omit to search every organism. */
    organismId?: number;
    /** Swiss-Prot only when true (the default), Swiss-Prot and TrEMBL when false. */
    reviewedOnly?: boolean;
    /** Max rows returned. */
    limit?: number;
};

export type SearchProteinsResult = {
    proteins: UniProtProtein[];
    /** True when UniProt held at least one row beyond `limit`. */
    hasMore: boolean;
};

/**
 * Search UniProtKB for a protein by gene symbol or by accession.
 *
 * An unknown query is HTTP 200 with `{"results":[]}`, never a 404, thus the
 * empty result is an ordinary answer and never an error. The request asks for
 * one row beyond `limit`, because UniProt reports its match count in the
 * `x-total-results` header and `apiFetch` exposes no header. The extra row is
 * what separates a trimmed answer from a complete one.
 */
export async function searchProteins(query: string, opts: SearchProteinsOptions = {}): Promise<SearchProteinsResult> {
    const { organismId, reviewedOnly = true, limit = 10 } = opts;
    const trimmed = query.trim();

    const params = new URLSearchParams({
        query: buildSearchQuery(trimmed, organismId, reviewedOnly),
        fields: SEARCH_FIELDS,
        format: "json",
        size: String(limit + 1),
    });
    const res = await apiFetchValidated(`${UNIPROT_BASE}/uniprotkb/search?${params.toString()}`, UniProtSearchResponseSchema, { headers: UNIPROT_HEADERS });
    if (res.isErr()) throw new Error(describeApiError(res.error));

    const rows = res.value.results ?? [];
    return { proteins: rows.slice(0, limit).map(toProtein), hasMore: rows.length > limit };
}
