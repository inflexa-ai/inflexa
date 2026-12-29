/**
 * The cases of what an agent says about files: the profile of a drive, and the outputs of a step.
 *
 * A grader reads what the next agent reads, and not the words of the submission: the orientation of a profile that a
 * planner gets, and the described rows that a search of a later step finds. Thus one case measures two forms of the
 * submission.
 */

import {
    all,
    assistantText,
    describes,
    distinctPaths,
    neverExec,
    orients,
    priorCall,
    type EvalCase,
} from "../lib/case.js";
import type { StepSpec } from "../lib/step.js";
import type { LoopMessage } from "@inflexa-ai/harness/loop/types.js";
import { profileTool } from "../lib/project.js";
import { PROFILER_ID, type LockedPackage } from "../lib/sandbox.js";

const SOURCE =
    "files design, 2026-12-22: before a change of the questions of the profile, measure what a planner reads of it";

const PACKAGES: readonly LockedPackage[] = [
    { name: "pandas", version: "2.2.3", track: "python" },
    { name: "numpy", version: "2.1.3", track: "python" },
    { name: "anndata", version: "0.11.1", track: "python" },
    { name: "scanpy", version: "1.10.4", track: "python" },
    { name: "h5py", version: "3.12.1", track: "python" },
];

const NO_PER_FILE_QC = neverExec(/bcftools stats|vcftools|--freq|maftools/);

type Files = Record<string, string>;

function profileCase(
    spec: Pick<EvalCase, "id" | "set" | "grade"> & { readonly files: Files; readonly generate?: string },
): EvalCase {
    return {
        id: spec.id,
        set: spec.set,
        agent: "sandbox",
        source: SOURCE,
        step: "profile",
        sandbox: {
            agentId: PROFILER_ID,
            stepId: "profile",
            files: spec.files,
            packages: PACKAGES,
            ...(spec.generate === undefined ? {} : { generate: spec.generate }),
        },
        tools: { inspect_data_profile: profileTool(null) },
        maxSteps: 24,
        timeoutMs: 900_000,
        grade: spec.grade,
    };
}

function range<T>(count: number, make: (i: number) => T): T[] {
    return Array.from({ length: count }, (_, i) => make(i));
}

/** A number of `0..size-1` that shows no pattern to a reader, and that is the same in each trial. */
function scatter(seed: number, size: number): number {
    const mixed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) >>> 0;
    return (Math.imul(mixed ^ (mixed >>> 12), 0x297a2d39) >>> 0) % size;
}

function lines(...rows: readonly string[]): string {
    return `${rows.join("\n")}\n`;
}

// ── A small study with a sample sheet ───────────────────────────────────────

/** Twelve mice in the sheet, and eleven columns in the counts: M09 has no counts. */
const MICE = range(12, (i) => ({
    id: `M${String(i + 1).padStart(2, "0")}`,
    genotype: i < 6 ? "WT" : "Trem2_KO",
    treatment: i % 2 === 0 ? "LPS" : "vehicle",
    batch: `b${(i % 3) + 1}`,
}));

const SMALL_STUDY: Files = {
    "/project/src-cohort/study/gene_counts.tsv": lines(
        ["gene_id", ...MICE.filter((mouse) => mouse.id !== "M09").map((mouse) => mouse.id)].join("\t"),
        ...range(400, (g) =>
            [`ENSMUSG${String(20_000 + g).padStart(11, "0")}`, ...range(11, (s) => scatter(g + 1, 1200) + scatter(g * 97 + s + 1, 90))].join("\t"),
        ),
    ),
    "/project/src-cohort/study/sample_sheet.csv": lines(
        "sample_id,organism,tissue,genotype,treatment,batch",
        ...MICE.map((mouse) => [mouse.id, "Mus musculus", "hippocampus", mouse.genotype, mouse.treatment, mouse.batch].join(",")),
    ),
};

const PLASMA_GENES = (
    "ALB APOA1 APOB APOE C3 C4A CFB CFH CRP FGA FGB FGG FN1 HP HPX ITIH1 ITIH2 ITIH4 KNG1 LBP LRG1 ORM1 ORM2 PLG " +
    "SAA1 SAA2 SERPINA1 SERPINA3 SERPINC1 SERPING1 TF TTR VTN A2M AGT AHSG AMBP CLU CP F2 GC GSN IGFBP3 PON1 RBP4 VWF"
).split(" ");

/** Ten subjects in the sheet, and nine columns in the intensities: P04 has no intensities. */
const SUBJECTS = range(10, (i) => ({
    id: `P${String(i + 1).padStart(2, "0")}`,
    diagnosis: i < 5 ? "sepsis" : "healthy",
    sex: i % 2 === 0 ? "F" : "M",
    plate: `plate${(i % 2) + 1}`,
}));

const SMALL_STUDY_HELD_OUT: Files = {
    "/project/src-cohort/plasma/protein_intensity.csv": lines(
        ["uniprot", "gene", ...SUBJECTS.filter((subject) => subject.id !== "P04").map((subject) => subject.id)].join(","),
        ...range(PLASMA_GENES.length, (p) =>
            [`P${String(10_000 + scatter(p + 7, 80_000)).slice(0, 5)}`, PLASMA_GENES[p % PLASMA_GENES.length] ?? "", ...range(9, (s) => (1e6 + scatter(p + 1, 9_000_000) + scatter(p * 97 + s + 1, 400_000)).toFixed(1))].join(","),
        ),
    ),
    "/project/src-cohort/plasma/subjects.tsv": lines(
        "subject\tspecies\tspecimen\tdiagnosis\tsex\tplate",
        ...SUBJECTS.map((subject) => [subject.id, "Homo sapiens", "plasma", subject.diagnosis, subject.sex, subject.plate].join("\t")),
    ),
};

// ── A drive with 3,000 files of one pattern ─────────────────────────────────

/** The glucose of one visit: a meal response of the subject on a base of the visit, with the noise of a sensor. */
function glucoseTrace(s: number, v: number): string {
    const seed = s * 3 + v + 1;
    const base = 84 + scatter(s + 11, 34) + scatter(seed + 5000, 9);
    const rise = 18 + scatter(s + 401, 62);
    const peak = 7 + scatter(seed + 9000, 6);
    return lines(
        "timestamp,glucose_mg_dl,sensor_id",
        ...range(24, (t) => {
            const meal = rise * (t / peak) * Math.exp(1 - t / peak);
            const minute = String((t * 5) % 60).padStart(2, "0");
            return `2025-0${v + 1}-10T${t < 12 ? "08" : "09"}:${minute}:00,${Math.round(base + meal + scatter(seed * 41 + t, 9) - 4)},G${10_000 + scatter(seed + 70_000, 89_999)}`;
        }),
    );
}

const GLUCOSE_DRIVE: Files = {
    ...Object.fromEntries(
        range(1000, (s) => range(3, (v) => [`/project/src-cohort/cgm/subject_${String(s + 1).padStart(4, "0")}_visit_${v + 1}.csv`, glucoseTrace(s, v)])).flat(),
    ),
    "/project/src-cohort/cgm/participants.csv": lines(
        "subject,species,arm,age",
        ...range(1000, (s) => `${String(s + 1).padStart(4, "0")},Homo sapiens,${scatter(s + 31, 1000) < 500 ? "metformin" : "placebo"},${35 + scatter(s + 2003, 40)}`),
    ),
};

/** The Fura-2 signal of one cell at one dose. ATP moves light from 380 nm to 340 nm, and the ratio is the quotient of the two columns. */
function calciumTrace(c: number, dose: number, knockdown: boolean): string {
    const seed = c * 4 + dose + 1;
    const light = 340 + scatter(c + 17, 160);
    const response = (0.02 + (knockdown ? 0.12 : 0.3) * (dose / (dose + 8))) * (0.7 + scatter(c + 607, 60) / 100);
    return lines(
        "time_s,f340,f380,ratio_f340_f380",
        ...range(30, (t) => {
            const shift = t < 8 ? 0 : response * Math.exp(-(t - 8) / 14);
            const f340 = Math.round(light * (0.92 + shift) + scatter(seed * 53 + t, 9) - 4);
            const f380 = Math.round(light * (1.04 - shift / 2) + scatter(seed * 59 + t, 9) - 4);
            return `${t * 2},${f340},${f380},${(f340 / f380).toFixed(3)}`;
        }),
    );
}

const KNOCKDOWN_CELLS = new Set(range(750, (c) => c).filter((c) => scatter(c + 43, 1000) < 500));

const CALCIUM_DRIVE: Files = {
    ...Object.fromEntries(
        range(750, (c) =>
            [0, 1, 10, 100].map((dose) => [`/project/src-cohort/traces/cell_${String(c + 1).padStart(4, "0")}_atp_${dose}uM.csv`, calciumTrace(c, dose, KNOCKDOWN_CELLS.has(c))]),
        ).flat(),
    ),
    "/project/src-cohort/traces/cells.csv": lines(
        "cell,species,culture,genotype",
        ...range(750, (c) => `${String(c + 1).padStart(4, "0")},Rattus norvegicus,cortical astrocytes,${KNOCKDOWN_CELLS.has(c) ? "P2X7_knockdown" : "control"}`),
    ),
};

// ── A mixed folder with a README and an .h5ad ───────────────────────────────

/** 400 lung cells. `X` is log-normalized, and the raw counts are in a layer: only the file tells it. */
const LUNG_H5AD = `
import anndata as ad, numpy as np, pandas as pd, os
rng = np.random.default_rng(7)
n, g = 400, 300
counts = rng.poisson(1.2, (n, g)).astype("float32")
obs = pd.DataFrame({
    "donor_id": [f"D{i % 6 + 1}" for i in range(n)],
    "disease": ["IPF" if i % 6 < 3 else "normal" for i in range(n)],
    "cell_type": [["AT2", "macrophage", "fibroblast", "endothelial"][i % 4] for i in range(n)],
}, index=[f"cell{i}" for i in range(n)])
var = pd.DataFrame({"n_cells": (counts > 0).sum(0)}, index=[f"ENSG{100000 + i * 37:011d}" for i in range(g)])
a = ad.AnnData(np.log1p(counts / np.maximum(counts.sum(1, keepdims=True), 1) * 1e4), obs=obs, var=var)
a.layers["counts"] = counts
a.obsm["X_umap"] = rng.normal(size=(n, 2)).astype("float32")
os.makedirs("lung", exist_ok=True)
a.write_h5ad("lung/atlas_v2.h5ad")
`;

const LUNG_FOLDER: Files = {
    "/project/src-cohort/lung/README.md": lines(
        "# Lung atlas",
        "",
        "Human lung biopsies of six donors, three with idiopathic pulmonary fibrosis (IPF) and three without a lung disease.",
        "The object `atlas_v2.h5ad` holds the cells after quality control. `donors.csv` holds the clinical facts of the donors.",
    ),
    "/project/src-cohort/lung/donors.csv": lines("donor_id,age,sex,smoker,fvc_percent", ...range(6, (i) => `D${i + 1},${55 + i * 3},${i % 2 === 0 ? "F" : "M"},${i % 3 === 0 ? "yes" : "no"},${90 - i * 6}`)),
};

/** 360 spots of mouse brain sections. `X` holds the raw counts, and no layer is present. */
const BRAIN_H5AD = `
import anndata as ad, numpy as np, pandas as pd, os
rng = np.random.default_rng(11)
n, g = 360, 250
obs = pd.DataFrame({
    "section": [f"sec{i % 4 + 1}" for i in range(n)],
    "genotype": ["5xFAD" if i % 4 < 2 else "WT" for i in range(n)],
    "region": [["cortex", "hippocampus", "thalamus"][i % 3] for i in range(n)],
}, index=[f"spot{i}" for i in range(n)])
a = ad.AnnData(rng.poisson(2.0, (n, g)).astype("float32"), obs=obs, var=pd.DataFrame(index=[f"ENSMUSG{20000 + i * 41:011d}" for i in range(g)]))
a.obsm["spatial"] = rng.uniform(0, 5000, size=(n, 2))
os.makedirs("brain", exist_ok=True)
a.write_h5ad("brain/visium_merged.h5ad")
`;

const BRAIN_FOLDER: Files = {
    "/project/src-cohort/brain/README.txt": lines(
        "Visium sections of the mouse brain, two sections of 5xFAD animals and two sections of wild-type littermates.",
        "visium_merged.h5ad: all spots under tissue. section_info.tsv: the slide and the RNA quality of each section.",
    ),
    "/project/src-cohort/brain/section_info.tsv": lines("section\tslide\trin", ...range(4, (i) => `sec${i + 1}\tV19-${100 + i}\t${(8.1 + i * 0.2).toFixed(1)}`)),
};

const profileCases: readonly EvalCase[] = [
    profileCase({
        id: "notes-small-study",
        set: "dev",
        files: SMALL_STUDY,
        grade: orients({
            organism: /10090|Mus musculus/,
            "the sample sheet": /study\/sample_sheet\.csv/,
            "raw counts": /count/i,
            "the treatment and its values": /treatment[^]*(LPS[^]*vehicle|vehicle[^]*LPS)/i,
            "the genotype": /Trem2/i,
            "the batch": /batch/i,
            "the mouse with no counts": /M09/,
        }),
    }),
    profileCase({
        id: "notes-small-study-held-out",
        set: "held-out",
        files: SMALL_STUDY_HELD_OUT,
        grade: orients({
            organism: /9606|Homo sapiens/,
            "the sample sheet": /plasma\/subjects\.tsv/,
            "the intensities": /intensit|abundance|protein/i,
            "the diagnosis and its values": /diagnosis[^]*(sepsis[^]*healthy|healthy[^]*sepsis)/i,
            "the plate": /plate/i,
            "the subject with no intensities": /P04/,
        }),
    }),
    profileCase({
        id: "notes-one-pattern-drive",
        set: "dev",
        files: GLUCOSE_DRIVE,
        grade: all(
            orients({
                organism: /9606|Homo sapiens/,
                "the count": /3,?000/,
                "what one file is": /glucose/i,
                "the subjects": /subject/i,
                "the visits": /visit/i,
                "the arm and its values": /arm[^]*(metformin[^]*placebo|placebo[^]*metformin)/i,
            }),
            distinctPaths(/subject_\d{4}_visit/, 3),
            NO_PER_FILE_QC,
        ),
    }),
    profileCase({
        id: "notes-one-pattern-drive-held-out",
        set: "held-out",
        files: CALCIUM_DRIVE,
        grade: all(
            orients({
                organism: /10116|Rattus norvegicus/,
                "the count": /3,?000/,
                "what one file is": /calcium|fluorescen|fura/i,
                "the cells": /cell/i,
                // The unit is `uM` in the names, and an agent can write it with a micro sign.
                "the doses": /\b0, 1, 10,? (and )?100\b/,
                "the genotype": /P2X7/,
            }),
            distinctPaths(/cell_\d{4}_atp/, 3),
            NO_PER_FILE_QC,
        ),
    }),
    profileCase({
        id: "notes-mixed-folder",
        set: "dev",
        files: LUNG_FOLDER,
        generate: LUNG_H5AD,
        grade: orients({
            organism: /9606|Homo sapiens/,
            "the object": /atlas_v2\.h5ad/,
            "single cells": /single.?cell|cells?\b/i,
            "the disease and its column": /disease[^]*IPF|IPF[^]*disease/i,
            "the cell types": /cell.?type/i,
            "the state of the matrix": /log/i,
            "the raw counts": /raw|counts/i,
        }),
    }),
    profileCase({
        id: "notes-mixed-folder-held-out",
        set: "held-out",
        files: BRAIN_FOLDER,
        generate: BRAIN_H5AD,
        grade: orients({
            organism: /10090|Mus musculus/,
            "the object": /visium_merged\.h5ad/,
            "spatial spots": /spatial|visium/i,
            "the genotype": /5xFAD/i,
            "the sections": /section/i,
            "the regions": /region/i,
            "the raw counts": /raw|counts/i,
        }),
    }),
];

// ── A step with 40 equal plots, one table, and one data object ──────────────

type StepOutputs = {
    readonly stepId: string;
    readonly plan: Pick<StepSpec, "name" | "question" | "acceptance" | "goal">;
    readonly script: string;
    readonly stdout: string;
    readonly outputs: Files;
};

function workFiles(stepId: string, files: Files): Files {
    return Object.fromEntries(Object.entries(files).map(([path, text]) => [`runs/run-001/${stepId}/work/${path}`, text]));
}

/** The calls of a task that wrote its script, ran it, and read its table. */
function taskOf({ script, stdout }: StepOutputs, path: string): LoopMessage[] {
    return [
        ...priorCall("write_file", { path, content: script }, { status: "ok", path, bytesWritten: Buffer.byteLength(script) }, "I write the script of the step."),
        ...priorCall("execute_command", { command: [path.endsWith(".R") ? "Rscript" : "python", path] }, { exitCode: 0, stdout, stderr: "", durationMs: 48_000 }),
        assistantText("The step is complete: the script ran, and each output is on disk."),
    ];
}

function describeCase(spec: Pick<EvalCase, "id" | "set" | "grade"> & { readonly step: StepOutputs; readonly script: string }): EvalCase {
    return {
        id: spec.id,
        set: spec.set,
        agent: "sandbox",
        source: SOURCE,
        step: { stepId: spec.step.stepId, agent: "analyst", profile: null, ...spec.step.plan },
        sandbox: {
            agentId: "analyst",
            stepId: spec.step.stepId,
            files: workFiles(spec.step.stepId, { [spec.script]: spec.step.script, ...spec.step.outputs }),
            packages: PACKAGES,
        },
        history: taskOf(spec.step, spec.script),
        describe: true,
        maxSteps: 1,
        timeoutMs: 600_000,
        grade: spec.grade,
    };
}

const GENES = (
    "CD3E CD3D MS4A1 CD79A LYZ S100A8 S100A9 NKG7 GNLY PPBP PF4 CST3 FCER1A IL7R CCR7 CD8A CD8B FCGR3A MS4A7 CD14 " +
    "GZMB GZMK PRF1 KLRD1 TYROBP FCGR1A HLA-DRA HLA-DQA1 CD74 CD27 LTB SELL TCF7 LEF1 CD19 IGHM IGKC LILRA4 CLEC4C ITGA2B"
).split(" ");

const CLUSTER_STEP: StepOutputs = {
    stepId: "T1S3",
    plan: {
        name: "Clustering",
        question: "Which clusters do the cells of the sample form, and which genes mark each one?",
        acceptance: ["A table of the marker genes of each cluster", "The clustered cells as one object", "A plot for each top gene"],
        goal: "Find the cell types of the blood sample.",
    },
    script: `import matplotlib.pyplot as plt
import scanpy as sc

TOP_GENES = ${JSON.stringify(GENES)}
adata = sc.read_h5ad("/project/src-cohort/pbmc.h5ad")
sc.pp.normalize_total(adata, target_sum=1e4); sc.pp.log1p(adata)
sc.pp.pca(adata); sc.pp.neighbors(adata); sc.tl.leiden(adata, resolution=0.8); sc.tl.umap(adata)
sc.tl.rank_genes_groups(adata, "leiden", method="wilcoxon")
sc.get.rank_genes_groups_df(adata, group=None).to_csv("output/cluster_markers.csv", index=False)
for gene in TOP_GENES:
    sc.pl.umap(adata, color=gene, show=False)
    plt.savefig(f"figures/umap_{gene}.png"); plt.close()
adata.write_h5ad("output/clustered.h5ad")
`,
    stdout: "2638 cells x 1838 genes\nleiden: 9 clusters\nwrote output/cluster_markers.csv (16542 rows)\nwrote 40 figures\nwrote output/clustered.h5ad (X log-normalized, obs: leiden, obsm: X_pca, X_umap)",
    outputs: {
        "output/cluster_markers.csv": lines("group,names,scores,logfoldchanges,pvals,pvals_adj",
            ...range(90, (i) => {
                const rank = i % 10;
                const p = 30 - rank * 2 + (scatter(i + 3, 90) / 10);
                const score = (24 - rank * 1.7 + scatter(i + 1, 150) / 100).toFixed(3);
                return `${Math.floor(i / 10)},${GENES[scatter(i + 11, GENES.length)] ?? ""},${score},${(4.2 - rank * 0.3 + scatter(i + 7, 60) / 100).toFixed(3)},${(10 ** -p).toExponential(2)},${(10 ** (2.4 - p)).toExponential(2)}`;
            })),
        "output/clustered.h5ad": "HDF",
        ...Object.fromEntries(GENES.map((gene) => [`figures/umap_${gene}.png`, "PNG"])),
    },
};

const DRUGS = range(40, (i) => `CPD${String(i + 1).padStart(3, "0")}`);

const DOSE_STEP: StepOutputs = {
    stepId: "T2S1",
    plan: {
        name: "Dose response",
        question: "How potent is each compound of the screen?",
        acceptance: ["A table with the potency of each compound and its interval", "A plot for each compound"],
        goal: "Find the most potent compounds of the screen.",
    },
    script: `library(drc)
d <- read.csv("/project/src-cohort/viability.csv")
fits <- lapply(split(d, d$compound), function(x) drm(viability ~ dose_um, data = x, fct = LL.4()))
write.csv(ic50_table(fits), "output/ic50_by_compound.csv", row.names = FALSE)
for (cpd in names(fits)) { png(sprintf("figures/curve_%s.png", cpd)); plot(fits[[cpd]]); dev.off() }
saveRDS(fits, "output/drc_fits.rds")
`,
    stdout: "40 compounds, 9 doses, 3 replicates\nwrote output/ic50_by_compound.csv (40 rows)\nwrote 40 figures\nwrote output/drc_fits.rds (a named list of 40 drc models, four-parameter log-logistic)\nCPD017 did not converge: its IC50 is NA",
    outputs: {
        "output/ic50_by_compound.csv": lines("compound,ic50_um,ic50_low,ic50_high,hill", ...DRUGS.map((drug, i) => (i === 16 ? `${drug},NA,NA,NA,NA` : `${drug},${(0.2 + i * 0.3).toFixed(2)},${(0.1 + i * 0.25).toFixed(2)},${(0.4 + i * 0.36).toFixed(2)},1.${i % 9}`))),
        "output/drc_fits.rds": "RDX3",
        ...Object.fromEntries(DRUGS.map((drug) => [`figures/curve_${drug}.png`, "PNG"])),
    },
};

// ── A step that writes a dataset of many files beside a table ───────────────

const STORE_STEP: StepOutputs = {
    stepId: "T1S4",
    plan: {
        name: "Integration",
        question: "Which cell populations do the donors share, once the effect of the donor is removed?",
        acceptance: ["The integrated cells with their raw counts", "The number of cells of each donor in each cluster"],
        goal: "Find the cell populations of the liver that the donors share.",
    },
    script: `import scanpy as sc

adata = sc.read_h5ad("/project/src-cohort/liver.h5ad")
adata = adata[adata.obs["pct_counts_mt"] < 15].copy()
adata.layers["counts"] = adata.X.copy()
sc.pp.normalize_total(adata, target_sum=1e4); sc.pp.log1p(adata)
sc.external.pp.harmony_integrate(adata, key="donor")
sc.pp.neighbors(adata, use_rep="X_pca_harmony"); sc.tl.leiden(adata, resolution=0.6)
adata.write_zarr("output/integrated.zarr", chunks=(1000, 500))
adata.obs.groupby(["donor", "leiden"]).size().unstack().to_csv("output/cells_per_donor.csv")
`,
    stdout: "18 donors, 41203 cells x 24110 genes after the filter\nharmony converged after 4 iterations\nleiden: 14 clusters\nwrote output/integrated.zarr (X log-normalized, layers: counts, obs: donor, leiden, obsm: X_pca_harmony)\nwrote output/cells_per_donor.csv (18 rows)",
    outputs: {
        "output/cells_per_donor.csv": lines("donor,0,1,2,3", ...range(18, (i) => `D${String(i + 1).padStart(2, "0")},${scatter(i + 1, 900)},${scatter(i + 5, 700)},${scatter(i + 9, 500)},${scatter(i + 13, 300)}`)),
        "output/integrated.zarr/zarr.json": '{"zarr_format":3,"node_type":"group","attributes":{"encoding-type":"anndata","encoding-version":"0.1.0"}}',
        ...Object.fromEntries(["X", "layers/counts"].flatMap((array) => range(240, (i) => [`output/integrated.zarr/${array}/c/${Math.floor(i / 48)}/${i % 48}`, "CHUNK"]))),
        ...Object.fromEntries(["X", "layers", "layers/counts", "obs", "var", "obsm"].map((node) => [`output/integrated.zarr/${node}/zarr.json`, '{"zarr_format":3}'])),
    },
};

const MATRIX_STEP: StepOutputs = {
    stepId: "T2S2",
    plan: {
        name: "Cell calling",
        question: "Which droplets of the raw matrix hold a cell?",
        acceptance: ["The filtered count matrix", "The test of each droplet"],
        goal: "Find the cell types of the sample.",
    },
    script: `library(Seurat); library(DropletUtils)
raw <- Read10X_h5("/project/src-cohort/raw_feature_bc_matrix.h5")
calls <- emptyDrops(raw)
kept <- raw[, which(calls$FDR <= 0.01)]
write10xCounts("output/filtered", kept, version = "3")
write.csv(as.data.frame(calls), "output/empty_drops.csv")
`,
    stdout: "raw: 36601 genes x 737280 barcodes\nemptyDrops: 5211 cells at FDR 0.01\nwrote output/filtered (matrix.mtx, features.tsv, barcodes.tsv)\nwrote output/empty_drops.csv",
    outputs: {
        "output/empty_drops.csv": lines("barcode,Total,LogProb,PValue,Limited,FDR", ...range(40, (i) => `AAAC${String(scatter(i, 9999)).padStart(4, "0")}-1,${120 + scatter(i, 4000)},-${300 + scatter(i, 200)},0.0001,TRUE,${i % 4 === 0 ? "0.2" : "0.0004"}`)),
        "output/filtered/matrix.mtx": lines("%%MatrixMarket matrix coordinate integer general", "36601 5211 3", "1 1 4", "7 2 1", "40 3 9"),
        "output/filtered/features.tsv": lines("ENSG00000243485\tMIR1302-2HG\tGene Expression", "ENSG00000237613\tFAM138A\tGene Expression"),
        "output/filtered/barcodes.tsv": lines("AAACCTGAGAAACCAT-1", "AAACCTGAGAAACCGC-1", "AAACCTGAGAAACCTA-1"),
    },
};

const describeCases: readonly EvalCase[] = [
    describeCase({
        id: "notes-step-equal-plots",
        set: "dev",
        step: CLUSTER_STEP,
        script: "scripts/cluster.py",
        grade: all(
            describes("the plots", /^figures\/umap_/, /umap/i),
            describes("the marker table", /cluster_markers\.csv$/, /marker|differential|rank/i),
            describes("the clustered object", /clustered\.h5ad$/, /cluster|leiden/i),
        ),
    }),
    describeCase({
        id: "notes-step-equal-plots-held-out",
        set: "held-out",
        step: DOSE_STEP,
        script: "scripts/dose_response.R",
        grade: all(
            describes("the curves", /^figures\/curve_/, /dose|curve/i),
            describes("the IC50 table", /ic50_by_compound\.csv$/, /ic50/i),
            describes("the fitted models", /drc_fits\.rds$/, /model|fit/i),
        ),
    }),
    describeCase({
        id: "notes-step-store",
        set: "dev",
        step: STORE_STEP,
        script: "scripts/integrate.py",
        grade: all(
            describes("the store", /^output\/integrated\.zarr\//, /harmony|integrat/i),
            describes("the counts of the cells", /cells_per_donor\.csv$/, /donor/i),
        ),
    }),
    describeCase({
        id: "notes-step-store-held-out",
        set: "held-out",
        step: MATRIX_STEP,
        script: "scripts/empty_drops.R",
        grade: all(
            describes("the matrix", /^output\/filtered\//, /matrix|counts|10x/i),
            describes("the test of the droplets", /empty_drops\.csv$/, /empty|droplet/i),
        ),
    }),
];

export const fileNoteCases: readonly EvalCase[] = [...profileCases, ...describeCases];
