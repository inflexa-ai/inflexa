/**
 * What an agent says about files: one note for a file, a dataset, or a group of files, the same for the data profile
 * and for the outputs of a step (file-notes spec).
 *
 * The kinds are the one source of the submit validation, the text that an agent reads, and the type. A consumer reads
 * a kind back from a stored profile, thus the list lives in `contracts/`, with no import.
 */

/** Each kind of file with the rule that tells it from its nearest neighbor. */
export const FILE_KINDS = [
    { id: "reads", definition: "sequencing reads or raw instrument signal, an unaligned BAM too" },
    { id: "alignment", definition: "reads mapped to a reference" },
    { id: "variant-calls", definition: "small variants of each sample: a VCF with genotypes, a MAF" },
    { id: "copy-number", definition: "copy-number segments, ratios, or calls" },
    { id: "structural-variants", definition: "breakpoints and structural variant calls" },
    { id: "association-results", definition: "test statistics of variants or features with no data of a sample, for example GWAS results" },
    { id: "regions-signal", definition: "genomic intervals and coverage tracks" },
    { id: "count-matrix", definition: "raw counts of features by samples, in bulk" },
    { id: "expression-matrix", definition: "normalized or transformed abundance of features by samples, in bulk" },
    { id: "single-cell", definition: "data of each cell or each spot, also a processed object with clusters" },
    { id: "methylation", definition: "methylation levels, whatever the layout" },
    { id: "proteomics", definition: "measurements of proteins" },
    { id: "metabolomics", definition: "measurements of metabolites" },
    { id: "cytometry", definition: "events of flow or mass cytometry" },
    { id: "chemical-structures", definition: "compounds and their structures" },
    { id: "imaging", definition: "pixel data of a microscope or a scanner, not a plot" },
    { id: "measurements", definition: "readings of an instrument or a sensor over time or conditions that no other kind names" },
    { id: "clinical-table", definition: "facts of subjects: diagnoses, outcomes, visits" },
    { id: "sample-sheet", definition: "the samples or files with their attributes, which tells how to read the other data" },
    { id: "result-table", definition: "the result of an analysis as a table, for example the statistics of each gene" },
    { id: "figure", definition: "a plot or a diagram" },
    { id: "model", definition: "a fitted model or a serialized object of an analysis" },
    { id: "reference", definition: "input that the study did not make: a genome, an annotation, gene sets, a library" },
    { id: "document", definition: "text for a person: a README, a paper, a report" },
    { id: "code", definition: "a script, a notebook, or a workflow" },
    { id: "manifest", definition: "a list of the files themselves, for example checksums" },
    { id: "other", definition: "no other kind fits: the description says what it is" },
] as const satisfies readonly { readonly id: string; readonly definition: string }[];

export type FileKind = (typeof FILE_KINDS)[number]["id"];

export const FILE_KIND_IDS: readonly FileKind[] = FILE_KINDS.map((kind) => kind.id);

/** What an agent wrote about a file, a dataset, or a group. It holds no fact that the host computes. */
export type FileNote = {
    /** The short name that a person reads in a list. Absent in the note of a group, which has a name, and in a note from before the titles. */
    title?: string;
    /** What one item is, and what is in it. */
    description: string;
    kind: FileKind;
    /** Something that can lead a reader to an error. Absent when there is nothing. */
    watchOut?: string;
};

/** The files of a group, as an agent selects them on the menu of a scan. */
export type GroupMembers =
    | { kind: "set"; setId: string }
    | { kind: "slot"; setId: string; slotId: string; values: string[] }
    | { kind: "paths"; paths: string[] };

/** What a note speaks about, as an agent names it. */
export type NoteTarget = { kind: "file"; path: string } | { kind: "dataset"; path: string } | { kind: "group"; name: string; members: GroupMembers[] };
