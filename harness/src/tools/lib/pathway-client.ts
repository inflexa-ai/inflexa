/**
 * Pure async client functions for biological pathway lookups via KEGG and Reactome.
 *
 * Used by §3.7 (Pathway Context).
 *
 * Absence policy: Reactome omits the key of an absent value, thus a maybe-absent
 * field carries `.optional()`. KEGG serves plain text, not JSON, thus it has no
 * key to omit.
 */

import { z } from "zod";

import { apiFetchText, apiFetchValidated, parseTSV } from "./api-utils.js";
import { collapseWhitespace } from "../../lib/text.js";
import { stripHtmlTags } from "./html-text.js";

const KEGG_BASE = "https://rest.kegg.jp";
// Both `reactome.org/ContentService` and `release.reactome.org/ContentService`
// answer 200 on each path that this file calls. The two hosts serve different
// data releases, thus the same stable identifier gives a different record on
// each. The release host is the pinned one, and the web pages that a result
// links to stay on the primary host.
const REACTOME_BASE = "https://release.reactome.org/ContentService";

export function stripHtmlAndCollapseWs(s: string): string {
    return collapseWhitespace(stripHtmlTags(s));
}

const ORGANISM_MAP: Record<string, string> = {
    hsa: "Homo sapiens",
    mmu: "Mus musculus",
    rno: "Rattus norvegicus",
    dre: "Danio rerio",
    dme: "Drosophila melanogaster",
    cel: "Caenorhabditis elegans",
    sce: "Saccharomyces cerevisiae",
};

export type PathwaySource = "kegg" | "reactome";

export type Pathway = {
    id: string;
    name: string;
    source: PathwaySource;
    description?: string;
    genes?: string[];
    url?: string;
};

// Reactome ContentService raw wire shapes, validated at the fetch boundary.
// Every field is optional because the API omits absent values.

/** A single hit from the Reactome ContentService search response. */
const ReactomeSearchEntrySchema = z.object({
    stId: z.string().optional(),
    name: z.string().optional(),
});
type ReactomeSearchEntry = z.infer<typeof ReactomeSearchEntrySchema>;

export const ReactomeSearchResponseSchema = z.object({
    results: z.array(z.object({ entries: z.array(ReactomeSearchEntrySchema).optional() })).optional(),
});

/** Participant list — `searchReactome` reads `displayName` per participant. */
export const ReactomeParticipantsSchema = z.array(z.object({ displayName: z.string().optional() }));

/** One Reactome event record, as `/data/query/{stId}` serves it. */
const ReactomeEntrySchema = z.object({
    stId: z.string().optional(),
    displayName: z.string().optional(),
    summation: z.array(z.object({ text: z.string().optional() })).optional(),
});

export type PathwaySearchOptions = {
    source?: "kegg" | "reactome" | "both";
    organism?: string;
    includeGenes?: boolean;
    maxResults?: number;
};

export async function searchKegg(query: string, organism: string, maxResults: number, includeGenes: boolean): Promise<Pathway[]> {
    const searchRes = await apiFetchText(`${KEGG_BASE}/find/pathway/${encodeURIComponent(query)}`);
    if (searchRes.isErr()) return [];

    const rows = parseTSV(searchRes.value);
    const pathways: Pathway[] = rows.slice(0, maxResults).map((cols) => {
        const rawId = (cols[0] ?? "").replace("path:", "").replace("map", organism);
        return {
            id: rawId,
            name: (cols[1] ?? "").trim(),
            source: "kegg" as const,
            url: `https://www.kegg.jp/pathway/${rawId}`,
        };
    });

    if (includeGenes) {
        for (const pw of pathways) {
            const geneRes = await apiFetchText(`${KEGG_BASE}/link/${organism}/${pw.id}`);
            if (geneRes.isOk()) {
                const geneRows = parseTSV(geneRes.value);
                pw.genes = geneRows.map((r) => (r[1] ?? "").replace(`${organism}:`, ""));
            }
        }
    }
    return pathways;
}

export async function searchReactome(query: string, species: string, maxResults: number, includeGenes: boolean): Promise<Pathway[]> {
    const params = new URLSearchParams({
        query,
        species,
        types: "Pathway",
        cluster: "true",
        rows: String(maxResults),
    });
    const searchRes = await apiFetchValidated(`${REACTOME_BASE}/search/query?${params}`, ReactomeSearchResponseSchema, {
        headers: { Accept: "application/json" },
    });
    if (searchRes.isErr()) return [];

    const entries: ReactomeSearchEntry[] = [];
    for (const group of searchRes.value.results ?? []) {
        for (const entry of group.entries ?? []) entries.push(entry);
    }

    const pathways: Pathway[] = entries.slice(0, maxResults).map((e) => ({
        id: e.stId ?? "",
        name: stripHtmlAndCollapseWs(e.name ?? ""),
        source: "reactome" as const,
        url: `https://reactome.org/content/detail/${e.stId ?? ""}`,
    }));

    if (includeGenes) {
        for (const pw of pathways) {
            const partRes = await apiFetchValidated(`${REACTOME_BASE}/data/participants/${pw.id}`, ReactomeParticipantsSchema, {
                headers: { Accept: "application/json" },
            });
            if (partRes.isOk()) {
                const names = new Set<string>();
                for (const p of partRes.value) {
                    if (p.displayName) names.add(p.displayName);
                }
                pw.genes = [...names].sort();
            }
        }
    }
    return pathways;
}

export async function searchPathways(query: string, options: PathwaySearchOptions = {}): Promise<Pathway[]> {
    const source = options.source ?? "both";
    const organism = options.organism ?? "hsa";
    const includeGenes = options.includeGenes ?? false;
    const maxResults = options.maxResults ?? 10;
    const reactomeSpecies = ORGANISM_MAP[organism] ?? organism;

    const tasks: Promise<Pathway[]>[] = [];
    if (source === "kegg" || source === "both") {
        tasks.push(searchKegg(query, organism, maxResults, includeGenes));
    }
    if (source === "reactome" || source === "both") {
        tasks.push(searchReactome(query, reactomeSpecies, maxResults, includeGenes));
    }
    const results = await Promise.all(tasks);
    return results.flat();
}

/** A Reactome stable identifier, for example `R-HSA-109581`. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the Reactome stable-id grammar: R-, three letters, digits, and an optional dotted subnumber.
const REACTOME_ID_RE = /^R-[A-Z]{3}-\d+(\.\d+)?$/;

/** A KEGG pathway identifier, for example `hsa04010` or `map04010`. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the KEGG pathway-id grammar: three or four lowercase organism letters plus five digits.
const KEGG_ID_RE = /^[a-z]{3,4}\d{5}$/;

/** Read one field out of a KEGG flat-file record. */
function keggField(record: string, field: string): string | null {
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the field name is a caller literal ("NAME", "DESCRIPTION"); the anchored multiline form reads the KEGG flat-file grammar.
    const match = new RegExp(`^${field}\\s+(.*)$`, "m").exec(record);
    return match?.[1]?.trim() || null;
}

async function getKeggPathway(id: string): Promise<Pathway | null> {
    const res = await apiFetchText(`${KEGG_BASE}/get/${encodeURIComponent(id)}`);
    if (res.isErr()) return null;
    const record = res.value;
    const name = keggField(record, "NAME");
    if (!name) return null;
    const description = keggField(record, "DESCRIPTION");
    return {
        id,
        name,
        source: "kegg",
        description: description ?? undefined,
        url: `https://www.kegg.jp/pathway/${id}`,
    };
}

async function getReactomePathway(id: string): Promise<Pathway | null> {
    const res = await apiFetchValidated(`${REACTOME_BASE}/data/query/${encodeURIComponent(id)}`, ReactomeEntrySchema, {
        headers: { Accept: "application/json" },
    });
    if (res.isErr()) return null;
    const entry = res.value;
    const stId = entry.stId ?? id;
    const description = entry.summation?.map((s) => s.text ?? "").find((text) => text.length > 0);
    return {
        id: stId,
        name: stripHtmlAndCollapseWs(entry.displayName ?? ""),
        source: "reactome",
        description: description === undefined ? undefined : stripHtmlAndCollapseWs(description),
        url: `https://reactome.org/content/detail/${stId}`,
    };
}

/**
 * Read one pathway by its own identifier. The prefix of the identifier picks
 * the database, thus the caller passes the id back exactly as a search
 * returned it. An identifier that neither database holds gives null, which is
 * absence and not a failure.
 */
export async function getPathwayById(id: string): Promise<Pathway | null> {
    const trimmed = id.trim();
    if (REACTOME_ID_RE.test(trimmed)) return getReactomePathway(trimmed);
    if (KEGG_ID_RE.test(trimmed)) return getKeggPathway(trimmed);
    return null;
}
