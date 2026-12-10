/**
 * The built-in agents, as a host shows them: the name, the role, the description, and the default attachments. The
 * prompt of each one stays in the harness. The default attachments of each agent are the tool sets that it held before
 * connectors, expressed as connectors.
 *
 * The module imports no Node module, thus a browser can import it through `@inflexa-ai/harness/contracts/builtins`.
 */

import type { AgentAttachments, AgentRole, BuiltinAgentId } from "../catalog/types.js";

export type BuiltinAgentInfo = {
    readonly id: BuiltinAgentId;
    readonly name: string;
    readonly role: AgentRole;
    readonly description: string;
    readonly canDisable: boolean;
    readonly defaults: AgentAttachments;
};

const LITERATURE = ["pubmed", "citations", "arxiv", "semantic-scholar"] as const;

export const BUILTIN_AGENT_INFO: readonly BuiltinAgentInfo[] = [
    {
        id: "inflexa",
        name: "Inflexa",
        role: "chat",
        description: "Answers questions about your data, asks the planner for a plan, starts the run after your approval, and explains the results.",
        defaults: {
            connectors: [
                "gene-search",
                "protein-search",
                "mygene",
                "annotations",
                "string",
                "humanbase",
                "alphafold",
                "interpro",
                ...LITERATURE,
                "web-search",
                "web-fetch",
                "chembl",
                "pubchem",
                "opentargets",
                "gene-disease-evidence",
                "gnomad",
                "drug-gene-interactions",
                "faers",
                "clinical-trials",
                "regulatory-approvals",
                "patents",
                "geo",
                "preclinical",
                "target-safety",
                "comptox",
            ],
            mcp: [],
            skills: ["skill-creator", "template-creator"],
        },
        canDisable: false,
    },
    {
        id: "planner",
        name: "Planner",
        role: "planner",
        description: "Chooses the steps from the data profile, your question and the literature, and gives each step to an executor.",
        defaults: { connectors: ["geo", "pubmed", "arxiv", "semantic-scholar", "github", "context7", "knowledge"], mcp: [], skills: [] },
        canDisable: false,
    },
    {
        id: "analyst",
        name: "Analyst",
        role: "executor",
        description:
            "Each analysis of data: the omics modalities, single-cell and spatial data, genetic variants, statistics and machine learning, enrichment and networks, multi-omics integration, and the preparation of MDV assets.",
        defaults: {
            connectors: [
                "context7",
                ...LITERATURE,
                "geo",
                "gene-search",
                "mygene",
                "annotations",
                "string",
                "humanbase",
                "gnomad",
                "interpro",
                "protein-search",
                "alphafold",
            ],
            mcp: [],
            skills: [
                "bulk-transcriptomics",
                "omics-general",
                "single-cell",
                "multimodal-single-cell",
                "spatial-omics",
                "proteomics",
                "metabolomics",
                "genomic-variants",
                "dna-methylation",
                "chromatin-regulation",
                "microbiome",
                "enrichment",
                "network-regulatory",
                "statistical-modeling",
                "multi-omics-integration",
                "immune-profiling",
                "mdv-preparation",
            ],
        },
        canDisable: false,
    },
    {
        id: "drug-analyst",
        name: "Drug analyst",
        role: "executor",
        description:
            "The work on drugs and compounds: chemical structures and their activity, exposure and response in patients, safety and adverse events, and the use of a drug for a new indication.",
        defaults: {
            connectors: [
                "context7",
                ...LITERATURE,
                "gene-search",
                "annotations",
                "string",
                "chembl",
                "drug-gene-interactions",
                "pubchem",
                "target-safety",
                "opentargets",
                "faers",
                "comptox",
                "preclinical",
                "clinical-trials",
                "regulatory-approvals",
                "gene-disease-evidence",
                "interpro",
                "protein-search",
                "alphafold",
            ],
            mcp: [],
            skills: [
                "cheminformatics",
                "omics-general",
                "translational-safety",
                "pkpd-clinical-response",
                "statistical-modeling",
                "drug-repurposing",
                "genomic-variants",
            ],
        },
        canDisable: true,
    },
    {
        id: "data-profiler",
        name: "Data profiler",
        role: "profiler",
        description: "Reads the format, the contents and the quality of each input file.",
        defaults: { connectors: ["context7"], mcp: [], skills: [] },
        canDisable: false,
    },
    {
        id: "runner",
        name: "Runner",
        role: "run",
        description:
            "Owns each run: answers the questions of the steps, asks you when only you know, and compares the results with the literature and with gene, protein and drug databases.",
        defaults: {
            connectors: ["gene-search", "protein-search", "annotations", "string", "pubmed", "citations", "drug-gene-interactions", "preclinical"],
            mcp: [],
            skills: [],
        },
        canDisable: false,
    },
    {
        id: "analogy",
        name: "Analogy reasoner",
        role: "analogy",
        description: "Looks in other fields for problems with the same structure, and for the methods that solved them.",
        defaults: { connectors: ["semantic-scholar", "arxiv", "github", "pubmed"], mcp: [], skills: [] },
        canDisable: true,
    },
    {
        id: "reporter",
        name: "Reporter",
        role: "reporter",
        description: "Writes the report section by section with you, from the results of your analyses.",
        defaults: { connectors: [], mcp: [], skills: [] },
        canDisable: false,
    },
];
