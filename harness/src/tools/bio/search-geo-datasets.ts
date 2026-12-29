/**
 * searchGeoDatasets — search NCBI GEO for public gene expression datasets.
 */

import { ok } from "neverthrow";
import { z } from "zod";

import { defineTool } from "../define-tool.js";
import { apiFetchValidated, describeApiError } from "../lib/api-utils.js";
import { cutText } from "../../lib/text.js";

const ESEARCH_BASE = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";

// NCBI E-utilities wire shapes, validated at the fetch boundary. Every field is
// optional because the API omits absent values; the mapping in `execute` keys
// off the esearch `idlist` (request context) and reshapes each summary, so the
// schemas model only the raw wire.
export const GeoEsearchResponseSchema = z.object({
    esearchresult: z
        .object({
            idlist: z.array(z.string()).optional(),
            count: z.string().optional(),
        })
        .optional(),
});

// `gpl` is the platform accession, as a bare number string ("20301"). esummary
// serves no `platform` key at any level. `error` marks the 200-with-error form:
// esummary answers HTTP 200 for an unknown uid and puts `{"uid": …, "error": …}`
// under that key, which carries no dataset.
const GeoDatasetSummarySchema = z.object({
    accession: z.string().optional(),
    gse: z.string().optional(),
    title: z.string().optional(),
    summary: z.string().optional(),
    gpl: z.string().nullable().optional(),
    n_samples: z.union([z.string(), z.number()]).optional(),
    taxon: z.string().nullable().optional(),
    pubmedids: z.array(z.union([z.string(), z.number()])).optional(),
    error: z.string().optional(),
});
type GeoDatasetSummary = z.infer<typeof GeoDatasetSummarySchema>;

/** One dataset row, as the tool returns it. */
export type GeoDataset = {
    accession: string;
    title: string;
    summary: string;
    platform: string | null;
    sampleCount: number | null;
    organism: string | null;
    pubmedIds: (string | number)[];
};

// The esummary `result` object mixes a `uids` string array in with the
// numeric-keyed dataset summaries; `.catch(undefined)` on the record value lets
// that `uids` entry (and any drifted summary) fall through as undefined rather
// than rejecting the whole response — the mapping reads only the numeric ids.
export const GeoEsummaryResponseSchema = z.object({
    result: z.record(z.string(), GeoDatasetSummarySchema.optional().catch(undefined)).optional(),
});

/**
 * Map one esummary answer onto the dataset rows.
 *
 * `ids` is the id list of the search, and it names the order of the rows. The
 * function is pure, thus the golden-fixture table exercises it against a stored
 * payload.
 */
export function mapGeoDatasets(ids: string[], summary: z.infer<typeof GeoEsummaryResponseSchema>): GeoDataset[] {
    const result: Record<string, GeoDatasetSummary | undefined> = summary.result ?? {};
    const datasets: GeoDataset[] = [];
    for (const id of ids) {
        const r = result[id];
        if (!r) continue;
        // An error record carries no dataset. Without this guard it becomes a
        // row of empty strings with a fabricated accession.
        if (r.error !== undefined) continue;
        datasets.push({
            accession: r.accession ?? r.gse ?? `GDS${id}`,
            title: r.title ?? "",
            summary: cutText(r.summary ?? "", 300),
            platform: r.gpl ?? null,
            sampleCount: r.n_samples ? Number(r.n_samples) : null,
            organism: r.taxon ?? null,
            pubmedIds: r.pubmedids ?? [],
        });
    }
    return datasets;
}

const SearchGeoDatasetsOutputSchema = z.object({
    totalFound: z.number(),
    datasets: z.array(
        z.object({
            accession: z.string(),
            title: z.string(),
            summary: z.string(),
            platform: z.string().nullable(),
            sampleCount: z.number().nullable(),
            organism: z.string().nullable(),
            pubmedIds: z.array(z.union([z.string(), z.number()])),
        }),
    ),
});

export const searchGeoDatasetsTool = defineTool({
    id: "search_geo_datasets",
    concurrent: true,
    description:
        "Search the NCBI Gene Expression Omnibus (GEO) — the public functional-genomics repository of the U.S. National Library of Medicine — for " +
        "gene-expression datasets by disease, tissue, or experimental condition. Use it to find external validation cohorts or to cite published data. " +
        "ACCEPTED IDENTIFIERS: an Entrez free-text query with optional field tags ('breast cancer RNA-seq'), a GEO accession ('GSE12345', 'GDS1234'), and " +
        "an organism scientific name ('Homo sapiens') in `organism`. " +
        "Returns totalFound plus datasets[]: { accession (GSE…/GDS…), title, summary (truncated to 300 chars), platform, sampleCount, organism, pubmedIds }. " +
        "This tool returns metadata only, and sandbox containers have no network — never plan an in-sandbox step that downloads a GEO dataset. " +
        "Bringing the data itself in is a capability of the surrounding environment, not of this tool: consult the tools you actually have rather than assuming it is possible or that it is not. " +
        "An empty datasets array is a valid 'nothing matched' — do not retry the identical query.",
    outputSchema: SearchGeoDatasetsOutputSchema,
    inputSchema: z.object({
        query: z
            .string()
            .describe("NCBI Entrez free-text query (e.g. 'breast cancer RNA-seq responder', 'NSCLC pembrolizumab'). Entrez field tags are allowed."),
        organism: z
            .string()
            .optional()
            .describe("Optional organism filter, appended as an [Organism] term. Use the scientific name, e.g. 'Homo sapiens', 'Mus musculus'."),
        datasetType: z
            .enum(["gds", "gse"])
            .default("gse")
            .describe(
                "'gse' (default) — GEO Series: raw submitter-deposited studies, far more numerous. 'gds' — curated DataSets: fewer, but normalized and value-added.",
            ),
        limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .default(10)
            .describe("Max datasets to return (default 10, max 50). totalFound reports the true match count regardless."),
    }),
    view: "none",
    describeCall: "none",
    execute: async ({ query, organism, datasetType, limit }) => {
        let searchQuery = query;
        // Escape backslashes first, then quotes, so a `\` in the organism value
        // cannot smuggle an unescaped `"` past the escaping and break out of the
        // quoted Entrez phrase.
        if (organism) searchQuery += ` AND "${organism.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"[Organism]`;

        const db = "gds";
        const typeFilter = datasetType === "gse" ? " AND gse[Entry Type]" : " AND gds[Entry Type]";
        searchQuery += typeFilter;

        const searchUrl = `${ESEARCH_BASE}/esearch.fcgi?db=${db}&term=${encodeURIComponent(searchQuery)}&retmax=${limit}&retmode=json`;
        const searchRes = await apiFetchValidated(searchUrl, GeoEsearchResponseSchema);
        if (searchRes.isErr()) throw new Error(describeApiError(searchRes.error));

        const ids: string[] = searchRes.value.esearchresult?.idlist ?? [];
        if (ids.length === 0) return ok({ totalFound: 0, datasets: [] });

        const summaryUrl = `${ESEARCH_BASE}/esummary.fcgi?db=${db}&id=${ids.join(",")}&retmode=json`;
        const summaryRes = await apiFetchValidated(summaryUrl, GeoEsummaryResponseSchema);
        if (summaryRes.isErr()) throw new Error(describeApiError(summaryRes.error));

        const datasets = mapGeoDatasets(ids, summaryRes.value);

        const totalFound = Number(searchRes.value.esearchresult?.count) || datasets.length;

        return ok({ totalFound, datasets });
    },
});
