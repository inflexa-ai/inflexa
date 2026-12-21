/**
 * The hosts of public reference databases. A download from one of them, or from a subdomain of one, asks nothing.
 * A host of general file hosting is not here, because anyone can publish there: GitHub, Zenodo, figshare, and a cloud
 * bucket by its shared host. A bucket that a reference project owns is here by its own host name.
 */
export const KNOWN_DOWNLOAD_HOSTS: readonly string[] = [
    // Sequence, genome, and annotation archives
    "nih.gov",
    "ebi.ac.uk",
    "ensembl.org",
    "ensemblgenomes.org",
    "ucsc.edu",
    "gencodegenes.org",
    "ddbj.nig.ac.jp",
    "internationalgenome.org",
    "ngi-igenomes.s3.amazonaws.com",
    "1000genomes.s3.amazonaws.com",
    "gnomad-public-us-east-1.s3.amazonaws.com",
    // Proteins and structures
    "uniprot.org",
    "rcsb.org",
    "wwpdb.org",
    "pdbj.org",
    "proteinatlas.org",
    "proteomicsdb.org",
    // Pathways, gene sets, interactions, and ontologies
    "gsea-msigdb.org",
    "broadinstitute.org",
    "reactome.org",
    "wikipathways.org",
    "pathwaycommons.org",
    "geneontology.org",
    "obolibrary.org",
    "monarchinitiative.org",
    "string-db.org",
    "stringdb-downloads.org",
    "omnipathdb.org",
    "genome.jp",
    "kegg.jp",
    "maayanlab.cloud",
    "jaspar.elixir.no",
    "aertslab.org",
    // Expression, single-cell, and functional genomics
    "gtexportal.org",
    "encodeproject.org",
    "cziscience.com",
    "humancellatlas.org",
    "10xgenomics.com",
    "sanger.ac.uk",
    "panglaodb.se",
    "bgee.org",
    "clue.io",
    "lincsproject.org",
    "lincsportal.ccs.miami.edu",
    // Disease, variants, drugs, and cancer
    "cancer.gov",
    "cbioportal.org",
    "opentargets.org",
    "pharmgkb.org",
    "orphadata.com",
    "disgenet.org",
    "drugbank.com",
    "kircherlab.bihealth.org",
    "cadd.gs.washington.edu",
    // Model organisms
    "jax.org",
    "mousephenotype.org",
    "mcw.edu",
    "flybase.org",
    "wormbase.org",
    "zfin.org",
    "yeastgenome.org",
    "arabidopsis.org",
    "xenbase.org",
    // Metabolism and microbiome
    "hmdb.ca",
    "lipidmaps.org",
    "vmh.life",
    "bigg.ucsd.edu",
    "massive.ucsd.edu",
    "arb-silva.de",
    "ecogenomic.org",
    "unite.ut.ee",
    // Packages that ship reference data
    "bioconductor.org",
    "r-project.org",
];

/** A host name without the dot of its fully qualified form. */
export function withoutTrailingDot(name: string): string {
    return name.endsWith(".") ? name.slice(0, -1) : name;
}

/** Does the host match an entry of the list: the entry itself, or a subdomain of it? */
export function isKnownHost(host: string, list: readonly string[]): boolean {
    return list.some((raw) => {
        let entry = withoutTrailingDot(raw.trim().toLowerCase());
        while (entry.startsWith(".")) entry = entry.slice(1);
        return entry !== "" && (host === entry || host.endsWith(`.${entry}`));
    });
}
