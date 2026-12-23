/** One file of a curated dataset. `contents` says what the file holds and how to read it. */
export type CuratedFile = { readonly path: string; readonly url: string; readonly contents: string };

/** A dataset that `download` takes by name. */
export type CuratedDataset = {
    readonly name: string;
    /** The release of the publisher, or `current` when the publisher replaces the files in place. */
    readonly version: string;
    readonly title: string;
    /** The SPDX identifier, or the name of the terms of the publisher. */
    readonly license: string;
    readonly files: readonly CuratedFile[];
};

// The list holds no digest: a publisher that replaces its files in place makes each one stale, and the download ledger
// records the hash of the bytes that came.
export const CURATED_DATASETS: readonly CuratedDataset[] = [
    {
        name: "ncbi-gene-human",
        version: "current",
        title: "NCBI human gene identifiers",
        license: "NCBI-Molecular-Data-Usage-Policy",
        files: [
            {
                path: "Homo_sapiens.gene_info.gz",
                url: "https://ftp.ncbi.nlm.nih.gov/gene/DATA/GENE_INFO/Mammalia/Homo_sapiens.gene_info.gz",
                contents:
                    "One row per gene, gzipped, header line prefixed '#'. Key columns: GeneID (Entrez), Symbol (HGNC), Synonyms, dbXrefs (holds Ensembl: and HGNC: cross-references, '|'-separated), type_of_gene.",
            },
        ],
    },
    {
        name: "ncbi-gene-mouse",
        version: "current",
        title: "NCBI mouse gene identifiers",
        license: "NCBI-Molecular-Data-Usage-Policy",
        files: [
            {
                path: "Mus_musculus.gene_info.gz",
                url: "https://ftp.ncbi.nlm.nih.gov/gene/DATA/GENE_INFO/Mammalia/Mus_musculus.gene_info.gz",
                contents:
                    "One row per gene, gzipped, header line prefixed '#'. Key columns: GeneID (Entrez), Symbol (MGI), Synonyms, dbXrefs (holds Ensembl: and MGI: cross-references, '|'-separated), type_of_gene.",
            },
        ],
    },
    {
        name: "ncbi-gene-rat",
        version: "current",
        title: "NCBI rat gene identifiers",
        license: "NCBI-Molecular-Data-Usage-Policy",
        files: [
            {
                path: "Rattus_norvegicus.gene_info.gz",
                url: "https://ftp.ncbi.nlm.nih.gov/gene/DATA/GENE_INFO/Mammalia/Rattus_norvegicus.gene_info.gz",
                contents:
                    "One row per gene, gzipped, header line prefixed '#'. Key columns: GeneID (Entrez), Symbol (RGD), Synonyms, dbXrefs (holds Ensembl: and RGD: cross-references, '|'-separated), type_of_gene.",
            },
        ],
    },
    {
        name: "ncbi-gene2ensembl",
        version: "current",
        title: "NCBI Entrez-to-Ensembl gene mapping (all species)",
        license: "NCBI-Molecular-Data-Usage-Policy",
        files: [
            {
                path: "gene2ensembl.gz",
                url: "https://ftp.ncbi.nlm.nih.gov/gene/DATA/gene2ensembl.gz",
                contents:
                    "Every species in one gzipped table — filter on #tax_id first (9606 human, 10090 mouse, 10116 rat). Columns: #tax_id, GeneID, Ensembl_gene_identifier, RNA_nucleotide_accession.version, Ensembl_rna_identifier, protein_accession.version, Ensembl_protein_identifier.",
            },
        ],
    },
    {
        name: "ncbi-gene2refseq",
        version: "current",
        title: "NCBI Entrez-to-RefSeq accession mapping (all species, large)",
        license: "NCBI-Molecular-Data-Usage-Policy",
        files: [
            {
                path: "gene2refseq.gz",
                url: "https://ftp.ncbi.nlm.nih.gov/gene/DATA/gene2refseq.gz",
                contents:
                    "Every species in one gzipped table (~2.2 GB) — filter on #tax_id first, and prefer a streaming read. Columns: #tax_id, GeneID, status, RNA_nucleotide_accession.version, protein_accession.version, genomic_nucleotide_accession.version, Symbol.",
            },
        ],
    },
    {
        name: "uniprot-idmapping-human",
        version: "current",
        title: "UniProt human ID mapping",
        license: "CC-BY-4.0",
        files: [
            {
                path: "HUMAN_9606_idmapping_selected.tab.gz",
                url: "https://ftp.uniprot.org/pub/databases/uniprot/current_release/knowledgebase/idmapping/by_organism/HUMAN_9606_idmapping_selected.tab.gz",
                contents:
                    "Gzipped, 22 columns, NO header. Positional: 1 UniProtKB-AC, 2 UniProtKB-ID, 3 GeneID (Entrez), 4 RefSeq, 19 Ensembl, 20 Ensembl_TRS, 21 Ensembl_PRO. Multi-valued cells are '; '-separated.",
            },
        ],
    },
    {
        name: "uniprot-idmapping-mouse",
        version: "current",
        title: "UniProt mouse ID mapping",
        license: "CC-BY-4.0",
        files: [
            {
                path: "MOUSE_10090_idmapping_selected.tab.gz",
                url: "https://ftp.uniprot.org/pub/databases/uniprot/current_release/knowledgebase/idmapping/by_organism/MOUSE_10090_idmapping_selected.tab.gz",
                contents:
                    "Gzipped, 22 columns, NO header. Positional: 1 UniProtKB-AC, 2 UniProtKB-ID, 3 GeneID (Entrez), 4 RefSeq, 19 Ensembl, 20 Ensembl_TRS, 21 Ensembl_PRO. Multi-valued cells are '; '-separated.",
            },
        ],
    },
    {
        name: "uniprot-idmapping-rat",
        version: "current",
        title: "UniProt rat ID mapping",
        license: "CC-BY-4.0",
        files: [
            {
                path: "RAT_10116_idmapping_selected.tab.gz",
                url: "https://ftp.uniprot.org/pub/databases/uniprot/current_release/knowledgebase/idmapping/by_organism/RAT_10116_idmapping_selected.tab.gz",
                contents:
                    "Gzipped, 22 columns, NO header. Positional: 1 UniProtKB-AC, 2 UniProtKB-ID, 3 GeneID (Entrez), 4 RefSeq, 19 Ensembl, 20 Ensembl_TRS, 21 Ensembl_PRO. Multi-valued cells are '; '-separated.",
            },
        ],
    },
    {
        name: "uniprot-features-human",
        version: "current",
        title: "UniProt human protein features",
        license: "CC-BY-4.0",
        files: [
            {
                path: "uniprot_human_reviewed_features.gff.gz",
                url: "https://rest.uniprot.org/uniprotkb/stream?compressed=true&format=gff&query=%28proteome%3AUP000005640%29%20AND%20%28reviewed%3Atrue%29",
                contents:
                    "Gzipped GFF3, one row per feature, one '##gff-version 3' header line, and each row ends in a tab (a tenth empty field). Column 1 is the UniProtKB accession of the canonical isoform (no '-N' suffix); column 3 the feature type ('Domain', 'Region', 'Repeat', 'Zinc finger', 'Motif', 'Active site', 'Binding site', 'Modified residue', 'Chain', 'Transmembrane'); columns 4 and 5 the start and end residue, 1-based inclusive, on the canonical sequence. Column 9 holds percent-encoded attributes: Note= (the feature name: 'Protein kinase', 'BRCT 1', 'Phosphoserine') and evidence= (ECO codes, with the source such as PROSITE-ProRule or a PubMed ID). A site numbered on another isoform does not match these positions.",
            },
        ],
    },
    {
        name: "mgi-mouse-human-homology",
        version: "current",
        title: "MGI mouse-human homology classes",
        license: "CC-BY-4.0",
        files: [
            {
                path: "HOM_ProteinCoding.rpt",
                url: "https://www.informatics.jax.org/downloads/reports/HOM_ProteinCoding.rpt",
                contents:
                    "Tab-separated, NO header, about 780 KB, one row per mouse protein-coding gene with a one-to-one human ortholog. Positional columns: 1 MGI accession id, 2 mouse symbol, 3 mouse NCBI gene id, 4 HGNC id, 5 human symbol, 6 human NCBI gene id. The first choice for a mouse-to-human map.",
            },
            {
                path: "HOM_MouseHumanSequence.rpt",
                url: "https://www.informatics.jax.org/downloads/reports/HOM_MouseHumanSequence.rpt",
                contents:
                    "Tab-separated with a header, about 15 MB, one row per gene. The rows that share a 'DB Class Key' are one homology class across the two species, and a class can hold more than one gene of one species. Key columns: 'Common Organism Name' (mouse, laboratory or human), 'NCBI Taxon ID', Symbol, 'EntrezGene ID', 'Mouse MGI ID', 'HGNC ID'. Use it for a gene absent from the one-to-one file, and report the class size.",
            },
        ],
    },
    {
        name: "reactome-pathways",
        version: "current",
        title: "Reactome pathways",
        license: "CC0-1.0",
        files: [
            {
                path: "ReactomePathways.gmt",
                url: "https://reactome.org/download/current/ReactomePathways.gmt",
                contents:
                    "One pathway per line, tab-separated: pathway name, Reactome stable ID, then member gene symbols. Covers every Reactome species in one file — filter by pathway name suffix or join ReactomePathways.txt to restrict to one.",
            },
            {
                path: "ReactomePathways.txt",
                url: "https://reactome.org/download/current/ReactomePathways.txt",
                contents: "Pathway index, no header: stable ID, display name, species name. Join on stable ID to restrict the GMT to one species.",
            },
        ],
    },
    {
        name: "reactome-mappings",
        version: "current",
        title: "Reactome identifier mappings (large)",
        license: "CC0-1.0",
        files: [
            {
                path: "NCBI2Reactome_All_Levels.txt",
                url: "https://reactome.org/download/current/NCBI2Reactome_All_Levels.txt",
                contents:
                    "No header, every species: Entrez gene ID, Reactome pathway stable ID, pathway URL, pathway name, evidence code, species name. Filter on the species column.",
            },
            {
                path: "Ensembl2Reactome_All_Levels.txt",
                url: "https://reactome.org/download/current/Ensembl2Reactome_All_Levels.txt",
                contents:
                    "No header, every species: Ensembl gene ID, Reactome pathway stable ID, pathway URL, pathway name, evidence code, species name. Filter on the species column.",
            },
            {
                path: "UniProt2Reactome_All_Levels.txt",
                url: "https://reactome.org/download/current/UniProt2Reactome_All_Levels.txt",
                contents:
                    "No header, every species: UniProtKB accession, Reactome pathway stable ID, pathway URL, pathway name, evidence code, species name. Filter on the species column.",
            },
        ],
    },
    {
        name: "wikipathways-human",
        version: "2026.07.10",
        title: "WikiPathways human pathways",
        license: "CC0-1.0",
        files: [
            {
                path: "wikipathways_Homo_sapiens.gmt",
                url: "https://data.wikipathways.org/20260710/gmt/wikipathways-20260710-gmt-Homo_sapiens.gmt",
                contents:
                    "One pathway per line, tab-separated: '%'-delimited descriptor (name, WikiPathways ID, species), pathway URL, then member gene symbols (HGNC). Split the first field on '%' to recover a readable set name.",
            },
        ],
    },
    {
        name: "wikipathways-mouse",
        version: "2026.07.10",
        title: "WikiPathways mouse pathways",
        license: "CC0-1.0",
        files: [
            {
                path: "wikipathways_Mus_musculus.gmt",
                url: "https://data.wikipathways.org/20260710/gmt/wikipathways-20260710-gmt-Mus_musculus.gmt",
                contents:
                    "One pathway per line, tab-separated: '%'-delimited descriptor (name, WikiPathways ID, species), pathway URL, then member gene symbols (MGI). Split the first field on '%' to recover a readable set name.",
            },
        ],
    },
    {
        name: "wikipathways-rat",
        version: "2026.07.10",
        title: "WikiPathways rat pathways",
        license: "CC0-1.0",
        files: [
            {
                path: "wikipathways_Rattus_norvegicus.gmt",
                url: "https://data.wikipathways.org/20260710/gmt/wikipathways-20260710-gmt-Rattus_norvegicus.gmt",
                contents:
                    "One pathway per line, tab-separated: '%'-delimited descriptor (name, WikiPathways ID, species), pathway URL, then member gene symbols (RGD). Split the first field on '%' to recover a readable set name.",
            },
        ],
    },
    {
        name: "msigdb-hallmark-human",
        version: "2026.1",
        title: "MSigDB human hallmark gene sets",
        license: "MSigDB-License",
        files: [
            {
                path: "h.all.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/h.all.v2026.1.Hs.symbols.gmt",
                contents:
                    "50 hallmark sets, one per line, tab-separated: set name (HALLMARK_*), source URL, then member gene symbols (HGNC). Hallmark only — the C2/C5/C6/C7/C8 collections are not part of this dataset.",
            },
        ],
    },
    {
        name: "msigdb-hallmark-mouse",
        version: "2026.1",
        title: "MSigDB mouse hallmark gene sets",
        license: "MSigDB-License",
        files: [
            {
                path: "mh.all.v2026.1.Mm.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Mm/mh.all.v2026.1.Mm.symbols.gmt",
                contents:
                    "Mouse hallmark sets, one per line, tab-separated: set name, source URL, then member gene symbols (MGI). Hallmark only; GO, oncogenic and immunologic sets are separate datasets, and no dataset holds the remaining MSigDB collections.",
            },
        ],
    },
    {
        name: "msigdb-go-human",
        version: "2026.1",
        title: "MSigDB human GO gene sets",
        license: "MSigDB-License",
        files: [
            {
                path: "c5.go.bp.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c5.go.bp.v2026.1.Hs.symbols.gmt",
                contents:
                    "7,538 GO Biological Process sets, one per line, tab-separated: set name (GOBP_*), source URL, then member gene symbols (HGNC). The branch to reach for when the question is 'what process changed'. GO is a nested hierarchy, so parent and child sets share most of their members — expect blocks of correlated significant hits rather than independent findings, and collapse them before reporting a count.",
            },
            {
                path: "c5.go.cc.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c5.go.cc.v2026.1.Hs.symbols.gmt",
                contents:
                    "1,080 GO Cellular Component sets (GOCC_*), same tab-separated GMT shape and HGNC symbols. Localization rather than activity — the branch that detects a shift in where proteins sit (mitochondrial, ribosomal, cell-surface), which a process-level test often misses entirely.",
            },
            {
                path: "c5.go.mf.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c5.go.mf.v2026.1.Hs.symbols.gmt",
                contents:
                    "1,872 GO Molecular Function sets (GOMF_*), same tab-separated GMT shape and HGNC symbols. Biochemical activity of the gene product — binding, catalysis, transport. The narrowest of the three branches and the one whose sets are smallest, so it is the most sensitive to a low gene-count cutoff.",
            },
        ],
    },
    {
        name: "msigdb-go-mouse",
        version: "2026.1",
        title: "MSigDB mouse GO gene sets",
        license: "MSigDB-License",
        files: [
            {
                path: "m5.go.bp.v2026.1.Mm.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Mm/m5.go.bp.v2026.1.Mm.symbols.gmt",
                contents:
                    "7,781 GO Biological Process sets (GOBP_*), one per line, tab-separated: set name, source URL, then member gene symbols in MGI nomenclature. Nested hierarchy, so parent and child sets overlap heavily. Running this against human symbols matches almost nothing — case differs (Actb vs ACTB) and it fails silently as an empty result, not an error.",
            },
            {
                path: "m5.go.cc.v2026.1.Mm.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Mm/m5.go.cc.v2026.1.Mm.symbols.gmt",
                contents: "1,067 GO Cellular Component sets (GOCC_*), same GMT shape, MGI symbols. Subcellular localization rather than process.",
            },
            {
                path: "m5.go.mf.v2026.1.Mm.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Mm/m5.go.mf.v2026.1.Mm.symbols.gmt",
                contents: "1,899 GO Molecular Function sets (GOMF_*), same GMT shape, MGI symbols. Biochemical activity of the gene product.",
            },
        ],
    },
    {
        name: "msigdb-oncogenic-human",
        version: "2026.1",
        title: "MSigDB human oncogenic signature gene sets",
        license: "MSigDB-License",
        files: [
            {
                path: "c6.all.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c6.all.v2026.1.Hs.symbols.gmt",
                contents:
                    "189 sets, one per line, tab-separated: set name, source URL, then member gene symbols (HGNC). Set names encode the perturbation and its direction — a _UP suffix means genes rising when that oncogene is active, _DN means falling — so the two halves of one signature must be read as a pair and never merged. These are empirical cell-line responses, not curated pathways: enrichment says the profile resembles that perturbation, not that the pathway is mechanistically engaged.",
            },
        ],
    },
    {
        name: "msigdb-immunologic-human",
        version: "2026.1",
        title: "MSigDB human immunologic signature gene sets",
        license: "MSigDB-License",
        files: [
            {
                path: "c7.immunesigdb.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c7.immunesigdb.v2026.1.Hs.symbols.gmt",
                contents:
                    "4,872 sets, one per line, tab-separated: set name, source URL, then member gene symbols (HGNC). Every set is one side of a specific published two-condition comparison, and the name encodes both arms plus a _UP/_DN direction — so a hit means 'resembles that contrast', and reporting it without naming the contrast's cell type and stimulus is uninterpretable. The set count is large enough that FDR across the whole collection is severe; restrict to a relevant subset by name before testing where the question allows it.",
            },
        ],
    },
    {
        name: "msigdb-immunologic-mouse",
        version: "2026.1",
        title: "MSigDB mouse immunologic signature gene sets",
        license: "MSigDB-License",
        files: [
            {
                path: "m7.all.v2026.1.Mm.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Mm/m7.all.v2026.1.Mm.symbols.gmt",
                contents:
                    "787 sets, one per line, tab-separated: set name, source URL, then member gene symbols in MGI nomenclature. Each set is one arm of a published immune contrast with a _UP/_DN direction; name the contrast when reporting a hit. Mouse symbols, so it cannot be run against human data without an ortholog mapping step.",
            },
        ],
    },
    {
        name: "msigdb-canonical-pathways-human",
        version: "2026.1",
        title: "MSigDB human canonical pathways (KEGG MEDICUS, BioCarta, PID)",
        license: "MSigDB-License",
        files: [
            {
                path: "c2.cp.kegg_medicus.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c2.cp.kegg_medicus.v2026.1.Hs.symbols.gmt",
                contents:
                    "658 sets, one per line, tab-separated: set name (KEGG_MEDICUS_*), source URL, then member gene symbols (HGNC). This is the MEDICUS subset, the only KEGG content MSigDB may redistribute — it is NOT the legacy KEGG_* collection, so set names and membership do not match older KEGG results and the two are not comparable across releases.",
            },
            {
                path: "c2.cp.biocarta.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c2.cp.biocarta.v2026.1.Hs.symbols.gmt",
                contents:
                    "292 sets, one per line, tab-separated: set name (BIOCARTA_*), source URL, then member gene symbols (HGNC). Small, signalling-focused sets. BioCarta is no longer maintained upstream, so this is a historical snapshot — good for classical signalling cascades, unreliable for anything characterised in the last decade.",
            },
            {
                path: "c2.cp.pid.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c2.cp.pid.v2026.1.Hs.symbols.gmt",
                contents:
                    "196 sets, one per line, tab-separated: set name (PID_*), source URL, then member gene symbols (HGNC). The NCI Pathway Interaction Database, retired upstream and preserved here. Curated signalling pathways with tight membership — the sets are small, so enrichment on them is sensitive to a handful of genes.",
            },
        ],
    },
    {
        name: "msigdb-perturbations-human",
        version: "2026.1",
        title: "MSigDB human chemical and genetic perturbation gene sets",
        license: "MSigDB-License",
        files: [
            {
                path: "c2.cgp.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c2.cgp.v2026.1.Hs.symbols.gmt",
                contents:
                    "3,555 sets, one per line, tab-separated: set name, source URL, then member gene symbols (HGNC). Names are keyed to the publication's first author (WANG_*, LEE_*, MIKKELSEN_*) and carry a _UP/_DN direction — the two halves of a signature are a pair and must never be merged. These are observed responses in one study's model system, so a hit means the profile resembles that experiment, not that the same mechanism is engaged; report the perturbation and the system it was measured in.",
            },
        ],
    },
    {
        name: "msigdb-regulatory-targets-human",
        version: "2026.1",
        title: "MSigDB human regulatory target gene sets (TF and miRNA)",
        license: "MSigDB-License",
        files: [
            {
                path: "c3.tft.gtrd.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c3.tft.gtrd.v2026.1.Hs.symbols.gmt",
                contents:
                    "506 sets, one per line, tab-separated: the set name is the regulating TF's own gene symbol, then the source URL, then its predicted target symbols (HGNC). Targets are inferred from GTRD ChIP-seq binding near the TSS, so membership means 'bound', not 'regulated', and the sets carry NO direction — a set cannot say whether the TF activates or represses. Use a signed regulon resource when direction matters.",
            },
            {
                path: "c3.mir.mirdb.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c3.mir.mirdb.v2026.1.Hs.symbols.gmt",
                contents:
                    "2,377 sets, one per line, tab-separated: set name is the miRNA identifier, then the source URL, then predicted target gene symbols (HGNC). Sequence-based predictions from miRDB, unvalidated — false-positive rates are high per edge. Because miRNAs repress their targets, enrichment of a miRNA's target set among UP-regulated genes is evidence that the miRNA is LESS active, which is the opposite of the naive reading.",
            },
        ],
    },
    {
        name: "msigdb-cancer-modules-human",
        version: "2026.1",
        title: "MSigDB human computational cancer modules",
        license: "MSigDB-License",
        files: [
            {
                path: "c4.all.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c4.all.v2026.1.Hs.symbols.gmt",
                contents:
                    "1,006 sets, one per line, tab-separated: set name, source URL, then member gene symbols (HGNC). The name prefix identifies the derivation and they are not interchangeable: MODULE_* are cancer modules, GNF2_/MORF_/GCM_* are co-expression neighbourhoods of a named seed gene, GAVISH_* are single-cell meta-programs. All are data-derived, so a set carries no mechanism and many are unnamed by biology — report the module identifier and its derivation, never a mechanistic gloss.",
            },
        ],
    },
    {
        name: "msigdb-celltype-human",
        version: "2026.1",
        title: "MSigDB human cell type signature gene sets",
        license: "MSigDB-License",
        files: [
            {
                path: "c8.all.v2026.1.Hs.symbols.gmt",
                url: "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2026.1.Hs/c8.all.v2026.1.Hs.symbols.gmt",
                contents:
                    "866 sets, one per line, tab-separated: set name, source URL, then member gene symbols (HGNC). Names key to the source study and its tissue (DESCARTES_*, TRAVAGLINI_*, HE_*), so the same cell type appears several times with different membership and the studies do not agree — treat agreement across studies as the signal, and always report which study a call came from. Signatures are tissue-context specific: a marker set from fetal tissue or a different organ can score high for the wrong reason.",
            },
        ],
    },
    {
        name: "collectri-human",
        version: "2.0",
        title: "CollecTRI human regulatory network",
        license: "CC-BY-4.0",
        files: [
            {
                path: "CollecTRI_regulons.csv",
                url: "https://zenodo.org/records/8192729/files/CollecTRI_regulons.csv",
                contents:
                    "TF-target regulons, one interaction per row: source (TF symbol), target (gene symbol), weight (+1 activating, -1 repressing), then curation provenance columns. This is the prior a TF-activity method consumes — read it with a CSV reader and pass the frame directly as decoupler's network argument. It is CSV, not Parquet.",
            },
        ],
    },
    {
        name: "progeny-human",
        version: "current",
        title: "PROGENy human pathway weights",
        license: "Apache-2.0",
        files: [
            {
                path: "model_human_full.rda",
                url: "https://raw.githubusercontent.com/saezlab/progeny/master/data/model_human_full.rda",
                contents:
                    "R serialized data frame `model_human_full` of pathway weights: columns gene, weight, p.value, pathway. Load in R with load(); from Python read it through rpy2 rather than a pandas reader. Rename to source/target/weight if a decoupler-style network is expected.",
            },
        ],
    },
    {
        name: "progeny-mouse",
        version: "current",
        title: "PROGENy mouse pathway weights",
        license: "Apache-2.0",
        files: [
            {
                path: "model_mouse_full.rda",
                url: "https://raw.githubusercontent.com/saezlab/progeny/master/data/model_mouse_full.rda",
                contents:
                    "R serialized data frame `model_mouse_full` of pathway weights: columns gene, weight, p.value, pathway. Load in R with load(); from Python read it through rpy2 rather than a pandas reader. Rename to source/target/weight if a decoupler-style network is expected.",
            },
        ],
    },
    {
        name: "dorothea-human",
        version: "current",
        title: "DoRothEA human TF regulons",
        license: "GPL-3.0",
        files: [
            {
                path: "dorothea_hs.rda",
                url: "https://raw.githubusercontent.com/saezlab/dorothea/master/data/dorothea_hs.rda",
                contents:
                    "R serialized data frame `dorothea_hs` of TF-target regulons: columns tf, confidence (A-E), target, mor (+1 activating, -1 repressing). Load in R with load(); from Python read it through rpy2. Filter on confidence before use, then rename tf/target/mor to source/target/weight for a decoupler-style network.",
            },
        ],
    },
    {
        name: "dorothea-mouse",
        version: "current",
        title: "DoRothEA mouse TF regulons",
        license: "GPL-3.0",
        files: [
            {
                path: "dorothea_mm.rda",
                url: "https://raw.githubusercontent.com/saezlab/dorothea/master/data/dorothea_mm.rda",
                contents:
                    "R serialized data frame `dorothea_mm` of TF-target regulons: columns tf, confidence (A-E), target, mor (+1 activating, -1 repressing). Load in R with load(); from Python read it through rpy2. Filter on confidence before use, then rename tf/target/mor to source/target/weight for a decoupler-style network.",
            },
        ],
    },
    {
        name: "omnipath-interactions",
        version: "current",
        title: "OmniPath signed, directed molecular interaction network",
        license: "LicenseRef-OmniPath-Per-Resource",
        files: [
            {
                path: "omnipath_webservice_interactions__latest.tsv.gz",
                url: "https://archive.omnipathdb.org/omnipath_webservice_interactions__latest.tsv.gz",
                contents:
                    "Gzipped TSV, 37 columns, ~1.95 million rows. MULTI-SPECIES — filter ncbi_tax_id_source and ncbi_tax_id_target to one organism first (9606 human, 10090 mouse, 10116 rat); there is no per-organism file, and leaving it unfiltered silently mixes species into one graph. Use source_genesymbol/target_genesymbol, NOT the source/target columns, which are UniProt accessions: node names have to match the TF-activity vector they will be scored against, and those carry gene symbols. To derive a signed causal network: keep type == 'post_translational', require is_directed, and take is_stimulation XOR is_inhibition, mapping to +1 and -1. Restricting further to the 'omnipath' core column with the consensus_* columns yields roughly 71,000 edges over 7,100 nodes, which is the usual working size; curation_effort >= 2 cuts that to about 15,500 for a high-confidence variant.",
            },
        ],
    },
    {
        name: "string-ppi-human",
        version: "12.0",
        title: "STRING human protein-protein interaction network",
        license: "CC-BY-4.0",
        files: [
            {
                path: "9606.protein.links.v12.0.txt.gz",
                url: "https://stringdb-downloads.org/download/protein.links.v12.0/9606.protein.links.v12.0.txt.gz",
                contents:
                    "Gzipped and SPACE-delimited despite the .txt name — a tab-expecting reader parses every row into one column without erroring. Header 'protein1 protein2 combined_score', ~13.7 million rows. Nodes are STRING internal ids ('9606.ENSP00000000233'), which are taxid-prefixed Ensembl protein ids and NOT gene symbols, so this file is unusable on its own: join the info file beside it to get names. Every edge appears twice, once per direction, which an undirected graph constructor collapses for you but a naive edge count will not. Scores are 0-1000 confidence, unsigned and undirected. The conventional high-confidence cut is combined_score >= 700, leaving roughly 237,000 unique edges over 16,200 proteins; the full graph is 6.9 million edges and too dense for distance measures to mean much.",
            },
            {
                path: "9606.protein.info.v12.0.txt.gz",
                url: "https://stringdb-downloads.org/download/protein.info.v12.0/9606.protein.info.v12.0.txt.gz",
                contents:
                    "Gzipped TSV, ~19,700 rows, header '#string_protein_id preferred_name protein_size annotation'. Mandatory rather than supplementary: preferred_name is the only name this dataset gives each STRING id of the links file, so without this join the network carries no gene names at all. preferred_name is a symbol, and a symbol join silently drops a renamed gene: for an exact identifier join, add `string-aliases-human` and key on its Ensembl gene id rows instead.",
            },
        ],
    },
    {
        name: "string-aliases-human",
        version: "12.0",
        title: "STRING human protein aliases",
        license: "CC-BY-4.0",
        files: [
            {
                path: "9606.protein.aliases.v12.0.txt.gz",
                url: "https://stringdb-downloads.org/download/protein.aliases.v12.0/9606.protein.aliases.v12.0.txt.gz",
                contents:
                    "Gzipped TSV, about 20 MB, header '#string_protein_id alias source', many rows per protein. Filter source == 'Ensembl_gene' to get one Ensembl gene id (ENSG) per STRING protein id: the exact join key to a GTEx or a GENCODE table, which the symbol of the info file does not give for a renamed gene.",
            },
        ],
    },
    {
        name: "gtex-v8",
        version: "8",
        title: "GTEx v8 normal tissue expression",
        license: "GTEx-Portal-Data-License",
        files: [
            {
                path: "GTEx_Analysis_2017-06-05_v8_RNASeQCv1.1.9_gene_median_tpm.gct.gz",
                url: "https://storage.googleapis.com/adult-gtex/bulk-gex/v8/rna-seq/GTEx_Analysis_2017-06-05_v8_RNASeQCv1.1.9_gene_median_tpm.gct.gz",
                contents:
                    "Gzipped GCT: skip 2 header lines, then columns Name (versioned Ensembl gene ID — strip the suffix to join) and Description (symbol), followed by one median-TPM column per tissue.",
            },
            {
                path: "GTEx_Analysis_v8_Annotations_SampleAttributesDS.txt",
                url: "https://storage.googleapis.com/adult-gtex/annotations/v8/metadata-files/GTEx_Analysis_v8_Annotations_SampleAttributesDS.txt",
                contents:
                    "Per-sample attributes; key columns SAMPID, SMTS (tissue) and SMTSD (detailed tissue). Only needed to interpret or regroup the tissue columns.",
            },
        ],
    },
    {
        name: "hpa-proteinatlas",
        version: "current",
        title: "Human Protein Atlas",
        license: "CC-BY-SA-3.0",
        files: [
            {
                path: "proteinatlas.tsv.zip",
                url: "https://www.proteinatlas.org/download/proteinatlas.tsv.zip",
                contents:
                    "Zip holding a single proteinatlas.tsv — one row per gene with Ensembl and Gene columns plus RNA/protein tissue expression, tissue specificity, subcellular location, secretome and blood-concentration annotations. Read the member from the archive; do not expect a bare .tsv on disk.",
            },
        ],
    },
    {
        name: "impc-phenotyping",
        version: "release-24.0",
        title: "IMPC mouse knockout phenotyping, data release 24.0",
        license: "CC-BY-4.0",
        files: [
            {
                path: "genotype-phenotype-assertions-ALL.csv.gz",
                url: "https://ftp.ebi.ac.uk/pub/databases/impc/all-data-releases/release-24.0/results/genotype-phenotype-assertions-ALL.csv.gz",
                contents:
                    "Gzipped CSV with a header, about 4.8 MB, one row per significant genotype-phenotype association. Key columns: marker_accession_id (MGI id), marker_symbol, zygosity, top_level_mp_term_id, top_level_mp_term_name, mp_term_id, mp_term_name, p_value, effect_size, resource_name (IMPC, EuroPhenome, MGP, 3i, pwg — matched case-sensitively). zygosity is hemizygote, heterozygote, or homozygote. top_level_mp_term_id holds a comma-separated list on 13,643 of its 67,350 rows, so split it and test membership: equality against MP:0005370 (liver and biliary system) returns 509 rows over 322 genes, membership returns 612 over 351. A gene absent here was either clean or never tested: the completeness file tells which.",
            },
            {
                path: "procedureCompletenessAndPhenotypeHits.csv.gz",
                url: "https://ftp.ebi.ac.uk/pub/databases/impc/all-data-releases/release-24.0/results/procedureCompletenessAndPhenotypeHits.csv.gz",
                contents:
                    "Gzipped CSV with a quoted header, about 24 MB, one row per gene, colony, zygosity, and life stage. The '|'-separated columns 'Procedure Stable Id: Successful' and 'Parameter Name: Successful' say what was tested (the clinical chemistry procedure ids share the prefix IMPC_CBC_, with versions such as IMPC_CBC_001, and parameter names written out in full — 'Alanine aminotransferase', 'Aspartate aminotransferase', 'Alkaline phosphatase', 'Total bilirubin' — never abbreviated to ALT or AST); 'Top-level MP Accession Id: Significant' and 'MP Accession Id: Significant' say what was found. 'Life Stage' is one of seven values, 'Early adult' among them, and 'Zygosity' includes hemizygote beside homozygote and heterozygote. The only file that separates a gene tested with no hit from a gene never tested.",
            },
            {
                path: "viability.csv.gz",
                url: "https://ftp.ebi.ac.uk/pub/databases/impc/all-data-releases/release-24.0/results/viability.csv.gz",
                contents:
                    "Gzipped CSV with a quoted header, about 470 KB, one row per colony and zygosity. Key columns: 'Gene Accession Id' (MGI id), 'Gene Symbol', 'Zygosity', 'Viability Phenotype HOMs/HEMIs' (lowercase: lethal, subviable, viable), 'Supporting Data' (the long form, for example 'Homozygous - Viable'), 'Viability Call Method' (curated or computed). 'Zygosity' is homozygote or hemizygote, so an X-linked knockout carries a hemizygous call and no homozygous one. One gene can hold different calls on different colonies — 14 genes hold both a lethal and a viable call — so lethal takes precedence over subviable and over viable within one gene.",
            },
        ],
    },
    {
        name: "hpo-annotations",
        version: "2026-09-01",
        title: "Human Phenotype Ontology gene-to-phenotype annotations",
        license: "LicenseRef-HPO",
        files: [
            {
                path: "genes_to_phenotype.txt",
                url: "https://github.com/obophenotype/human-phenotype-ontology/releases/download/v2026-09-01/genes_to_phenotype.txt",
                contents:
                    "Tab-separated with a header, about 20 MB. Columns: ncbi_gene_id (Entrez), gene_symbol, hpo_id, hpo_name, frequency, disease_id (OMIM or ORPHA). One row per gene, term, and disease, thus a gene repeats. The rows carry the annotated terms only, not their ancestors: take the descendant closure of a root term from hp.obo before a filter.",
            },
            {
                path: "hp.obo",
                url: "https://github.com/obophenotype/human-phenotype-ontology/releases/download/v2026-09-01/hp.obo",
                contents:
                    "The ontology in OBO format, about 11 MB: one [Term] stanza per HP term with id, name, and is_a parents. Walk the is_a edges to take the descendants of a root term, for example HP:0001392 (Abnormality of the liver) or HP:0004297 (Abnormality of the biliary system).",
            },
        ],
    },
    {
        name: "opentargets-mouse-phenotype",
        version: "26.09",
        title: "Open Targets mouse model phenotypes mapped to human targets",
        license: "CC0-1.0",
        files: [
            {
                path: "mouse_phenotype.parquet",
                url: "https://ftp.ebi.ac.uk/pub/databases/opentargets/platform/26.09/output/mouse_phenotype/part-00000-5e904527-9bf6-4fd5-9fc4-5f272954b1f8-c000.zstd.parquet",
                contents:
                    "Zstd parquet, about 6.5 MB, 203,583 rows, one row per human target, mouse gene, and phenotype term. Columns: targetFromSourceId (human Ensembl gene id), targetInModel (mouse symbol), targetInModelMgiId, targetInModelEnsemblId, modelPhenotypeId (MP id), modelPhenotypeLabel, modelPhenotypeClasses (list of top-level MP id and label), biologicalModels (allele, background, literature). Read with pandas and pyarrow. The mouse-to-human map is the one of Open Targets, which can differ from the MGI homology tables.",
            },
        ],
    },
    {
        name: "opentargets-target-safety-event",
        version: "26.09",
        title: "Open Targets target safety events",
        license: "CC0-1.0",
        files: [
            {
                path: "target_safety_event.parquet",
                url: "https://ftp.ebi.ac.uk/pub/databases/opentargets/platform/26.09/output/target_safety_event/part-00000-e457d966-d50e-4afc-841d-547765a1e4d7-c000.zstd.parquet",
                contents:
                    "Zstd parquet, about 120 KB, 4,387 rows, one row per target and safety event. Columns: targetId (Ensembl gene id), event, eventId (EFO), effects (direction, dosing), biosamples (tissueLabel, tissueId as UBERON, cell fields), datasource, literature (PMID), studies. biosamples is null on 1,786 rows, so guard the test. tissueId carries one term in two spellings — UBERON_0002107 on 74 rows, UBERON:0002107 on 6 — and event is free text in mixed case ('Hepatotoxicity', 'Increased, Liver Steatosis'), so match both spellings and ignore case: a liver filter then flags 88 targets rather than 57. The sources are curated panels, not an exhaustive list: absence is not safety.",
            },
        ],
    },
    {
        name: "celltypist-immune",
        version: "2",
        title: "CellTypist immune cell models",
        license: "NOASSERTION",
        files: [
            {
                path: "Immune_All_Low.pkl",
                url: "https://celltypist.cog.sanger.ac.uk/models/Pan_Immune_CellTypist/v2/Immune_All_Low.pkl",
                contents:
                    "Trained CellTypist model, fine-grained immune labels. Load by absolute path through CellTypist's model loader; passing the bare name makes it search its own cache and fail.",
            },
            {
                path: "Immune_All_High.pkl",
                url: "https://celltypist.cog.sanger.ac.uk/models/Pan_Immune_CellTypist/v2/Immune_All_High.pkl",
                contents:
                    "Trained CellTypist model, coarse-grained immune labels. Load by absolute path through CellTypist's model loader; passing the bare name makes it search its own cache and fail.",
            },
        ],
    },
    {
        name: "celltypist-pan-fetal",
        version: "2",
        title: "CellTypist pan-fetal human model",
        license: "NOASSERTION",
        files: [
            {
                path: "Pan_Fetal_Human.pkl",
                url: "https://celltypist.cog.sanger.ac.uk/models/Pan_Fetal_Suo/v2/Pan_Fetal_Human.pkl",
                contents:
                    "Trained CellTypist model covering human fetal tissues. Load by absolute path through CellTypist's model loader; passing the bare name makes it search its own cache and fail.",
            },
        ],
    },
    {
        name: "celltypist-covid19",
        version: "1",
        title: "CellTypist COVID-19 immune model",
        license: "NOASSERTION",
        files: [
            {
                path: "COVID19_Immune_Landscape.pkl",
                url: "https://celltypist.cog.sanger.ac.uk/models/COVID19_Immune_Ren/v1/COVID19_Immune_Landscape.pkl",
                contents:
                    "Trained CellTypist model from the cross-study COVID-19 immune atlas. Load by absolute path through CellTypist's model loader; passing the bare name makes it search its own cache and fail.",
            },
        ],
    },
    {
        name: "panglaodb-markers",
        version: "2020.03.27",
        title: "PanglaoDB cell-type markers",
        license: "NOASSERTION",
        files: [
            {
                path: "PanglaoDB_markers_27_Mar_2020.tsv.gz",
                url: "https://panglaodb.se/markers/PanglaoDB_markers_27_Mar_2020.tsv.gz",
                contents:
                    "Gzipped marker table covering human and mouse together — filter the species column ('Hs', 'Mm', or both) before use. Key columns: species, official gene symbol, cell type, organ, ubiquitousness index.",
            },
        ],
    },
    {
        name: "scgate-human-generic",
        version: "v0.17",
        title: "scGate human generic cell-type gating models",
        license: "GPL-3.0",
        files: [
            {
                path: "Bcell.GerminalCenter_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Bcell.GerminalCenter_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Bcell / GerminalCenter. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Bcell.NonGerminalCenter_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Bcell.NonGerminalCenter_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Bcell / NonGerminalCenter. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Bcell_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Bcell_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Bcell. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CAF.SMC.pericyte_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/CAF.SMC.pericyte_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CAF / SMC / pericyte. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CD4T_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/CD4T_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD4T. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CD8TIL_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/CD8TIL_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD8TIL. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CD8T_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/CD8T_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD8T. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Endothelial_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Endothelial_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Endothelial. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Epithelial_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Epithelial_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Epithelial. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Erythrocyte_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Erythrocyte_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Erythrocyte. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Female_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Female_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Female. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Immune_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Immune_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Immune. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Macrophage_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Macrophage_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Macrophage. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Male_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Male_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Male. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Mast_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Mast_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Mast. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Megakaryocyte_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Megakaryocyte_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Megakaryocyte. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "MoMacDCMast_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/MoMacDCMast_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for MoMacDCMast. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "MoMacDC_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/MoMacDC_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for MoMacDC. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "MoMac_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/MoMac_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for MoMac. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Monocyte_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Monocyte_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Monocyte. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Myeloid_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Myeloid_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Myeloid. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "NK_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/NK_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for NK. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Neutrophils_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Neutrophils_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Neutrophils. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "PanBcell_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/PanBcell_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for PanBcell. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "PlasmaCell_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/PlasmaCell_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for PlasmaCell. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Stromal_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Stromal_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Stromal. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Tcell.alphabeta_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Tcell.alphabeta_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Tcell / alphabeta. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Tcell_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/Tcell_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Tcell. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "master_table.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/master_table.tsv",
                contents:
                    "Two columns, tab-separated: `name`, `signature`. Signatures are semicolon-separated gene symbols with a trailing `-` marking a negative marker (`KRT18-`). Every model in this dataset carries an EMPTY signature column and resolves against this file by name, so it must be on disk with them and its path passed explicitly when loading — the loader resolves the default bare filename against the working directory, not against the model's folder.",
            },
            {
                path: "panDC_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/generic/panDC_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for panDC. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
        ],
    },
    {
        name: "scgate-human-tme",
        version: "v0.17",
        title: "scGate human tumour microenvironment gating models",
        license: "GPL-3.0",
        files: [
            {
                path: "Bcell_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/Bcell_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Bcell. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CD4T_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/CD4T_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD4T. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CD8T_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/CD8T_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD8T. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Endothelial_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/Endothelial_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Endothelial. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Epithelial_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/Epithelial_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Epithelial. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Erythrocyte_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/Erythrocyte_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Erythrocyte. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Fibroblast_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/Fibroblast_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Fibroblast. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Mast_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/Mast_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Mast. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "MoMac_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/MoMac_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for MoMac. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "NK_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/NK_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for NK. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Neutrophils_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/Neutrophils_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Neutrophils. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "PlasmaCell_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/PlasmaCell_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for PlasmaCell. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "Platelet_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/Platelet_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for Platelet. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "gdT_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/gdT_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for gdT. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "master_table.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/master_table.tsv",
                contents:
                    "Two columns, tab-separated: `name`, `signature`. Signatures are semicolon-separated gene symbols with a trailing `-` marking a negative marker (`KRT18-`). Every model in this dataset carries an EMPTY signature column and resolves against this file by name, so it must be on disk with them and its path passed explicitly when loading — the loader resolves the default bare filename against the working directory, not against the model's folder.",
            },
            {
                path: "panDC_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/HiTME/panDC_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for panDC. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
        ],
    },
    {
        name: "scgate-human-cd8-til",
        version: "v0.17",
        title: "scGate human CD8 TIL state gating models",
        license: "GPL-3.0",
        files: [
            {
                path: "CD8_EM_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/CD8_TIL/CD8_EM_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD8 EM. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CD8_MAIT_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/CD8_TIL/CD8_MAIT_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD8 MAIT. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CD8_N_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/CD8_TIL/CD8_N_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD8 N. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CD8_TEMRA_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/CD8_TIL/CD8_TEMRA_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD8 TEMRA. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CD8_TEX_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/CD8_TIL/CD8_TEX_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD8 TEX. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CD8_TPEX_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/CD8_TIL/CD8_TPEX_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD8 TPEX. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CD8_TRM_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/CD8_TIL/CD8_TRM_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD8 TRM. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "CD8_Tinn_scGate_Model.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/CD8_TIL/CD8_Tinn_scGate_Model.tsv",
                contents:
                    "Hierarchical gating model for CD8 Tinn. Four columns, tab-separated: `levels`, `use_as`, `name`, `signature`. Rows are gating steps applied in level order, each marking a population positive (retain) or negative (exclude). The `signature` column is empty by design and is filled from master_table.tsv.",
            },
            {
                path: "master_table.tsv",
                url: "https://raw.githubusercontent.com/carmonalab/scGate_models/v0.17/human/CD8_TIL/master_table.tsv",
                contents:
                    "Two columns, tab-separated: `name`, `signature`. Signatures are semicolon-separated gene symbols with a trailing `-` marking a negative marker (`KRT18-`). Every model in this dataset carries an EMPTY signature column and resolves against this file by name, so it must be on disk with them and its path passed explicitly when loading — the loader resolves the default bare filename against the working directory, not against the model's folder.",
            },
        ],
    },
    {
        name: "projectils-cd8-til-human",
        version: "1.0.0",
        title: "ProjecTILs human CD8 TIL reference atlas",
        license: "CC-BY-4.0",
        files: [
            {
                path: "CD8T_human_ref_v1.rds",
                url: "https://ndownloader.figshare.com/files/41414556",
                contents:
                    "Seurat reference object carrying the atlas embedding and its cell-state labels. Pass the file path to ProjecTILs' reference loader — it takes a local path directly and does not download. Human gene symbols, so mouse queries need ortholog conversion first. The projection reports every query cell in this atlas's state vocabulary, so states absent from it cannot be discovered by projection alone.",
            },
        ],
    },
    {
        name: "projectils-cd4-til-human",
        version: "1.0.0",
        title: "ProjecTILs human CD4 TIL reference atlas",
        license: "CC-BY-4.0",
        files: [
            {
                path: "CD4T_human_ref_v1.rds",
                url: "https://ndownloader.figshare.com/files/39012395",
                contents:
                    "Seurat reference object carrying the atlas embedding and its cell-state labels. Pass the file path to ProjecTILs' reference loader. Human gene symbols. CD4 and CD8 atlases are separate maps — subset the query to the right lineage before projecting, or the projection forces cells into a state space that does not describe them.",
            },
        ],
    },
    {
        name: "projectils-til-mouse",
        version: "3.0.0",
        title: "ProjecTILs mouse TIL reference atlas",
        license: "CC-BY-4.0",
        files: [
            {
                path: "ref_TILAtlas_mouse_v1.rds",
                url: "https://ndownloader.figshare.com/files/41398167",
                contents:
                    "Seurat reference object carrying the atlas embedding and its cell-state labels, in MGI mouse gene symbols. Pass the file path to ProjecTILs' reference loader. For human queries use the human CD8 or CD4 atlas instead; converting a human query to mouse orthologs to reuse this one loses the genes that differ between species, which are disproportionately immune genes.",
            },
        ],
    },
    {
        name: "azimuth-pbmc",
        version: "1.0.0",
        title: "Azimuth human PBMC reference",
        license: "CC-BY-4.0",
        files: [
            {
                path: "ref.Rds",
                url: "https://zenodo.org/records/4546839/files/ref.Rds",
                contents: "Seurat reference object (PBMC) for Azimuth label transfer, read with readRDS. Requires idx.annoy in the same directory.",
            },
            {
                path: "idx.annoy",
                url: "https://zenodo.org/records/4546839/files/idx.annoy",
                contents:
                    "Annoy neighbour index paired with ref.Rds. Never opened directly — Azimuth loads it via the reference object, which needs both files side by side.",
            },
        ],
    },
    {
        name: "azimuth-tonsil",
        version: "1.0.0",
        title: "Azimuth human tonsil reference",
        license: "CC-BY-4.0",
        files: [
            {
                path: "ref.Rds",
                url: "https://zenodo.org/records/7032928/files/ref.Rds",
                contents: "Seurat reference object (tonsil) for Azimuth label transfer, read with readRDS. Requires idx.annoy in the same directory.",
            },
            {
                path: "idx.annoy",
                url: "https://zenodo.org/records/7032928/files/idx.annoy",
                contents:
                    "Annoy neighbour index paired with ref.Rds. Never opened directly — Azimuth loads it via the reference object, which needs both files side by side.",
            },
        ],
    },
    {
        name: "gencode-human",
        version: "50",
        title: "GENCODE human gene annotation (GRCh38)",
        license: "NOASSERTION",
        files: [
            {
                path: "gencode.v50.annotation.gtf.gz",
                url: "https://ftp.ebi.ac.uk/pub/databases/gencode/Gencode_human/release_50/gencode.v50.annotation.gtf.gz",
                contents:
                    "Gzipped GTF on GRCh38, contigs named UCSC-style with the 'chr' prefix ('chr1'), which matches the UCSC chromosome-sizes and ENCODE blacklist entries but NOT the Ensembl/NCBI-style naming ClinVar and the NCBI mapping tables use — intersecting across the two conventions returns zero rows without erroring. Column 9 holds gene_id (versioned Ensembl), gene_type, gene_name. GTF is 1-based inclusive; BED is 0-based half-open.",
            },
        ],
    },
    {
        name: "gencode-mouse",
        version: "M39",
        title: "GENCODE mouse gene annotation (GRCm39)",
        license: "NOASSERTION",
        files: [
            {
                path: "gencode.vM39.annotation.gtf.gz",
                url: "https://ftp.ebi.ac.uk/pub/databases/gencode/Gencode_mouse/release_M39/gencode.vM39.annotation.gtf.gz",
                contents:
                    "Gzipped GTF on GRCm39 (mm39), contigs named UCSC-style with the 'chr' prefix. Column 9 holds gene_id (versioned Ensembl), gene_type, gene_name. GTF is 1-based inclusive; BED is 0-based half-open. Coordinates are GRCm39 — mm10/GRCm38 intervals are a different coordinate space and must be lifted over, not mixed.",
            },
        ],
    },
    {
        name: "ucsc-chrom-sizes-human",
        version: "hg38",
        title: "UCSC human chromosome sizes (hg38)",
        license: "UCSC-Genome-Browser-Data-License",
        files: [
            {
                path: "hg38.chrom.sizes",
                url: "https://hgdownload.soe.ucsc.edu/goldenPath/hg38/bigZips/hg38.chrom.sizes",
                contents:
                    "Two columns, no header: contig name then length in bp ('chr1\\t248956422'). UCSC 'chr'-prefixed naming, matching the GENCODE and ENCODE blacklist entries. Includes scaffolds and alts alongside the primary chromosomes — filter to the primary set if downstream output should not carry them.",
            },
        ],
    },
    {
        name: "ucsc-chrom-sizes-mouse",
        version: "mm39",
        title: "UCSC mouse chromosome sizes (mm39)",
        license: "UCSC-Genome-Browser-Data-License",
        files: [
            {
                path: "mm39.chrom.sizes",
                url: "https://hgdownload.soe.ucsc.edu/goldenPath/mm39/bigZips/mm39.chrom.sizes",
                contents:
                    "Two columns, no header: contig name then length in bp. UCSC 'chr'-prefixed naming. Lengths are GRCm39/mm39 — using them with mm10 intervals produces silently truncated or out-of-bounds coordinates rather than an error.",
            },
        ],
    },
    {
        name: "ensembl-genome-human",
        version: "116",
        title: "Ensembl human reference genome sequence (GRCh38)",
        license: "Ensembl-Terms-Of-Use",
        files: [
            {
                path: "Homo_sapiens.GRCh38.dna.toplevel.fa.gz",
                url: "https://ftp.ensembl.org/pub/release-116/fasta/homo_sapiens/dna_index/Homo_sapiens.GRCh38.dna.toplevel.fa.gz",
                contents:
                    "BGZF-compressed FASTA — block-compressed, so it opens for random access, NOT plain gzip despite the .gz suffix. Contigs are '1', '2', ... 'X', 'Y', 'MT' with NO 'chr' prefix: this matches the ClinVar VCF and the common-SNP site list here, and clashes with the GENCODE GTF, UCSC chromosome sizes and ENCODE blacklist, which are all 'chr'-prefixed. Crossing the two conventions returns empty output without erroring, so strip or add the prefix on the interval side before extracting. This is the 'toplevel' set: 706 contigs and 3.29 Gbp, of which 510 are patch and haplotype scaffolds on top of the 3.10 Gbp primary assembly — restrict to the primary contigs when extra scaffolds would change a result. Ensembl publishes no dna_index build of primary_assembly alone.",
            },
            {
                path: "Homo_sapiens.GRCh38.dna.toplevel.fa.gz.fai",
                url: "https://ftp.ensembl.org/pub/release-116/fasta/homo_sapiens/dna_index/Homo_sapiens.GRCh38.dna.toplevel.fa.gz.fai",
                contents:
                    "Faidx index over the BGZF FASTA, giving each contig's length and offset. Must sit beside the FASTA and is never opened directly. Download it, because the project files are read-only in a sandbox and every reader writes a missing index next to the source file, which fails with EACCES instead of falling back.",
            },
            {
                path: "Homo_sapiens.GRCh38.dna.toplevel.fa.gz.gzi",
                url: "https://ftp.ensembl.org/pub/release-116/fasta/homo_sapiens/dna_index/Homo_sapiens.GRCh38.dna.toplevel.fa.gz.gzi",
                contents:
                    "BGZF block index mapping uncompressed offsets to compressed blocks — what turns the .fai's coordinates into a seek without decompressing the whole file. Required alongside the .fai for compressed random access; without it a reader falls back to a linear scan of an 848 MB file per query.",
            },
        ],
    },
    {
        name: "ensembl-genome-mouse",
        version: "116",
        title: "Ensembl mouse reference genome sequence (GRCm39)",
        license: "Ensembl-Terms-Of-Use",
        files: [
            {
                path: "Mus_musculus.GRCm39.dna.toplevel.fa.gz",
                url: "https://ftp.ensembl.org/pub/release-116/fasta/mus_musculus/dna_index/Mus_musculus.GRCm39.dna.toplevel.fa.gz",
                contents:
                    "BGZF-compressed FASTA — block-compressed for random access, NOT plain gzip despite the .gz suffix. Contigs are '1'...'19', 'X', 'Y', 'MT' with NO 'chr' prefix, so they must be reconciled with the 'chr'-prefixed GENCODE M39 GTF and mm39 chromosome sizes before any interval operation; mismatched naming yields empty output rather than an error. Toplevel here is exactly the primary assembly — 61 contigs, 2.73 Gbp, no patch or haplotype scaffolds — so no filtering is needed. Coordinates are GRCm39: mm10/GRCm38 intervals are a different space and must be lifted over, not mixed.",
            },
            {
                path: "Mus_musculus.GRCm39.dna.toplevel.fa.gz.fai",
                url: "https://ftp.ensembl.org/pub/release-116/fasta/mus_musculus/dna_index/Mus_musculus.GRCm39.dna.toplevel.fa.gz.fai",
                contents:
                    "Faidx index over the BGZF FASTA. Must sit beside it and is never opened directly. Staged rather than generated because the project files are read-only in a sandbox and readers write a missing index next to the source file, failing with EACCES.",
            },
            {
                path: "Mus_musculus.GRCm39.dna.toplevel.fa.gz.gzi",
                url: "https://ftp.ensembl.org/pub/release-116/fasta/mus_musculus/dna_index/Mus_musculus.GRCm39.dna.toplevel.fa.gz.gzi",
                contents:
                    "BGZF block index pairing with the .fai to make compressed random access possible. Without it every coordinate query degrades to a linear scan of the whole compressed file.",
            },
        ],
    },
    {
        name: "encode-blacklist-human",
        version: "2",
        title: "ENCODE blacklist regions, human (hg38)",
        license: "GPL-3.0",
        files: [
            {
                path: "hg38-blacklist.v2.bed.gz",
                url: "https://raw.githubusercontent.com/Boyle-Lab/Blacklist/master/lists/hg38-blacklist.v2.bed.gz",
                contents:
                    "Gzipped BED, no header: chrom, start, end, then a reason label ('Low Mappability' or 'High Signal Region'). 'chr'-prefixed hg38 naming. Subtract these intervals from peaks rather than intersecting — the point is exclusion, and the file lists regions to discard, not to keep.",
            },
        ],
    },
    {
        name: "encode-blacklist-mouse",
        version: "2",
        title: "ENCODE blacklist regions, mouse (mm10)",
        license: "GPL-3.0",
        files: [
            {
                path: "mm10-blacklist.v2.bed.gz",
                url: "https://raw.githubusercontent.com/Boyle-Lab/Blacklist/master/lists/mm10-blacklist.v2.bed.gz",
                contents:
                    "Gzipped BED, no header: chrom, start, end, reason label. 'chr'-prefixed mm10/GRCm38 coordinates — NOT mm39. Applying it to GRCm39 intervals silently masks the wrong regions. Subtract rather than intersect: the file lists regions to discard.",
            },
        ],
    },
    {
        name: "ucsc-liftover-chains-human",
        version: "current",
        title: "UCSC human liftOver chain files (hg19 <-> hg38)",
        license: "UCSC-Genome-Browser-Data-License",
        files: [
            {
                path: "hg19ToHg38.over.chain.gz",
                url: "https://hgdownload.soe.ucsc.edu/goldenPath/hg19/liftOver/hg19ToHg38.over.chain.gz",
                contents:
                    "UCSC chain format, gzipped, 1,278 chain blocks, 'chr'-prefixed on both sides. GUNZIP IT INTO A WRITABLE DIRECTORY BEFORE READING: the standard R chain reader is plain C stdio with no gzip support and rejects a non-local path, so it fails on the .gz — loudly, with a header-parse error rather than a wrong result, but it does fail. Conversion is lossy in both directions: intervals in regions that were rearranged between builds drop out entirely, so count what went in against what came out and report the loss rather than assuming a complete mapping.",
            },
            {
                path: "hg38ToHg19.over.chain.gz",
                url: "https://hgdownload.soe.ucsc.edu/goldenPath/hg38/liftOver/hg38ToHg19.over.chain.gz",
                contents:
                    "The reverse direction, gzipped, 25,374 chain blocks — twenty times more fragmented than the forward file, which is real rather than a packaging artefact and means proportionally more intervals split or fail to map going hg38 to hg19. Decompress into a writable directory before reading, as above. Prefer converting the older dataset forward to hg38 over dragging modern data backwards.",
            },
        ],
    },
    {
        name: "ucsc-liftover-chains-mouse",
        version: "current",
        title: "UCSC mouse liftOver chain files (mm10 <-> mm39)",
        license: "UCSC-Genome-Browser-Data-License",
        files: [
            {
                path: "mm10ToMm39.over.chain.gz",
                url: "https://hgdownload.soe.ucsc.edu/goldenPath/mm10/liftOver/mm10ToMm39.over.chain.gz",
                contents:
                    "UCSC chain format, gzipped, 236 chain blocks, 'chr'-prefixed both sides. Decompress into a writable directory before reading — the standard R chain reader has no gzip support and errors on the .gz. This is the direction to use for the mm10-only blacklist: lift it forward to mm39 once, rather than pulling GRCm39 data back to mm10.",
            },
            {
                path: "mm39ToMm10.over.chain.gz",
                url: "https://hgdownload.soe.ucsc.edu/goldenPath/mm39/liftOver/mm39ToMm10.over.chain.gz",
                contents:
                    "The reverse direction, gzipped, 910 chain blocks. Decompress into a writable directory before reading. Needed only when a downstream resource exists for mm10 alone and cannot be lifted forward; otherwise convert toward mm39, which is the build the rest of the mouse data here uses.",
            },
        ],
    },
    {
        name: "clinvar-grch38",
        version: "current",
        title: "ClinVar variant clinical significance (GRCh38)",
        license: "NCBI-Molecular-Data-Usage-Policy",
        files: [
            {
                path: "clinvar.vcf.gz",
                url: "https://ftp.ncbi.nlm.nih.gov/pub/clinvar/vcf_GRCh38/clinvar.vcf.gz",
                contents:
                    "Bgzipped VCF on GRCh38. Chromosome names carry NO 'chr' prefix ('1', 'X') — the opposite convention from the GENCODE and UCSC entries here, so joining across them without renaming returns zero matches silently. Key INFO fields: CLNSIG (clinical significance), CLNREVSTAT (review status — filter on it, a single-submitter assertion is not a reviewed one), CLNDN (condition), GENEINFO, ALLELEID.",
            },
            {
                path: "clinvar.vcf.gz.tbi",
                url: "https://ftp.ncbi.nlm.nih.gov/pub/clinvar/vcf_GRCh38/clinvar.vcf.gz.tbi",
                contents:
                    "Tabix index for clinvar.vcf.gz, required for random access by region with pysam/cyvcf2/tabix. Must sit beside the VCF; never opened directly. Without it, region queries fall back to a full scan or fail outright.",
            },
        ],
    },
    {
        name: "silva-dada2",
        version: "138.2",
        title: "SILVA 16S/18S taxonomy training set (DADA2-formatted)",
        license: "CC-BY-4.0",
        files: [
            {
                path: "silva_nr99_v138.2_toGenus_trainset.fa.gz",
                url: "https://zenodo.org/records/14169026/files/silva_nr99_v138.2_toGenus_trainset.fa.gz",
                contents:
                    "Gzipped FASTA, ~140 MB, for assignTaxonomy(). Each header IS the semicolon-delimited lineage and nothing else — 'Bacteria;Pseudomonadota;Gammaproteobacteria;Enterobacterales;Vibrionaceae;Vibrio;' — ranked Kingdom through Genus with a trailing semicolon. Read it gzipped; do not decompress first. Matched to the 16S/18S rRNA gene: running it against ITS reads completes and returns nonsense.",
            },
            {
                path: "silva_v138.2_assignSpecies.fa.gz",
                url: "https://zenodo.org/records/14169026/files/silva_v138.2_assignSpecies.fa.gz",
                contents:
                    "Gzipped FASTA, ~70 MB, for addSpecies() only — a different header shape from the training set: accession then binomial, '>AB000390.1.1428 Vibrio halioticoli'. Exact-match species assignment applied to an already-assigned taxonomy table. Passing this to assignTaxonomy(), or the training set to addSpecies(), fails to parse or yields an all-NA table.",
            },
        ],
    },
    {
        name: "unite-dada2",
        version: "2025.02.19",
        title: "UNITE ITS taxonomy training set for eukaryotes (DADA2-formatted)",
        license: "CC-BY-4.0",
        files: [
            {
                path: "unite_general_release_eukaryotes_2025.02.19.tgz",
                url: "https://s3.hpc.ut.ee/plutof-public/original/e861a3d6-54f4-42dc-882a-5f129beac39a.tgz",
                contents:
                    "Gzipped tar holding two FASTAs: sh_general_release_dynamic_all_19.02.2025.fasta (use this one) and a *_dev.fasta variant. Extract to a writable directory first — the project files are read-only and dada2 cannot read inside the archive. Headers are pipe-delimited then semicolon-delimited with rank prefixes: '>Abrothallus_subhalei|MT153946|SH1227328.10FU|refs|k__Fungi;p__Ascomycota;...;s__Abrothallus_subhalei'. Matched to ITS: running it against 16S reads completes and returns nonsense.",
            },
        ],
    },
    {
        name: "lincs-l1000-chem-pert",
        version: "2021",
        title: "LINCS L1000 chemical perturbation signatures",
        license: "LicenseRef-No-Declared-Licence",
        files: [
            {
                path: "l1000_cp.gmt",
                url: "https://lincs-dcic.s3.amazonaws.com/LINCS-sigs-2021/gmt/l1000_cp.gmt",
                contents:
                    "Uncompressed GMT, ~2.1 GB, one gene set per line: term name, an EMPTY second field, then member gene symbols. The blank description column is valid GMT and parses normally — do not treat it as malformed. Genes are HGNC symbols, so a ranked query list of symbols needs no identifier conversion. Term names are self-describing and need no metadata table: they encode plate, cell line, well, compound and dose, and end in ' up' or ' down'. That direction suffix is the whole point — connectivity is the enrichment of the up set MINUS the enrichment of the down set, so the two halves of one experiment must be paired by their shared prefix and never scored independently. Chemical perturbagens only ('cp'); genetic knockdown and overexpression signatures are not in this file. Every cell line is human cancer-derived, so a signature is a cell-line response, not a tissue or patient one.",
            },
        ],
    },
    {
        name: "massbank-spectra",
        version: "2026.03",
        title: "MassBank MS/MS reference spectral library",
        license: "LicenseRef-MassBank-Per-Record",
        files: [
            {
                path: "MassBank_NISTformat.msp",
                url: "https://github.com/MassBank/MassBank-data/releases/download/2026.03/MassBank_NISTformat.msp",
                contents:
                    "Uncompressed NIST-format MSP, ~139,000 records, readable directly by a spectral-matching library with ion mode normalising to positive/negative. Composition: ~117,000 genuine fragmentation spectra (MS2 and deeper) plus ~21,000 MS1 records — FILTER TO MS2 BEFORE MATCHING, because MS1 entries carry no fragments and will either match nothing or match on precursor mass alone and look like a hit. Ion modes are ~97,700 positive and ~41,300 negative; match only within the mode your data was acquired in. Every spectrum is experimentally measured, with no in-silico predictions mixed in, so a match is evidence rather than a model output. LICENCE CAVEAT: the MSP export carries no licence field at all, while the underlying records span CC0, CC BY, share-alike and non-commercial terms, and roughly 30% are non-commercial. Recovering a given record's terms means joining its DB# accession back to the source repository — necessary before redistributing or using a specific identification commercially, not for research use.",
            },
        ],
    },
    {
        name: "pharmcat-grch38-fasta",
        version: "GRCh38.p13",
        title: "PharmCAT GRCh38 reference FASTA",
        license: "CC-BY-4.0",
        files: [
            {
                path: "PharmCAT_GRCh38_reference_fasta.tar",
                url: "https://zenodo.org/records/7288118/files/GRCh38_reference_fasta.tar?download=1",
                contents:
                    "Tar bundle of the GRCh38.p13 bgzip-compressed FASTA with its .fai and .gzi indexes. Extract to a writable directory first, then point the tool at the extracted .fna.bgz — the project files are read-only, and nothing reads this tar in place.",
            },
        ],
    },
    {
        name: "cellsnp-common-snps-hg38",
        version: "phase3",
        title: "Common SNP site list for single-cell allele pileup (GRCh38)",
        license: "IGSR-unrestricted",
        files: [
            {
                path: "genome1K.phase3.SNP_AF5e2.chr1toX.hg38.vcf.gz",
                url: "https://sourceforge.net/projects/cellsnp/files/SNPlist/genome1K.phase3.SNP_AF5e2.chr1toX.hg38.vcf.gz/download",
                contents:
                    "BGZF-compressed sites-only VCFv4.1: no sample columns and no genotypes, one record per common SNV with an AF INFO field. Contigs are 1-22 and X with NO 'chr' prefix — the opposite convention from the phasing panel it is used alongside, so a pileup and a panel joined without renaming return zero overlap silently. The header still carries b37 provenance (##reference=hs37d5, assembly=b37) because only the coordinates were lifted; the coordinates themselves are genuinely GRCh38. Pass it as the pileup's target-region list, not as a variant call set.",
            },
        ],
    },
    {
        name: "eagle-genetic-map-hg38",
        version: "2.4.1",
        title: "Eagle v2 genetic recombination map (GRCh38)",
        license: "GPL-3.0-or-later",
        files: [
            {
                path: "genetic_map_hg38_withX.txt.gz",
                url: "https://storage.googleapis.com/broad-alkesgroup-public/Eagle/downloads/tables/genetic_map_hg38_withX.txt.gz",
                contents:
                    "Gzipped space-delimited table, ~3.28 million rows, header 'chr position COMBINED_rate(cM/Mb) Genetic_Map(cM)'. Chromosomes are numeric 1-22 plus 23 for X — not 'chrN', and not 'X'. Keep the build token in the filename: numbat's preprocessing infers the genome build by testing this path for the substring 'hg19', so a copy renamed without it is silently treated as GRCh38. Read it gzipped.",
            },
        ],
    },
    {
        name: "1000g-phasing-panel-hg38",
        version: "20190312",
        title: "1000 Genomes phased haplotype reference panel (GRCh38)",
        license: "IGSR-unrestricted",
        files: [
            {
                path: "chr1.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr1.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 1, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr1'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr1.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr1.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr1.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr1.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr2.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr2.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 2, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr2'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr2.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr2.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr2.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr2.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr3.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr3.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 3, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr3'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr3.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr3.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr3.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr3.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr4.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr4.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 4, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr4'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr4.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr4.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr4.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr4.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr5.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr5.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 5, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr5'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr5.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr5.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr5.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr5.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr6.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr6.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 6, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr6'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr6.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr6.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr6.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr6.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr7.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr7.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 7, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr7'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr7.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr7.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr7.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr7.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr8.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr8.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 8, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr8'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr8.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr8.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr8.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr8.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr9.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr9.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 9, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr9'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr9.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr9.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr9.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr9.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr10.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr10.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 10, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr10'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr10.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr10.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr10.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr10.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr11.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr11.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 11, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr11'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr11.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr11.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr11.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr11.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr12.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr12.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 12, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr12'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr12.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr12.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr12.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr12.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr13.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr13.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 13, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr13'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr13.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr13.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr13.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr13.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr14.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr14.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 14, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr14'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr14.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr14.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr14.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr14.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr15.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr15.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 15, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr15'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr15.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr15.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr15.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr15.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr16.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr16.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 16, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr16'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr16.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr16.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr16.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr16.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr17.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr17.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 17, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr17'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr17.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr17.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr17.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr17.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr18.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr18.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 18, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr18'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr18.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr18.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr18.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr18.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr19.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr19.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 19, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr19'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr19.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr19.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr19.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr19.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr20.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr20.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 20, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr20'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr20.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr20.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr20.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr20.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr21.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr21.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 21, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr21'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr21.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr21.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr21.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr21.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
            {
                path: "chr22.genotypes.vcf.gz",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr22.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz",
                contents:
                    "Phased genotypes for chromosome 22, 2,548 samples, bgzipped VCF. Contig IDs ARE 'chr'-prefixed ('chr22'), unlike the common-SNP site list used with it. Phasing tools want BCF: convert once into a writable directory with 'bcftools view -Ob' and name the output chr22.genotypes.bcf, which is the layout haplotype-aware callers expect to find beside its siblings. The project files are read-only, so the conversion cannot be written beside them, and re-converting per step wastes the whole cost.",
            },
            {
                path: "chr22.genotypes.vcf.gz.tbi",
                url: "https://ftp.1000genomes.ebi.ac.uk/vol1/ftp/data_collections/1000_genomes_project/release/20190312_biallelic_SNV_and_INDEL/ALL.chr22.shapeit2_integrated_snvindels_v2a_27022019.GRCh38.phased.vcf.gz.tbi",
                contents:
                    "Tabix index for chr22.genotypes.vcf.gz. Must sit beside the call set; never opened directly. Reading the VCF without it forces a full scan, and the conversion to BCF needs it to address regions.",
            },
        ],
    },
    {
        name: "cistarget-hg38",
        version: "v10-clust",
        title: "cisTarget motif rankings and annotations (human, hg38)",
        license: "LicenseRef-No-Declared-Licence",
        files: [
            {
                path: "hg38_500bp_up_100bp_down_full_tx_v10_clust.genes_vs_motifs.rankings.feather",
                url: "https://resources.aertslab.org/cistarget/databases/homo_sapiens/hg38/refseq_r80/mc_v10_clust/gene_based/hg38_500bp_up_100bp_down_full_tx_v10_clust.genes_vs_motifs.rankings.feather",
                contents:
                    "Feather v2, ~313 MB: genes x motifs, each cell the rank of that gene for that motif. Promoter-proximal window (500bp upstream to 100bp downstream of the TSS) — the conservative choice, and the one to prefer when the result must reflect direct promoter binding. Must be a *.rankings.feather; the *.scores.feather files served beside these are inputs for building databases and produce nothing useful here.",
            },
            {
                path: "hg38_10kbp_up_10kbp_down_full_tx_v10_clust.genes_vs_motifs.rankings.feather",
                url: "https://resources.aertslab.org/cistarget/databases/homo_sapiens/hg38/refseq_r80/mc_v10_clust/gene_based/hg38_10kbp_up_10kbp_down_full_tx_v10_clust.genes_vs_motifs.rankings.feather",
                contents:
                    "Feather v2, ~311 MB: same genes x motifs rank matrix as its sibling, scored over a 10 kbp window either side of the TSS. Admits distal regulatory elements, so it recovers more targets and more false positives than the promoter-proximal database. Pick one deliberately and say which; running both and merging is not a defined operation.",
            },
            {
                path: "motifs-v10nr_clust-nr.hgnc-m0.001-o0.0.tbl",
                url: "https://resources.aertslab.org/cistarget/motif2tf/motifs-v10nr_clust-nr.hgnc-m0.001-o0.0.tbl",
                contents:
                    "13-column TAB-separated table despite the .tbl extension — read it as TSV, not as a fixed-width or custom format. Maps each motif id to the transcription factors it represents, with the evidence class (direct annotation vs inferred by orthology or motif similarity) that lets a caller keep only directly-annotated motifs. Gene symbols are HGNC, so this is the human file; the MGI-suffixed sibling is mouse and pairing it with hg38 rankings silently matches nothing.",
            },
        ],
    },
    {
        name: "cistarget-mm10",
        version: "v10-clust",
        title: "cisTarget motif rankings and annotations (mouse, mm10)",
        license: "LicenseRef-No-Declared-Licence",
        files: [
            {
                path: "mm10_10kbp_up_10kbp_down_full_tx_v10_clust.genes_vs_motifs.rankings.feather",
                url: "https://resources.aertslab.org/cistarget/databases/mus_musculus/mm10/refseq_r80/mc_v10_clust/gene_based/mm10_10kbp_up_10kbp_down_full_tx_v10_clust.genes_vs_motifs.rankings.feather",
                contents:
                    "Feather v2: genes x motifs rank matrix for mouse mm10, 10 kbp either side of the TSS. Must be a *.rankings.feather, not the *.scores.feather served beside it. Pair only with the MGI annotation below and only with mouse counts — running human rankings over mouse data completes and returns nonsense.",
            },
            {
                path: "motifs-v10nr_clust-nr.mgi-m0.001-o0.0.tbl",
                url: "https://resources.aertslab.org/cistarget/motif2tf/motifs-v10nr_clust-nr.mgi-m0.001-o0.0.tbl",
                contents:
                    "13-column TAB-separated table despite the .tbl extension. Maps motif ids to mouse transcription factors with their evidence class, symbols in MGI nomenclature. The HGNC-suffixed sibling is the human file; crossing the two against the wrong rankings matches nothing and reports no error.",
            },
        ],
    },
];

/**
 * The error for a `text` that names no dataset: the title of each dataset whose name or title holds each word of it, and
 * the name of each other dataset. An error that gives only the matches reads as the full list, and an agent then says
 * that no other dataset exists.
 */
export function unknownDatasetError(text: string, datasets: readonly CuratedDataset[] = CURATED_DATASETS): string {
    const words = text
        .toLowerCase()
        .split(" ")
        .filter((word) => word !== "");
    const matches = datasets.filter(({ name, title }) => {
        const searched = `${name} ${title}`.toLowerCase();
        return words.every((word) => searched.includes(word));
    });
    const titled = (listed: readonly CuratedDataset[]): string => listed.map(({ name, title }) => `${name} (${title})`).join(", ");
    const refusal = `"${text}" is not the name of a curated dataset.`;
    if (matches.length === 0 || matches.length === datasets.length) return `${refusal} The datasets: ${titled(datasets)}`;
    const others = datasets.filter((dataset) => !matches.includes(dataset)).map(({ name }) => name);
    return `${refusal} The datasets that match: ${titled(matches)}. The other datasets: ${others.join(", ")}`;
}
