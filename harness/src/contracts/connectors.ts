/**
 * The metadata of each connector: what a person reads on a connector card. The registry of the tools joins each entry
 * with its tools. This module imports no tool and no Node module, thus a browser loads it.
 */

/** The group of a connector in a list for a person. */
export type ConnectorCategory =
    | "literature"
    | "code-and-docs"
    | "web"
    | "knowledge"
    | "genes-and-proteins"
    | "variants-and-disease"
    | "datasets"
    | "chemistry-and-drugs"
    | "targets-and-safety"
    | "clinical-and-regulatory";

/** One credential slot of a connector. */
export type CredentialSlot = {
    /** A required slot makes each call of the tool fail without a value. An optional slot lowers a limit or opens a source. */
    readonly required: boolean;
    /** The source inside the tool that the slot opens, when the tool queries more than one source. */
    readonly unlocks?: string;
};

export type ConnectorLinks = {
    readonly website: string;
    readonly docs: string;
    /** Where a person gets a key for the connector. */
    readonly keys?: string;
};

export type ConnectorMetadata = {
    readonly id: string;
    /** The name of the connector for a person. */
    readonly name: string;
    readonly category: ConnectorCategory;
    readonly description: string;
    /** The outside service that the planner reads as a live lookup, or `null` for a service that holds no data. */
    readonly liveSource: string | null;
    readonly credentials: Readonly<Record<string, CredentialSlot>>;
    /** A connector with an endpoint lets the host point it at another instance. */
    readonly defaultEndpoint?: string;
    readonly links: ConnectorLinks;
    /** What an agent can do with the connector, one short line each. */
    readonly capabilities: readonly string[];
};

const optional: CredentialSlot = { required: false };
const required: CredentialSlot = { required: true };

const NCBI_EUTILS_DOCS = "https://www.ncbi.nlm.nih.gov/books/NBK25501/";
const NCBI_KEYS = "https://www.ncbi.nlm.nih.gov/account/settings/";
const OPEN_TARGETS = "https://platform.opentargets.org/";
const AMASS_LINKS: ConnectorLinks = {
    website: "https://amass.tech/",
    docs: "https://api.amass.tech/api/doc/openapi.json",
    keys: "https://platform.amass.tech/api-keys",
};

export const CONNECTOR_METADATA: readonly ConnectorMetadata[] = [
    {
        id: "pubmed",
        name: "PubMed",
        category: "literature",
        description: "PubMed literature: search, article details and full text.",
        liveSource: "PubMed",
        credentials: { ncbi: optional },
        links: { website: "https://pubmed.ncbi.nlm.nih.gov/", docs: NCBI_EUTILS_DOCS, keys: NCBI_KEYS },
        capabilities: ["Search PubMed", "Read article details and abstracts", "Read the full text of an open-access article"],
    },
    {
        id: "citations",
        name: "Citation check",
        category: "literature",
        description: "Verification of one citation against Crossref, PubMed, arXiv and Semantic Scholar.",
        liveSource: "Crossref, PubMed, arXiv, and Semantic Scholar",
        credentials: { ncbi: optional, "semantic-scholar": optional },
        links: { website: "https://www.crossref.org/", docs: "https://api.crossref.org/swagger-ui/index.html" },
        capabilities: ["Verify that a citation exists and matches its fields"],
    },
    {
        id: "semantic-scholar",
        name: "Semantic Scholar",
        category: "literature",
        description: "Semantic Scholar: papers and the citation graph across fields.",
        liveSource: "Semantic Scholar",
        credentials: { "semantic-scholar": optional },
        links: {
            website: "https://www.semanticscholar.org/",
            docs: "https://api.semanticscholar.org/api-docs/",
            keys: "https://www.semanticscholar.org/product/api#api-key-form",
        },
        capabilities: ["Search papers across fields", "Follow citations and references"],
    },
    {
        id: "arxiv",
        name: "arXiv",
        category: "literature",
        description: "arXiv preprints.",
        liveSource: "arXiv",
        credentials: {},
        links: { website: "https://arxiv.org/", docs: "https://info.arxiv.org/help/api/index.html" },
        capabilities: ["Search preprints"],
    },
    {
        id: "github",
        name: "GitHub",
        category: "code-and-docs",
        description: "GitHub repository search for published pipelines and code, and a copy of a repository into the analysis.",
        liveSource: "GitHub",
        credentials: { github: { required: false } },
        links: { website: "https://github.com/", docs: "https://docs.github.com/en/rest", keys: "https://github.com/settings/tokens" },
        capabilities: ["Search repositories", "Copy a repository or one directory of it into the analysis"],
    },
    {
        id: "context7",
        name: "Context7",
        category: "code-and-docs",
        description: "Context7: the documentation of a software library.",
        liveSource: null,
        credentials: {},
        links: { website: "https://context7.com/", docs: "https://github.com/upstash/context7" },
        capabilities: ["Find a library", "Read the documentation of a library version"],
    },
    {
        id: "web-search",
        name: "Web search",
        category: "web",
        description: "Web search through a SearXNG instance.",
        liveSource: null,
        credentials: {},
        links: { website: "https://docs.searxng.org/", docs: "https://docs.searxng.org/dev/search_api.html" },
        capabilities: ["Search the web"],
    },
    {
        id: "web-fetch",
        name: "Web fetch",
        category: "web",
        description: "A guarded fetch of one public web page.",
        liveSource: null,
        credentials: {},
        links: { website: "https://inflexa.ai/", docs: "https://inflexa.ai/" },
        capabilities: ["Read one public web page as text"],
    },
    {
        id: "knowledge",
        name: "Inflexa knowledge",
        category: "knowledge",
        description: "The Inflexa knowledge plane: tested procedures and script templates.",
        liveSource: null,
        credentials: {},
        links: { website: "https://inflexa.ai/", docs: "https://inflexa.ai/" },
        capabilities: ["Find a tested procedure for a plan", "Run a tested script template"],
    },
    {
        id: "gene-search",
        name: "Gene search",
        category: "genes-and-proteins",
        description: "Gene identifiers from Ensembl and NCBI Gene.",
        liveSource: "Ensembl and NCBI Gene",
        credentials: {},
        links: { website: "https://www.ensembl.org/", docs: "https://rest.ensembl.org/" },
        capabilities: ["Find a gene and its identifiers"],
    },
    {
        id: "protein-search",
        name: "UniProt",
        category: "genes-and-proteins",
        description: "UniProt protein entries.",
        liveSource: "UniProt",
        credentials: {},
        links: { website: "https://www.uniprot.org/", docs: "https://www.uniprot.org/help/api" },
        capabilities: ["Find a protein entry and its function"],
    },
    {
        id: "mygene",
        name: "MyGene.info",
        category: "genes-and-proteins",
        description: "MyGene.info: the mapping across the symbol, Entrez, Ensembl and UniProt identifier spaces.",
        liveSource: "MyGene.info",
        credentials: {},
        links: { website: "https://mygene.info/", docs: "https://docs.mygene.info/" },
        capabilities: ["Map gene identifiers between identifier spaces"],
    },
    {
        id: "annotations",
        name: "Gene annotations",
        category: "genes-and-proteins",
        description: "Functional annotation from GO, KEGG and Reactome.",
        liveSource: "GO, KEGG, and Reactome annotation",
        credentials: {},
        links: { website: "https://geneontology.org/", docs: "https://reactome.org/dev/content-service" },
        capabilities: ["Read the GO terms and pathways of a gene"],
    },
    {
        id: "string",
        name: "STRING",
        category: "genes-and-proteins",
        description: "STRING protein interaction networks and enrichment.",
        liveSource: "STRING",
        credentials: {},
        links: { website: "https://string-db.org/", docs: "https://string-db.org/help/api/" },
        capabilities: ["Read the interaction partners of a protein", "Run an enrichment of a gene list"],
    },
    {
        id: "humanbase",
        name: "HumanBase",
        category: "genes-and-proteins",
        description: "HumanBase tissue- and process-specific functional networks.",
        liveSource: "HumanBase tissue networks",
        credentials: {},
        links: { website: "https://humanbase.net/", docs: "https://humanbase.readthedocs.io/" },
        capabilities: ["Read the tissue-specific network of a gene"],
    },
    {
        id: "alphafold",
        name: "AlphaFold DB",
        category: "genes-and-proteins",
        description: "AlphaFold DB structure predictions.",
        liveSource: "AlphaFold DB",
        credentials: {},
        links: { website: "https://alphafold.ebi.ac.uk/", docs: "https://alphafold.ebi.ac.uk/api-docs" },
        capabilities: ["Read the predicted structure of a protein"],
    },
    {
        id: "interpro",
        name: "InterPro",
        category: "genes-and-proteins",
        description: "InterPro domains of a protein, with their residue ranges.",
        liveSource: "InterPro",
        credentials: {},
        links: { website: "https://www.ebi.ac.uk/interpro/", docs: "https://interpro-documentation.readthedocs.io/en/latest/" },
        capabilities: ["Read the domains of a protein"],
    },
    {
        id: "gnomad",
        name: "gnomAD",
        category: "variants-and-disease",
        description: "gnomAD population allele frequencies of short variants.",
        liveSource: "gnomAD",
        credentials: {},
        links: { website: "https://gnomad.broadinstitute.org/", docs: "https://gnomad.broadinstitute.org/api" },
        capabilities: ["Read the population frequencies of a variant"],
    },
    {
        id: "geo",
        name: "GEO",
        category: "datasets",
        description: "NCBI GEO gene-expression datasets.",
        liveSource: "GEO",
        credentials: {},
        links: { website: "https://www.ncbi.nlm.nih.gov/geo/", docs: NCBI_EUTILS_DOCS },
        capabilities: ["Search gene-expression datasets"],
    },
    {
        id: "chembl",
        name: "ChEMBL",
        category: "chemistry-and-drugs",
        description: "ChEMBL compounds, mechanisms, bioactivity and targets.",
        liveSource: "ChEMBL",
        credentials: {},
        links: { website: "https://www.ebi.ac.uk/chembl/", docs: "https://chembl.gitbook.io/chembl-interface-documentation/web-services" },
        capabilities: ["Read compounds, mechanisms, and bioactivity"],
    },
    {
        id: "pubchem",
        name: "PubChem",
        category: "chemistry-and-drugs",
        description: "PubChem compounds, cross-references and assays.",
        liveSource: "PubChem",
        credentials: {},
        links: { website: "https://pubchem.ncbi.nlm.nih.gov/", docs: "https://pubchem.ncbi.nlm.nih.gov/docs/pug-rest" },
        capabilities: ["Read compounds, cross-references, and assays"],
    },
    {
        id: "opentargets",
        name: "Open Targets",
        category: "targets-and-safety",
        description: "Open Targets target assessment.",
        liveSource: "Open Targets",
        credentials: {},
        links: { website: OPEN_TARGETS, docs: "https://platform-docs.opentargets.org/" },
        capabilities: ["Read the evidence that links a target to a disease"],
    },
    {
        id: "target-safety",
        name: "Target safety",
        category: "targets-and-safety",
        description: "Target-level safety: a curated panel and the liabilities of Open Targets.",
        liveSource: "a curated target safety panel",
        credentials: {},
        links: { website: OPEN_TARGETS, docs: "https://platform-docs.opentargets.org/target/safety" },
        capabilities: ["Read the safety liabilities of a target"],
    },
    {
        id: "preclinical",
        name: "Preclinical models",
        category: "targets-and-safety",
        description: "Bgee baseline expression and IMPC mouse knockouts.",
        liveSource: "Bgee expression and IMPC knockouts",
        credentials: {},
        links: { website: "https://www.bgee.org/", docs: "https://www.bgee.org/support/" },
        capabilities: ["Read the baseline expression of a gene", "Read the phenotypes of a mouse knockout"],
    },
    {
        id: "faers",
        name: "FAERS",
        category: "targets-and-safety",
        description: "FDA adverse event reports (FAERS).",
        liveSource: "FAERS",
        credentials: {},
        links: { website: "https://open.fda.gov/", docs: "https://open.fda.gov/apis/drug/event/" },
        capabilities: ["Count the adverse event reports of a drug"],
    },
    {
        id: "clinical-trials",
        name: "ClinicalTrials.gov",
        category: "clinical-and-regulatory",
        description: "ClinicalTrials.gov studies.",
        liveSource: "ClinicalTrials.gov",
        credentials: {},
        links: { website: "https://clinicaltrials.gov/", docs: "https://clinicaltrials.gov/data-api/api" },
        capabilities: ["Search clinical studies"],
    },
    {
        id: "gene-disease-evidence",
        name: "Gene–disease evidence",
        category: "variants-and-disease",
        description: "Gene–disease evidence from the GWAS Catalog, DisGeNET, ClinVar and cBioPortal.",
        liveSource: "GWAS Catalog, DisGeNET, and ClinVar",
        credentials: { disgenet: { required: false, unlocks: "DisGeNET" }, ncbi: optional },
        links: { website: "https://www.ebi.ac.uk/gwas/", docs: "https://www.ebi.ac.uk/gwas/rest/docs/api", keys: "https://www.disgenet.com/" },
        capabilities: ["Read the disease associations of a gene", "Read the clinical variants of a gene"],
    },
    {
        id: "drug-gene-interactions",
        name: "Drug–gene interactions",
        category: "chemistry-and-drugs",
        description: "Drug–gene interactions from DGIdb, DrugBank and PharmGKB.",
        liveSource: "DGIdb, DrugBank, and PharmGKB",
        credentials: { drugbank: { required: false, unlocks: "DrugBank" } },
        links: { website: "https://dgidb.org/", docs: "https://dgidb.org/api", keys: "https://go.drugbank.com/" },
        capabilities: ["Read the drugs that act on a gene"],
    },
    {
        id: "comptox",
        name: "EPA CompTox",
        category: "chemistry-and-drugs",
        description: "EPA CompTox toxicology, hazard, chemical and exposure data.",
        liveSource: "EPA CompTox",
        credentials: { "epa-ccte": required },
        links: {
            website: "https://comptox.epa.gov/dashboard/",
            docs: "https://www.epa.gov/comptox-tools/computational-toxicology-and-exposure-apis",
            keys: "https://www.epa.gov/comptox-tools/computational-toxicology-and-exposure-apis-about",
        },
        capabilities: ["Read the toxicology and hazard data of a chemical"],
    },
    {
        id: "regulatory-approvals",
        name: "Regulatory approvals",
        category: "clinical-and-regulatory",
        description: "FDA and EMA authorizations with their label text (Amass).",
        liveSource: "FDA and EMA approvals",
        credentials: { amass: required },
        links: AMASS_LINKS,
        capabilities: ["Read the approvals of a drug and its label text"],
    },
    {
        id: "patents",
        name: "Patents",
        category: "clinical-and-regulatory",
        description: "Patents (Amass).",
        liveSource: null,
        credentials: { amass: required },
        links: AMASS_LINKS,
        capabilities: ["Search patents"],
    },
];
