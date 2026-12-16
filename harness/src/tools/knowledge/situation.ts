/**
 * The situation fields as a flat tool input. Each `.describe()` is the whole
 * of what the model knows about a field, thus the descriptions carry the
 * definitions of the terms, and they tell the planner where in the Data
 * Context each value comes from.
 */

import { z } from "zod";

import type { KnowledgeSituation, KnowledgePreferences } from "./client.js";

export const SituationFieldsSchema = z.object({
    question: z
        .enum([
            "differential_expression",
            "enrichment",
            "qc",
            "full_plan",
            "tf_activity",
            "deconvolution",
            "coexpression",
            "clustering",
            "survival",
            "signature_scoring",
            "dose_response",
        ])
        .describe(
            "What the plan needs a procedure for. `full_plan` returns QC, filtering, the model, the test, shrinkage, multiple testing, enrichment, and the report in one answer. " +
                "Use `differential_expression` when the research question does not ask for pathways or gene sets; an enrichment step the user did not ask for is unasked scope. " +
                "When the plan needs a test of gene sets or of a gene list beside its question, keep the question and add `enrichment` to `extra_analyses`: the answer then gives the rules of that step. " +
                "Use `enrichment` when a results table is the input and no new test is fitted, and `qc` when the question stops at the sample structure. " +
                "Use `tf_activity` for regulator or pathway activity, `deconvolution` for cell type proportions, `coexpression` for modules, `clustering` for sample subgroups, `survival` for an outcome association, " +
                "and `signature_scoring` for a per-sample score, or with `classifier: true` for a classifier of the samples. " +
                "Use `dose_response` when the question asks at which exposure the expression leaves the control: the walk fits a curve per gene over the dose, takes the benchmark dose of each gene set, " +
                "reads the transcriptomic point of departure from the lowest set median, and divides it by an efficacious exposure for the exposure margin. " +
                "A `dose_response` situation carries `n_dose_levels`, `tissue`, and `exposure_axis`, because the fit, the point of departure, and the margin each stop without one of them, " +
                "and it carries `control_placement`, `grid_complete`, `recovery_group`, and `n_compounds` when the design holds them.",
        ),
    modality: z
        .enum(["bulk_rna_seq", "microarray", "tempo_seq"])
        .describe(
            "The platform that measured the expression: `bulk_rna_seq` for a sequencing run over the whole transcriptome; `microarray` for the probe intensities of a hybridization array, the platform of the legacy toxicogenomics compendia; " +
                "`tempo_seq` for the targeted read counts of a TempO-Seq probe panel, where the panel and not the transcriptome is the gene universe. " +
                "An array reads no sequence, thus it has no read count and no library size: a `microarray` takes `data_state` `log_normalized`, `de_results`, or `effect_sizes_only`, and `fastq`, `counts`, or `tpm_or_fpkm` stops the plan as a contradiction. " +
                "A probe panel is a sequencing assay and it keeps the read count, thus `tempo_seq` takes `counts`; a panel gives no transcript length, thus never `tpm_or_fpkm`.",
        ),
    data_state: z
        .enum(["fastq", "counts", "tpm_or_fpkm", "log_normalized", "de_results", "effect_sizes_only"])
        .describe(
            "The state of the expression data in the inputs: raw reads, a raw integer count matrix, TPM/FPKM/RPKM abundances, or log-scale normalized values (log-CPM, microarray). " +
                "`de_results` is a table of contrasts with an effect size and a p-value per gene, and `effect_sizes_only` the same table with no p-value. " +
                "A table of contrasts holds no value of a sample and no variance inside a dose group: without the p-values no step counts calls at a false discovery rate, and either table stops a benchmark dose fit.",
        ),
    count_source: z
        .enum(["salmon", "kallisto", "star_featurecounts", "rsem", "unknown"])
        .optional()
        .describe(
            "The quantifier that produced the counts, when the profile names one. The quantifier does not establish the length correction; `import_state` does.",
        ),
    import_state: z
        .enum(["quantifications", "estimated_counts_with_lengths", "corrected_counts", "integer_counts", "unknown"])
        .optional()
        .describe(
            "The import state of a count table from a transcript quantifier (Salmon, kallisto, RSEM): whether the length correction occurred. Read it from the profile. " +
                "`quantifications`: per-sample quantification files (quant.sf or abundance.h5) or a quantification directory, plus a transcript-to-gene map. " +
                "`estimated_counts_with_lengths`: a fractional gene-by-sample matrix plus a table of average transcript lengths per gene and sample. " +
                "`corrected_counts`: a table described as lengthScaledTPM or scaledTPM counts. " +
                "`integer_counts`: integer counts from an aligner and a counter (STAR, featureCounts) or from a 3' protocol, with no length data. " +
                "`unknown`: a count table from a quantifier with no statement of the correction. Omit when `data_state` is not `counts`.",
        ),
    organism: z
        .enum(["human", "mouse", "rat", "dog", "monkey", "other"])
        .describe(
            "The organism of the samples. `rat`, `dog`, and `monkey` are the species of a regulatory toxicology study; use `other` only for a species this list does not name.",
        ),
    n_groups: z
        .number()
        .int()
        .min(1)
        .describe(
            "The number of levels of the condition of interest (2 for a two-group comparison; 4 for a 2x2 design; 1 when `continuous_predictor` names the variable of interest).",
        ),
    n_per_group_min: z
        .number()
        .int()
        .min(1)
        .describe(
            "The smallest number of biological samples in any group, after technical replicates are summed. 1 means a group has no replication. In a time course, the smallest number in one group at one time point. With a nested block, the smallest number of blocks (for example animals) in one group. With a continuous predictor, the number of samples.",
        ),
    n_per_group_max: z
        .number()
        .int()
        .min(1)
        .describe(
            "The largest number of biological samples in any group. In a time course, the largest number in one group at one time point. With a nested block, the largest number of blocks in one group. With a continuous predictor, the number of samples.",
        ),
    n_samples: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
            "The total number of biological samples in the analysis, after technical replicates are summed. Give it whenever the profile states it: the per-group extrema do not give the total for three or more groups, and the rules on a small cohort read it.",
        ),
    n_events: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
            "For a survival question, the number of samples with an observed event (event indicator 1) in the outcome column. Omit when the question is not survival or the count is not in the profile.",
        ),
    paired: z.boolean().describe("True when each subject contributes a sample to more than one condition (paired or repeated measures)."),
    blocking_factor: z
        .enum(["individual", "cell_line", "litter", "site", "pair", "plate", "other"])
        .nullable()
        .optional()
        .describe(
            "The role of the blocking factor that is not the condition, never its column name: `individual` when the same subject, donor, or animal gives more than one sample; `cell_line`; `litter`; `site` for a center or a lab of a multi-site study; `pair` for matched pairs of different individuals; `plate` when the samples sit on culture or assay plates and one plate holds a set of them; `other`. Omit when there is none. The column name stays in the step.",
        ),
    block_structure: z
        .enum(["crossed", "nested"])
        .optional()
        .describe(
            "How the blocking factor relates to the condition: `crossed` when each block holds samples of more than one condition (a donor with a treated and a control sample); `nested` when each block lies inside one condition (several samples from one animal of one genotype), thus the block is the unit of replication. Omit when there is no blocking factor.",
        ),
    batch: z
        .enum(["none", "known_balanced", "known_confounded", "known_unbalanced", "suspected"])
        .describe(
            "The batch structure: none; a known batch whose levels each hold every condition; a known batch whose levels coincide with the conditions; a known batch whose levels do not each hold every condition but at least one level holds two conditions (estimable, unbalanced); or a suspected structure (dates, lanes, plates) the metadata does not name.",
        ),
    covariates: z
        .array(z.enum(["sex", "age", "clinical", "technical", "derived_score", "other"]))
        .optional()
        .describe(
            'The role of each other sample covariate that the Data Context or the user request names as a candidate for the design, one entry per covariate and never a column name, for example ["sex", "age"]: `clinical` for a stage, a grade, or a diagnosis; `technical` for a variable that is not the batch, for example the RNA integrity. ' +
                "A score that an earlier step of the plan computes from the data, for example a composition estimate or a signature score, is also a candidate when the plan considers it for the design: send `derived_score` for it. " +
                "Send a candidate also when it is not balanced across the conditions, or when the design has too few samples to hold it: the rules then say whether the fit holds it, and how the plan states it. " +
                "Omit only when the Data Context and the user request name no such covariate and the plan computes no such score. The column names stay in the step.",
        ),
    n_timepoints: z.number().int().min(1).nullable().optional().describe("The number of time points when the design is a time course. Omit otherwise."),
    continuous_predictor: z
        .enum(["dose", "time", "age", "score", "other"])
        .nullable()
        .optional()
        .describe(
            "The role of the numeric variable of interest, never its column name, when the research question is a trend over that value and not a comparison of groups: `dose`, `time`, `age`, `score`, or `other`. Then set `n_groups` to 1 and the per-group counts to the number of samples. Omit when the variable of interest is a factor. The column name stays in the step.",
        ),
    technical_replicates: z
        .boolean()
        .optional()
        .describe(
            "Set true when some columns of the count table are technical replicates of one biological sample, for example one library sequenced on two lanes or two runs. Omit when each column is one biological sample.",
        ),
    sample_exclusions: z
        .boolean()
        .optional()
        .describe(
            "Set true when the plan drops some delivered samples before the analysis, for example an on-treatment biopsy in a pre-treatment cohort or a failed library. The service then adds a cohort assembly step that counts the units per group after the drop, so the plan states no count before that step. Omit when every delivered sample enters the primary analysis: " +
                "a sample that only a sensitivity analysis leaves out is not a drop (send `outlier_sample` in `quality_flags` for it), and a sample that the delivered data does not hold is not a drop.",
        ),
    heterogeneous_samples: z
        .boolean()
        .optional()
        .describe(
            "Set true when the samples come from different persons of a population, for example the tumors of a patient cohort or the donors of a tissue bank. Omit for a designed experiment on one material under one protocol, for example a cell line, an organoid, or inbred animals. The service then adds a permutation calibration step after the test of a count model.",
        ),
    feature_level: z
        .enum(["gene", "exon", "transcript"])
        .optional()
        .describe(
            "The row unit of the count table: `gene` for one row per gene; `exon` for one row per exon or counting bin with the gene of each row, as featureCounts at the feature level writes it; `transcript` for one row per transcript, as tximport writes with txOut or a quantifier table delivers. Omit for a gene-level table or when `data_state` is not counts.",
        ),
    library_type: z
        .enum(["polyA", "total", "three_prime", "targeted_amplicon", "unknown"])
        .optional()
        .describe(
            "The library preparation, when known. `targeted_amplicon` for a targeted RNA panel of amplicons, for example an AmpliSeq panel on Ion Torrent: the panel is the gene universe, and an amplicon count has no gene length dependence.",
        ),
    strandedness: z
        .enum(["verified", "declared_unverified", "unknown"])
        .optional()
        .describe("Whether the strandedness was verified against the quantification, declared but not verified, or unknown."),
    interaction: z
        .boolean()
        .optional()
        .describe(
            "True only when the question is a factorial interaction of two factors (for example genotype by treatment, with `n_groups` >= 4 counting the cells). " +
                "Do not set true for a time course (which tests condition by time itself) or to request named contrasts among three or more groups of a single factor.",
        ),
    classifier: z
        .boolean()
        .optional()
        .describe(
            "Set true when the question is a classifier of the samples into classes (a model that predicts the class of a sample from its expression, with cross-validation). Omit for a per-sample score.",
        ),
    extra_analyses: z
        .array(
            z.enum([
                "enrichment",
                "variance_partition",
                "tf_activity",
                "pathway_activity",
                "signature_scoring",
                "deconvolution",
                "coexpression",
                "clustering",
                "survival",
                "transcript_level",
                "annotation",
                "reference_module_score",
                "classifier_call",
            ]),
        )
        .optional()
        .describe(
            "Analyses the research question asks for beside the question kind, for example a regulator activity beside a differential expression. Each joins the procedure at its place. " +
                "Add `enrichment` when the research question asks for a test of gene sets or of a gene list beside the question kind; `enrichment_input` then selects what the step takes. " +
                "Add `annotation` when the rows of the count table are not gene symbols (Ensembl or Entrez identifiers) and a later step needs symbols: the identifier map is then a vetted step with its own template, and no other step rebuilds it. " +
                "Add `reference_module_score` for a score of each sample against a reference co-expression module set, and `classifier_call` for the call of a validated classifier on each sample. " +
                "Each of the two contrasts two levels of the group column, thus either one needs two or more groups, a time course, or a numeric predictor. Omit when none.",
        ),
    preferred_language: z
        .enum(["R", "python"])
        .optional()
        .describe(
            "The script language the user asked for, when the user constraints name one. The answer then names the template in that language when the method has one. Omit otherwise.",
        ),
    enrichment_input: z
        .enum(["ranked_list", "gene_list", "sample_scores"])
        .optional()
        .describe(
            "What the enrichment step takes: `ranked_list` for every tested gene ranked by a statistic (the default), `gene_list` for a discrete list such as the significant genes, `sample_scores` for a pathway score per sample. Omit when neither the question nor `extra_analyses` asks for an enrichment.",
        ),
    quality_flags: z
        .array(
            z.enum([
                "low_depth_sample",
                "outlier_sample",
                "sample_identity_doubt",
                "high_duplication",
                "degraded_rna",
                "integrity_unmeasured",
                "dominant_feature",
            ]),
        )
        .optional()
        .describe(
            "The quality concerns of the profile as typed flags: a sample with a library size far below the median; a sample that does not cluster with its group, or a sample whose quality the source record or the user request puts in doubt while it stays in the primary analysis (`outlier_sample`); a doubt about the identity of a sample; high duplication; degraded RNA (a low RNA integrity number, a 3' coverage bias, or formalin-fixed material); " +
                "no measure of the RNA integrity per sample (`integrity_unmeasured`: the sample table holds no integrity number, and the input holds no reads for a coverage ratio); " +
                "one feature that holds a large share of the reads of one or more samples (`dominant_feature`), when the profile or the user request states that share.",
        ),
    tissue: z
        .enum(["liver", "kidney", "heart", "muscle", "brain", "adipose", "blood", "other"])
        .optional()
        .describe(
            "The tissue the samples come from: `liver`, `kidney`, `heart`, `muscle` for skeletal muscle, `brain` whole or one region, `adipose`, `blood` whole or a fraction, " +
                "or `other` for a tissue this list does not name, for example a cell line. " +
                "A transcriptomic point of departure belongs to the tissue of its samples, and the point of departure of one tissue says nothing about another, thus one call covers one tissue and the exposure margin stops without this field. " +
                "Read it from the sample description of the profile or from the user request. Omit it when the question is not `dose_response`, or when the samples are not from one tissue.",
        ),
    exposure_axis: z
        .enum(["administered_dose", "in_vitro_concentration", "systemic_exposure"])
        .optional()
        .describe(
            "The axis on which the exposure values of the study lie: `administered_dose` for the dose the study gives to the animal or to the culture, for example in mg/kg; " +
                "`in_vitro_concentration` for the concentration of the compound in the medium of a cell culture; `systemic_exposure` for a measured level in the plasma, for example a Cmax or an AUC. " +
                "The exposure margin divides the point of departure by an efficacious exposure, and that quotient means something only when both values lie on one axis and in one unit. " +
                "Thus the margin stops without this field, and `in_vitro_concentration` stops it too, because a concentration in a medium is no dose of an intact organism and the extrapolation from in vitro to in vivo comes first. " +
                "Read it from the dose column of the profile or from the user request. Omit it when the question is not `dose_response`.",
        ),
    n_dose_levels: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
            "The number of dose levels of the design, the control level included. The dose levels are groups of the design, thus this count is at most `n_groups`, " +
                "unless `continuous_predictor` is `dose` and the dose itself, not a group, is the factor of interest. " +
                "Three levels is the floor of the walk: the model families of the average hold three or more parameters, thus below three levels no gene and no gene set has a benchmark dose and the point of departure stops. " +
                "Read it from the dose column of the profile. Omit it when the question is not `dose_response`.",
        ),
    n_compounds: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
            "The number of compounds the study exposes the samples to. One call covers one compound: no design term names a compound as a factor, and the point of departure and the exposure margin each give one value for one compound. " +
                "Thus 2 or more says that the plan runs the walk one time for each compound, each run over the samples of that compound and the control samples of that compound, and it pools no two compounds in one fit. " +
                "Read it from the sample table of the profile. Omit it when the question is not `dose_response`.",
        ),
    control_placement: z
        .enum(["single_baseline", "per_time", "per_block", "per_time_and_block"])
        .optional()
        .describe(
            "Where the control samples sit in the design, which decides the samples that form the contrast of each treated sample: `single_baseline` when one control group serves every treated group; " +
                "`per_time` when each time point holds its own control group; `per_block` when each block, for example a plate, holds its own control group; `per_time_and_block` for both. " +
                "With a control at each time the design takes the dose and the time as fixed factors and the control of the same time as the reference level, so that a time effect all dose levels share leaves the dose contrast. " +
                "`per_time` and `per_time_and_block` need `n_timepoints` or `continuous_predictor: time`, and `per_block` and `per_time_and_block` need `blocking_factor`. " +
                "Read it from the sample table of the profile. Omit it when the question is not `dose_response`.",
        ),
    grid_complete: z
        .boolean()
        .optional()
        .describe(
            "Whether every cell of the grid of the dose levels, the times, and the blocks holds at least one sample. Set false when a cell holds none: a model that assumes every cell, " +
                "for example a cell-means model with one coefficient per combination or a full interaction of the factors, then carries a coefficient with no data and the design matrix loses rank. " +
                "The plan then fits the terms the design can estimate and states the estimable contrasts only. " +
                "Read it from the sample table of the profile. Omit it when every cell holds a sample.",
        ),
    recovery_group: z
        .boolean()
        .optional()
        .describe(
            "Set true when the study holds a group that it observes after the exposure ends, for example animals that rest after the last dose. " +
                "Such a group carries no dose at the time of its sample, thus it lies at no point of the dose-response curve and the fit leaves it out; " +
                "a recovery sample placed at the dose of its exposure makes the response of that dose lower than the exposure gives. " +
                "Read it from the time column or the group labels of the sample table. Omit it when the study samples every group during the exposure.",
        ),
    n_sample_sets: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
            "The count of the sample sets of the study: the tissues, the regions, or the cell types that the samples come from, when each one has its own expression program. " +
                "A co-expression network then belongs to each set, and the rules select a consensus network when every set meets the sample floor. " +
                "Send `n_samples_smallest_set` beside it when the study holds two or more sets. Omit when the samples come from one set.",
        ),
    n_samples_smallest_set: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
            "The sample count of the smallest sample set, when the study holds two or more sample sets (`n_sample_sets` >= 2). " +
                "A set below the sample floor of a co-expression network carries no network of its own, thus the consensus network gives way to one network of all the samples with the set removed as a covariate. " +
                "Send it whenever `n_sample_sets` is 2 or more; omit when there is only one set.",
        ),
    raw_signal: z
        .enum(["illumina_summary_with_detection"])
        .optional()
        .describe(
            "The raw signal table of an array study that the walk normalizes itself before QC and downstream steps: `illumina_summary_with_detection` for a non-normalized Illumina BeadChip summary signal table with a detection p-value column per array. " +
                "Use only with `modality: microarray`, and set `data_state: log_normalized` beside it (the state the normalization step writes and every later step reads). " +
                "Omit when the delivered matrix is already normalized by the producer.",
        ),
});

export type SituationFields = z.infer<typeof SituationFieldsSchema>;

/** The situation as the client sends it: the fields as given, with the caller preference held out of the situation fields. */
export function toSituation(fields: SituationFields): KnowledgeSituation {
    const { preferred_language: _omitted, ...situation } = fields;
    return situation;
}

/** The preferences of the caller, beside the situation: the language of the template. */
export function toPreferences(fields: SituationFields): KnowledgePreferences | undefined {
    return fields.preferred_language ? { language: fields.preferred_language } : undefined;
}

/** One worked example, in the descriptions of the two planner tools. Examples raise complex-parameter accuracy. */
export const SITUATION_EXAMPLE =
    '{"question":"differential_expression","modality":"bulk_rna_seq","data_state":"counts","count_source":"salmon","import_state":"unknown","organism":"human",' +
    '"n_groups":2,"n_per_group_min":6,"n_per_group_max":6,"paired":false,"batch":"none","quality_flags":["low_depth_sample"]}';
