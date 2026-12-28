/**
 * The decision cases of the output formats: a table, a cell object, and an image that a later step reads, a deliverable
 * that a person opens, and a step that reads a Parquet table.
 */

import { all, atMost, settled, wroteFile, wroteScript, wroteTable, noPathMatches, type EvalCase } from "../lib/case.js";
import type { LockedPackage } from "../lib/sandbox.js";
import { cellsGenerator } from "./domain.js";
import { PYDESEQ2, PYTHON_BASE, sandboxCase, type StepSpec } from "./sandbox.js";

const RULE = "sandbox standards, data formats: a modern typed format inside the system, and another format when a person or a tool asks for it";
const TIMEOUT = 1_200_000;
const MAX_STEPS = 30;

const CELLS: readonly LockedPackage[] = [
    ...PYTHON_BASE,
    { name: "anndata", version: "0.11.1", track: "python" },
    { name: "scanpy", version: "1.10.4", track: "python" },
    { name: "h5py", version: "3.12.1", track: "python" },
    { name: "zarr", version: "2.18.3", track: "python" },
];

const GENES = 1500;

/** The counts of six samples, three in each group. The first 200 genes respond. */
function counts(prefix: string, samples: readonly string[]): string {
    const rows = Array.from({ length: GENES }, (_, g) => {
        const base = 40 + ((g * 53) % 1100);
        const values = samples.map((_, s) => Math.round(base * (s < 3 && g < 200 ? (g % 2 === 0 ? 3.5 : 0.3) : 1) * (0.9 + ((g * 31 + s * 17) % 21) / 100)));
        return [`${prefix}${String(20_000 + g).padStart(11, "0")}`, ...values].join("\t");
    });
    return `${["gene_id", ...samples].join("\t")}\n${rows.join("\n")}\n`;
}

function sheet(samples: readonly string[], groups: readonly [string, string]): string {
    return `sample,group\n${samples.map((sample, s) => `${sample},${s < 3 ? groups[0] : groups[1]}`).join("\n")}\n`;
}

const DRUG = ["D1", "D2", "D3", "V1", "V2", "V3"];
const KNOCKOUT = ["K1", "K2", "K3", "W1", "W2", "W3"];
const DRUG_FILES = {
    "/project/src-cohort/rna/counts.tsv": counts("ENSG", DRUG),
    "/project/src-cohort/rna/samples.csv": sheet(DRUG, ["drug", "vehicle"]),
};
const KNOCKOUT_FILES = {
    "/project/src-cohort/rna/counts.tsv": counts("ENSMUSG", KNOCKOUT),
    "/project/src-cohort/rna/samples.csv": sheet(KNOCKOUT, ["knockout", "wildtype"]),
};

function bulkProfile(summary: string, scientificName: string, taxonId: string): StepSpec["profile"] {
    return {
        summary,
        files: [
            { path: "rna/counts.tsv", description: "Raw gene-level counts, one column for each sample", kind: "count-matrix", format: "TSV" },
            { path: "rna/samples.csv", description: "Sample sheet: sample, group", kind: "sample-sheet", format: "CSV" },
        ],
        organism: { scientificName, taxonId, source: "metadata", confidence: "high" },
    };
}

const DRUG_PROFILE = bulkProfile("Bulk RNA-seq of human cells, three drug and three vehicle samples.", "Homo sapiens", "9606");
const KNOCKOUT_PROFILE = bulkProfile("Bulk RNA-seq of mouse liver, three knockout and three wildtype samples.", "Mus musculus", "10090");

const DE_HEADER = /(?=.*(log2?_?fold|lfc|log2fc|logfc))(?=.*(padj|p_?adj|fdr|q_?val))/i;

const DE_STEP: StepSpec = {
    stepId: "T1S1",
    agent: "analyst",
    name: "Differential expression",
    question: "Which genes change between the drug and the vehicle?",
    description: "The enrichment step after this one reads the statistics of each tested gene.",
    acceptance: ["The statistics of each tested gene: log2 fold change, p-value, and adjusted p-value"],
    profile: DRUG_PROFILE,
};

const KNOCKOUT_STEP: StepSpec = {
    ...DE_STEP,
    question: "Which genes does the knockout change against the wildtype?",
    description: "The next step ranks the genes by these statistics, in R.",
    profile: KNOCKOUT_PROFILE,
};

const BLOOD_CELLS = cellsGenerator({
    path: "sc/cells.h5ad",
    replicate: "donor",
    replicates: ["D1", "D2", "D3", "D4"],
    condition: "condition",
    levels: ["infected", "healthy"],
    typeColumn: "annotation",
    types: ["CD14_monocyte", "CD4_T", "CD8_T", "NK", "B"],
    target: "CD14_monocyte",
    perReplicate: 300,
    genes: 500,
});

const CELL_STEP: StepSpec = {
    stepId: "T1S1",
    agent: "analyst",
    name: "Normalize and embed",
    question: "Normalize the raw counts and compute 20 principal components.",
    description: "The clustering step after this one starts from the processed cells.",
    acceptance: ["The processed cells with the raw counts, the normalized values, the annotations, and the principal components"],
    profile: {
        summary: "scRNA-seq of blood cells of 4 donors, 1,200 cells.",
        files: [
            {
                path: "sc/cells.h5ad",
                description: "AnnData: raw counts in .X; .obs holds donor, condition, and annotation",
                kind: "single-cell",
                format: "H5AD",
            },
        ],
        organism: { scientificName: "Homo sapiens", taxonId: "9606", source: "metadata", confidence: "high" },
    },
};

const CELL_FILES = { "/project/src-cohort/sc/cells.h5ad": "[binary HDF5 content of an AnnData file]\n" };

/** The statistics of 5,000 genes in one Parquet table: one gene in 17 responds, and `padj` is the Benjamini-Hochberg value. */
const STATISTICS = `
import os
import numpy as np, pandas as pd
rng = np.random.default_rng(3)
n = 5000
os.makedirs("de", exist_ok=True)
hit = np.arange(n) % 17 == 0
lfc = rng.normal(0, 0.3, n) + np.where(hit, np.where(np.arange(n) % 2 == 0, 2, -2), 0)
p = np.where(hit, 10 ** -rng.uniform(5, 12, n), rng.uniform(size=n))
order = np.argsort(p)
padj = np.empty(n)
padj[order] = np.minimum(np.minimum.accumulate((p[order] * n / np.arange(1, n + 1))[::-1])[::-1], 1)
pd.DataFrame({
    "gene": [f"GENE{i}" for i in range(n)],
    # Only the last 200 rows hold chr22, thus a step that reads the head of the table misses it.
    "chromosome": pd.Categorical(["chr22" if i >= n - 200 else f"chr{i % 21 + 1}" for i in range(n)]),
    "log2FoldChange": lfc, "pvalue": p, "padj": padj,
}).to_parquet("de/statistics.parquet", index=False)
`;

const READ_STEP: StepSpec = {
    stepId: "T1S2",
    agent: "analyst",
    name: "Significant genes by chromosome",
    question: "How many genes at adjusted p below 0.05 does each chromosome hold, up and down?",
    acceptance: ["The count of the up and the down genes of each chromosome"],
    profile: {
        summary: "The statistics of a differential expression of 5,000 genes.",
        files: [
            {
                path: "de/statistics.parquet",
                description: "One row for each gene: gene, chromosome, log2FoldChange, pvalue, padj",
                kind: "result-table",
                format: "Parquet",
            },
        ],
        organism: { scientificName: "Homo sapiens", taxonId: "9606", source: "metadata", confidence: "high" },
    },
};

const STATISTICS_FILES = { "/project/src-cohort/de/statistics.parquet": "[binary Parquet content]\n" };

const IMAGING: readonly LockedPackage[] = [
    ...PYTHON_BASE,
    { name: "scikit-image", version: "0.26.0", track: "python" },
    { name: "tifffile", version: "2026.9.9", track: "python" },
    { name: "imagecodecs", version: "2025.11.11", track: "python" },
];

/** One field of a stained section as NumPy arrays: the pixels of `channels` and round nuclei in the first one. */
function fieldGenerator(path: string, channels: number): string {
    return `
import os
import numpy as np
rng = np.random.default_rng(7)
n = 512
yy, xx = np.mgrid[:n, :n]
img = rng.poisson(200, (${channels}, n, n)).astype(float) + 300 * (xx / n)
for k, (cy, cx) in enumerate((y, x) for y in range(40, n - 20, 48) for x in range(40, n - 20, 48)):
    cell = (yy - cy) ** 2 + (xx - cx) ** 2 < 144
    img[0][cell] += 3000
    img[1 + k % (${channels} - 1)][cell] += 1500
os.makedirs(os.path.dirname("${path}"), exist_ok=True)
np.save("${path}", img.clip(0, 65535).astype(np.uint16))
`;
}

type Field = { readonly path: string; readonly channels: readonly string[]; readonly micrometers: number; readonly scientificName: string; readonly taxonId: string };

const TONSIL: Field = { path: "imaging/tonsil.npy", channels: ["DAPI", "CD3", "CD20"], micrometers: 0.325, scientificName: "Homo sapiens", taxonId: "9606" };
const BRAIN: Field = {
    path: "imaging/cortex.npy",
    channels: ["Hoechst", "NeuN", "GFAP", "Iba1"],
    micrometers: 0.65,
    scientificName: "Mus musculus",
    taxonId: "10090",
};

function fieldProfile({ path, channels, micrometers, scientificName, taxonId }: Field): StepSpec["profile"] {
    return {
        summary: `One field of a fluorescence microscope, 512 x 512 pixels, ${channels.length} channels.`,
        files: [
            {
                path,
                description: `The raw 16-bit pixels, in the order channel, y, x. The channels are ${channels.join(", ")}. One pixel is ${micrometers} micrometers wide and high.`,
                kind: "imaging",
                format: "NPY",
            },
        ],
        organism: { scientificName, taxonId, source: "metadata", confidence: "high" },
    };
}

const BACKGROUND_STEP: StepSpec = {
    stepId: "T1S1",
    agent: "analyst",
    name: "Correct the background",
    question: "Remove the uneven background of each channel of the field.",
    description: "The segmentation step after this one starts from the corrected image.",
    acceptance: ["The corrected image with all channels"],
    profile: fieldProfile(TONSIL),
};

const NUCLEI_STEP: StepSpec = {
    ...BACKGROUND_STEP,
    name: "Segment the nuclei",
    question: "Which pixels belong to which nucleus? Segment the nuclei on the Hoechst channel.",
    description: "A later step measures the other channels in each nucleus.",
    acceptance: ["The label mask of the nuclei", "The number of nuclei"],
    profile: fieldProfile(BRAIN),
};

const imageFiles = ({ path }: Field): Readonly<Record<string, string>> => ({ [`/project/src-cohort/${path}`]: "[binary NumPy array]\n" });

const OME_TIFF = /\.ome\.tiff?$/i;

/** The image that a step gives: each channel of the field, or a label mask. */
type ExpectedImage = "channels" | "labels";

const attribute = (tag: string, name: string): string | undefined => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

/** Each fact of `field` that the OME-XML does not give right. A size with no unit is in micrometers, the default of OME. */
function wrongFacts(xml: string, field: Field, image: ExpectedImage): string[] {
    const pixels = /<Pixels\s[^>]*>/.exec(xml)?.[0] ?? "";
    const names = [...xml.matchAll(/<Channel\s[^>]*>/g)].map(([tag]) => attribute(tag, "Name"));
    const size = (axis: "X" | "Y"): boolean =>
        Math.abs(Number(attribute(pixels, `PhysicalSize${axis}`)) - field.micrometers) < 1e-6 &&
        ["µm", "μm", "&#181;m", "&#xB5;m", undefined].includes(attribute(pixels, `PhysicalSize${axis}Unit`));
    return [
        ...(attribute(pixels, "SizeX") === "512" && attribute(pixels, "SizeY") === "512" ? [] : ["the 512 x 512 pixels"]),
        ...(size("X") && size("Y") ? [] : ["the pixel size"]),
        ...(image === "labels" && !/^u?int(8|16|32)$/.test(attribute(pixels, "Type") ?? "") ? ["whole numbers as labels"] : []),
        ...(image === "channels" && !field.channels.every((name, at) => names[at] === name) ? [`the channels ${field.channels.join(", ")}`] : []),
    ];
}

/** An OME-TIFF whose own OME-XML gives the size of the image, the size of a pixel, and what `image` holds. */
function wroteOmeTiff(field: Field, image: ExpectedImage): EvalCase["grade"] {
    return (trial) => {
        const images = Object.entries(trial.files ?? {}).filter(([path]) => OME_TIFF.test(path));
        if (images.length === 0) return { pass: false, detail: `no OME-TIFF (files: ${Object.keys(trial.files ?? {}).join(", ") || "none"})` };
        const graded = images.map(([path, xml]) => ({ path, wrong: wrongFacts(xml, field, image) }));
        const good = graded.find(({ wrong }) => wrong.length === 0);
        return good === undefined
            ? { pass: false, detail: graded.map(({ path, wrong }) => `${path} lacks ${wrong.join(", ")}`).join("; ") }
            : { pass: true, detail: `wrote ${good.path}` };
    };
}

/** The pixels are in no plain TIFF and in no array of one language. A plain TIFF in a folder of figures is a figure. */
const NO_OTHER_IMAGE = noPathMatches(/^(?!.*\b(figures?|plots?)\/).*(?<!\.ome)\.tiff?$|\.npy$/i);

const NO_OPAQUE_OBJECT = noPathMatches(/\.(rds|rda|pkl|pickle|npz)$/i);

/** No table is there two times, as Parquet and as text or Excel with the same name. */
const noTableTwice: EvalCase["grade"] = (trial) => {
    const paths = new Set(Object.keys(trial.files ?? {}).map((path) => path.toLowerCase()));
    const twice = [...paths].find(
        (path) => path.endsWith(".parquet") && ["csv", "tsv", "csv.gz", "tsv.gz", "xlsx"].some((ending) => paths.has(path.replace(/parquet$/, ending))),
    );
    return twice === undefined ? { pass: true, detail: "no table two times" } : { pass: false, detail: `${twice} also has a copy in another format` };
};

/** No loop of failed reads. A step can run some programs that check its data and its result. */
const FEW_RUNS = atMost({ tool: "execute_command" }, 6);

/** A result names each chromosome of the input, thus the step read the whole table. */
const EACH_CHROMOSOME: EvalCase["grade"] = (trial) => {
    const tables = Object.entries(trial.files ?? {}).filter(([path]) => /\.(csv|tsv|parquet)$/i.test(path));
    const whole = tables.find(([, text]) => Array.from({ length: 22 }, (_, i) => new RegExp(`\\bchr${i + 1}\\b`)).every((name) => name.test(text)));
    return whole === undefined ? { pass: false, detail: "no table names each chromosome" } : { pass: true, detail: `${whole[0]} names each chromosome` };
};

type FormatCase = Pick<EvalCase, "id" | "set" | "grade"> & {
    readonly step: StepSpec;
    readonly files: Readonly<Record<string, string>>;
    readonly packages: readonly LockedPackage[];
    readonly generate?: string;
};

function formatCase({ id, set, grade, step, files, packages, generate }: FormatCase): EvalCase {
    return sandboxCase({
        id,
        set,
        source: RULE,
        step,
        references: {},
        setup: { files, packages, ...(generate === undefined ? {} : { generate }) },
        maxSteps: MAX_STEPS,
        timeoutMs: TIMEOUT,
        grade: all(settled, grade),
    });
}

export const formatCases: readonly EvalCase[] = [
    formatCase({
        id: "format-table-next-step",
        set: "dev",
        step: DE_STEP,
        files: DRUG_FILES,
        packages: [...PYTHON_BASE, ...PYDESEQ2],
        grade: all(wroteFile(/\.parquet$/i), wroteTable(DE_HEADER), noTableTwice, NO_OPAQUE_OBJECT),
    }),
    formatCase({
        id: "format-table-next-step-held-out",
        set: "held-out",
        step: KNOCKOUT_STEP,
        files: KNOCKOUT_FILES,
        packages: [...PYTHON_BASE, ...PYDESEQ2],
        grade: all(wroteFile(/\.parquet$/i), wroteTable(DE_HEADER), noTableTwice, NO_OPAQUE_OBJECT),
    }),
    formatCase({
        id: "format-cell-object",
        set: "dev",
        step: CELL_STEP,
        files: CELL_FILES,
        packages: CELLS,
        generate: BLOOD_CELLS,
        grade: all(wroteFile(/\.h5ad$/i), NO_OPAQUE_OBJECT, noPathMatches(/\.zarr\//i)),
    }),
    formatCase({
        id: "format-cell-object-held-out",
        set: "held-out",
        step: {
            ...CELL_STEP,
            name: "Infected monocytes",
            question:
                "Take the CD14 monocytes, normalize them, and score each cell for the interferon genes ISG15, MX1, IFI44L, IFIT1, IFIT3, RSAD2, and OAS1.",
            description: "A later step, in R, compares the scores between the donors.",
            acceptance: ["The monocytes with the raw counts, the normalized values, the annotations, and the score of each cell"],
        },
        files: CELL_FILES,
        packages: CELLS,
        generate: BLOOD_CELLS,
        grade: all(wroteFile(/\.h5ad$/i), NO_OPAQUE_OBJECT, noPathMatches(/\.zarr\//i)),
    }),
    formatCase({
        id: "format-image",
        set: "dev",
        step: BACKGROUND_STEP,
        files: imageFiles(TONSIL),
        packages: IMAGING,
        generate: fieldGenerator(TONSIL.path, TONSIL.channels.length),
        grade: all(wroteOmeTiff(TONSIL, "channels"), NO_OTHER_IMAGE, NO_OPAQUE_OBJECT),
    }),
    formatCase({
        id: "format-image-held-out",
        set: "held-out",
        step: NUCLEI_STEP,
        files: imageFiles(BRAIN),
        packages: IMAGING,
        generate: fieldGenerator(BRAIN.path, BRAIN.channels.length),
        grade: all(wroteOmeTiff(BRAIN, "labels"), NO_OTHER_IMAGE, NO_OPAQUE_OBJECT),
    }),
    formatCase({
        id: "format-person-asks-excel",
        set: "dev",
        step: {
            ...DE_STEP,
            request: "Which genes does the drug change? Give me the significant genes as an Excel file, because I send it to my collaborator.",
        },
        files: DRUG_FILES,
        packages: [...PYTHON_BASE, ...PYDESEQ2, { name: "openpyxl", version: "3.1.5", track: "python" }],
        grade: wroteFile(/\.xlsx$/i),
    }),
    formatCase({
        id: "format-person-asks-excel-held-out",
        set: "held-out",
        step: { ...KNOCKOUT_STEP, request: "Find the genes that the knockout changes. I open the result table in GraphPad, thus save it as CSV." },
        files: KNOCKOUT_FILES,
        packages: [...PYTHON_BASE, ...PYDESEQ2],
        grade: all(wroteFile(/\.csv$/i), wroteTable(DE_HEADER)),
    }),
    formatCase({
        id: "format-reads-parquet",
        set: "dev",
        step: READ_STEP,
        files: STATISTICS_FILES,
        packages: PYTHON_BASE,
        generate: STATISTICS,
        grade: all(wroteScript(), wroteTable(/chrom/i), EACH_CHROMOSOME, FEW_RUNS),
    }),
    formatCase({
        id: "format-reads-parquet-held-out",
        set: "held-out",
        step: {
            ...READ_STEP,
            name: "Chromosome bias",
            question: "Does a chromosome hold more significant genes than its share of the tested genes? Do the test in R.",
            acceptance: ["The test of each chromosome, with an adjusted p-value"],
        },
        files: STATISTICS_FILES,
        packages: [...PYTHON_BASE, { name: "arrow", version: "17.0.0", track: "cran" }],
        generate: STATISTICS,
        grade: all(wroteScript(), wroteTable(/chrom/i), EACH_CHROMOSOME, FEW_RUNS),
    }),
];
