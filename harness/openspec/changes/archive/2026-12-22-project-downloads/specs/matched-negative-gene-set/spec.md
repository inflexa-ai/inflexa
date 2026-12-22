## ADDED Requirements

### Requirement: The curated datasets hold the phenotype sources, the homology map, and the STRING aliases

The curated datasets of `project-downloads` MUST hold six datasets with the ids `impc-phenotyping`, `hpo-annotations`, `opentargets-mouse-phenotype`, `opentargets-target-safety-event`, `mgi-mouse-human-homology`, and `string-aliases-human`. The `string-aliases-human` dataset MUST hold the artifact `9606.protein.aliases.v12.0.txt.gz` at the version 12.0, as a companion of `string-ppi-human`. The `contents` text of `string-ppi-human` MUST name `string-aliases-human` as the exact identifier join.

The `contents` text of each artifact MUST name the key columns and the identifier space. Where an absent row is not a negative, the text MUST say so. The `opentargets-mouse-phenotype` and `mgi-mouse-human-homology` datasets MUST declare no organism, because each table joins the mouse to the human. The `hpo-annotations` dataset MUST carry the identifier `LicenseRef-HPO` and the URL of the HPO license page, because the HPO license has no SPDX identifier.

#### Scenario: A word of a dataset gives its name

- **WHEN** an agent asks for the dataset `impc`
- **THEN** the call downloads nothing, and names `impc-phenotyping` with its title

#### Scenario: The STRING graph joins to GTEx on the Ensembl gene id

- **WHEN** an agent reads the `contents` text of the artifact of `string-aliases-human`
- **THEN** the text names the `Ensembl_gene` source as the filter that gives one Ensembl gene id per STRING protein id

#### Scenario: The catalog validates with the new entries

- **WHEN** the catalog is parsed
- **THEN** it validates, and each artifact of the datasets has an `https` URL on an official host

## MODIFIED Requirements

### Requirement: The translational-safety pack gives the method

The `translational-safety` skill pack MUST hold the reference file `references/matched-negative-gene-set.md`. The reference MUST give these parts:

- the six resolution routes and their statuses: `human_symbol`, `human_synonym`, `mouse_ortholog`, `mouse_class`, `ambiguous`, and `unresolved`
- the class rule: every human gene of the homology class of a `mouse_class` positive is excluded, and the positive leaves the matching
- the ambiguous rule: each candidate human gene of an `ambiguous` positive is excluded, and the positive leaves the matching
- the universe rule: the protein-coding genes, the top 10,000 by the median TPM of the tissue, with the gene type and the tissue as parameters
- the network rule: the STRING edges with a combined score of 700 or more between two universe genes, joined on the Ensembl gene id
- the metrics: the degree and the betweenness on the induced subgraph
- the isolated-gene rule: a universe gene with no STRING protein in the alias table gets the flag `in_string` false
- the other case of the flag: a gene with a protein and no edge keeps the flag `in_string` true
- the covariate columns: the base-10 logarithm of the value plus 1, under the names `log_tpm`, `log_degree`, and `log_betweenness`
- the four exclusion sources with their term ids, named as the mouse phenotypes, the human phenotypes, the safety events, and the viability calls
- the rule that DILImap is a positive source and not an exclusion source
- the identifier rules: the two spellings of the MGI id, and the two spellings of the tissue id
- the text rules: the case of the event text, and the list in the top-level class column
- the viability rule: a homozygous or a hemizygous lethal IMPC call excludes a gene from both tiers
- the precedence rule: a subviable call is a flag, and a lethal call outranks each other call of the gene
- the tested rule: a colony is tested when a procedure id with the prefix `IMPC_CBC_` is successful with the four parameter names in full
- the two definitions `annotation_free` and `tested_clean`, each with its rule, its pros, and its cons, and the tier rule for the zygosity
- the matching cells: joint cells of 10 expression deciles by 5 degree quintiles by 5 betweenness quintiles, cut on the positives
- the matching draw: the quota per cell, the draw without replacement with a fixed seed, and the two shortfall rules
- the diagnostics: the SMD, the KS statistic, and the p-value per matched covariate
- the AUC: one logistic model on the three matched covariates, and a null value when a class holds fewer than 5 genes
- the studied-gene diagnostic: the count of GO gene sets per gene, reported with its SMD and not matched
- the absent-source rule
- the five output files with their columns, as the design gives them
- the anti-patterns

The reference MUST name each dataset by what it is. It MUST NOT name a path, a directory, a file name, a format, or a tool that finds a file. It MUST name the five output files that the run writes. Those files are the deliverable of the step, not a detail of the installer.

The tissue MUST be a parameter, and the liver MUST be the worked example. The `SKILL.md` of the pack MUST point to the reference, and it MUST list the reference in its References table. It MUST carry the five anti-patterns in its "Do NOT" section.

#### Scenario: An agent finds the method by a search

- **WHEN** the translational-safety agent calls `skill_search` with the query "matched negative"
- **THEN** the result names `references/matched-negative-gene-set.md` in the `translational-safety` pack

#### Scenario: The reference names no location

- **WHEN** the reference is read
- **THEN** it names the expression table, the network, the phenotype sources, and the homology map by what each is
- **AND** it gives no path, no file name, no format, and no tool for any of them

#### Scenario: The tissue is a parameter

- **WHEN** a request names a tissue other than the liver
- **THEN** the tissue column, the exclusion terms, and the biosample id change with the tissue, and the method does not

### Requirement: An absent exclusion source stops the negatives file

When a source of step 3 is absent from the project files, the step MUST write the exclusion audit with the sources that it has. It MUST NOT write `negatives.csv`, and it MUST name the absent source in its summary. The `annotation_free` label MUST mean that these four exclusion sources were applied: the mouse phenotypes, the human phenotypes, the safety events, and the viability calls. The viability calls count only when `exclude_lethal` is on. The `tested_clean` definition also needs the IMPC completeness file. A definition whose source is absent gets no set, and the other definition still runs.

Two sources outside step 3 have their own rule. Without the STRING alias table the step MUST compute no network metrics and write no negatives file. Without the homology reports each mouse-only symbol MUST get the status `unresolved`.

#### Scenario: The HPO table is absent

- **WHEN** the step finds no HPO gene-to-phenotype table in the project files
- **THEN** it writes `positives_resolved.csv`, `universe_metrics.csv`, and `exclusion_audit.csv` with three sources
- **AND** it writes no `negatives.csv`, and its summary names the HPO table

#### Scenario: The mouse screens are absent and the lethal rule is off

- **WHEN** the step finds no IMPC phenotyping release, and the request sets `exclude_lethal` to off
- **THEN** it writes the `annotation_free` set from the mouse phenotype dataset, the HPO table, and the safety events
- **AND** it writes no `tested_clean` set, and its summary names the absent release

#### Scenario: The STRING alias table is absent

- **WHEN** the step finds the network but no alias table
- **THEN** it computes no network metrics, it writes no negatives file, and its summary names the absent table

#### Scenario: The planner sees the sources absent

- **WHEN** the planner reads a request for matched negatives, and the data profile shows no phenotype annotation source
- **THEN** the planner can `ask` with a question that names the absent sources by what they are

## REMOVED Requirements

### Requirement: The catalog holds the phenotype sources, the homology map, and the STRING aliases

**Reason**: "The curated datasets hold the phenotype sources, the homology map, and the STRING aliases" replaces it. The catalog has no install, no receipt, and no recommendation.
**Migration**: None.
