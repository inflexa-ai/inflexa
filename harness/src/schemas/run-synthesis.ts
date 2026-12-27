/**
 * Run synthesis schema — extraction-focused findings and limitations for the memory fold.
 *
 * Produced by the run agent after the steps of a run (plan or ad hoc) end.
 * Not shown directly to a person: its job is to give the memory fold each finding
 * with its claim, verdict (supported / not_supported), confidence, confirmation
 * mechanism, citations, and backing files and deliverables, plus concrete
 * limitations for open-question extraction.
 *
 * Every field's meaning lives in `.describe()` because this schema is emitted in
 * the arg schema of the run agent's `submit` tool.
 */

import { z } from "zod";

/** Maximum UTF-8 byte length of one evidence path (`file` or `deliverable`) so btree index keys stay bounded. */
export const MAX_EVIDENCE_PATH_BYTES = 512;

/** Maximum number of external links of one kind (`references`, `files`, `deliverables`) per finding. */
export const MAX_EVIDENCE_LINKS_PER_KIND = 50;

/** Maximum character length of a numeric PMID string. */
export const MAX_PMID_CHARS = 32;

/**
 * Whether a workspace-relative evidence path (`file` or `deliverable`) is non-empty, within the byte bound,
 * relative, free of control characters, and free of `..` traversal segments.
 */
export function isSafeEvidencePath(value: string): boolean {
    if (value.length === 0 || Buffer.byteLength(value, "utf8") > MAX_EVIDENCE_PATH_BYTES) return false;
    if (value.startsWith("/") || value.startsWith("\\")) return false;
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return false;
    }
    return !value
        .replaceAll("\\", "/")
        .split("/")
        .some((segment) => segment === "..");
}

export const LiteratureReferenceSchema = z.object({
    pmid: z.string().max(MAX_PMID_CHARS).describe("Numeric PubMed ID, from a lookup result of this run."),
    citation: z.string().describe('Short citation for the paper, e.g. "Smith 2020".'),
    concordance: z
        .enum(["supports", "contradicts", "extends", "contextualizes"])
        .describe("How the paper relates to the finding: supports, contradicts, extends, or contextualizes."),
});

export const SynthesizedFindingSchema = z.object({
    stepId: z.string().describe("Which step produced this finding. Must be a stepId present in the input summaries."),
    title: z.string().describe("Concise finding title."),
    description: z.string().describe("Concise, self-contained finding claim with key quantitative values and direction."),
    verdict: z
        .enum(["supported", "not_supported"])
        .describe("Whether the run's evidence supports the claim (`supported`) or refutes/fails to support it (`not_supported`)."),
    confidence: z
        .enum(["high", "medium", "low"])
        .describe(
            "Confidence from the step summary — reflect the summary's own stated confidence, not a re-assessment. " +
                "Use high only for robust findings; use medium when unconfirmed or single-evidence; use low for tentative results.",
        ),
    confirmation: z
        .string()
        .describe(
            "The mechanism that confirms or grounds this finding (for example: FDR/effect-size threshold, cross-step concordance, independent literature, or 'unconfirmed' if tentative).",
        ),
    references: z
        .array(LiteratureReferenceSchema)
        .max(MAX_EVIDENCE_LINKS_PER_KIND)
        .default([])
        .describe("PubMed citations supporting, contradicting, extending, or contextualizing this finding."),
    files: z
        .array(z.string().max(MAX_EVIDENCE_PATH_BYTES))
        .max(MAX_EVIDENCE_LINKS_PER_KIND)
        .default([])
        .describe("Workspace-relative file paths backing this finding (tables, intermediate outputs)."),
    deliverables: z
        .array(z.string().max(MAX_EVIDENCE_PATH_BYTES))
        .max(MAX_EVIDENCE_LINKS_PER_KIND)
        .default([])
        .describe("Workspace-relative deliverable paths produced for this finding (figures, final tables, reports)."),
});

export const RunSynthesisSchema = z.object({
    runId: z.string().describe("The run being synthesized."),
    findings: z
        .array(SynthesizedFindingSchema)
        .describe(
            "Selective findings to extract into analysis memory, each carrying its claim, verdict, confidence, confirmation mechanism, citations, files, and deliverables. An empty list is valid.",
        ),
    limitations: z
        .array(z.string())
        .describe("Concrete methodological caveats and unresolved gaps from which open questions can be extracted — not generic disclaimers."),
    aboutLine: z
        .string()
        .optional()
        .describe(
            "What the analysis is about, for a person who reads a list of analyses, in at most 12 words and 100 characters, for example `Interferon response of treated fibroblasts, 6 samples`. Leave it out when the run says nothing about the subject.",
        ),
});

/**
 * Permissive reader for stored `synthesis.json` files on disk, decoding both current extraction syntheses and
 * historical records written before `verdict`, `confirmation`, `files`, and `deliverables` were required.
 */
export const StoredSynthesizedFindingSchema = z.object({
    stepId: z.string(),
    title: z.string(),
    description: z.string(),
    verdict: z.enum(["supported", "not_supported"]).default("supported"),
    confidence: z.enum(["high", "medium", "low"]),
    confirmation: z.string().default(""),
    references: z.array(LiteratureReferenceSchema).default([]),
    files: z.array(z.string()).default([]),
    deliverables: z.array(z.string()).default([]),
});

export const StoredRunSynthesisSchema = z.object({
    runId: z.string(),
    findings: z.array(StoredSynthesizedFindingSchema).default([]),
    limitations: z.array(z.string()).default([]),
});

export type RunSynthesis = z.infer<typeof RunSynthesisSchema>;
export type SynthesizedFinding = z.infer<typeof SynthesizedFindingSchema>;
export type LiteratureReference = z.infer<typeof LiteratureReferenceSchema>;

/** The synthesis that the run agent submits. The host stamps the run id, thus the model never types it. */
export const SynthesisDraftSchema = RunSynthesisSchema.omit({ runId: true });

export type SynthesisDraft = z.infer<typeof SynthesisDraftSchema>;
