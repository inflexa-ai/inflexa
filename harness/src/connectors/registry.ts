/**
 * The connectors: each shipped tool that reaches an outside service belongs to exactly one connector. A user attaches
 * connectors to agents, never single tools. The registry is closed: a host gives the settings of a connector, and it
 * cannot define one.
 */

import type { CitationResolver } from "../citations/types.js";
import { CONNECTOR_METADATA, type ConnectorMetadata } from "../contracts/connectors.js";
import type { Logger } from "../lib/logger.js";
import type { ToolOutputStore } from "../loop/tool-output.js";
import {
    alphafoldPredictionTool,
    chemblTool,
    genePreclinicalProfileTool,
    getProteinDomainsTool,
    getVariantFrequenciesTool,
    humanbaseTool,
    lookupAnnotationTool,
    openTargetsTool,
    pubchemTool,
    resolveGeneIdsTool,
    searchClinicalTrialsTool,
    searchFaersTool,
    searchGeneTool,
    searchGeoDatasetsTool,
    searchInteractionsTool,
    searchProteinTool,
    targetSafetyTool,
} from "../tools/bio/index.js";
import { createComptoxTool } from "../tools/bio/comptox.js";
import { createDrugGeneInteractionsTool } from "../tools/bio/drug-gene-interactions.js";
import { createGeneDiseaseEvidenceTool } from "../tools/bio/gene-disease-evidence.js";
import { createPubMedTool } from "../tools/bio/pubmed.js";
import { createSearchPatentsTool } from "../tools/bio/search-patents.js";
import { createSearchRegulatoryApprovalsTool } from "../tools/bio/search-regulatory-approvals.js";
import type { Tool } from "../tools/define-tool.js";
import { queryDocsTool, resolveLibraryIdTool } from "../tools/research/context7-docs.js";
import { createResolveCitationTool } from "../tools/research/resolve-citation.js";
import { searchArxivTool } from "../tools/research/search-arxiv.js";
import { createCloneGithubRepoTool, type GithubCloneBase } from "../tools/research/clone-github-repo.js";
import { requiredCredential, type CredentialRead } from "../tools/lib/credential.js";
import { createSearchGithubReposTool } from "../tools/research/search-github-repos.js";
import { createSearchSemanticScholarTool } from "../tools/research/search-semantic-scholar.js";
import { createSearxngEngine } from "../tools/research/searxng-engine.js";
import { createWebFetchTool } from "../tools/research/web-fetch.js";
import { createWebSearchTool, type WebSearchEngine } from "../tools/research/web-search.js";

export type { ConnectorCategory, ConnectorLinks, ConnectorMetadata, CredentialSlot } from "../contracts/connectors.js";

/** What a connector reads when an agent that attaches it is built. */
export type ConnectorContext = {
    /**
     * The value of a credential slot, read from the catalog at each call of a tool. A key that the owner sets or changes
     * reaches the next call. A required slot reads it through `requiredCredential`, thus no value pauses the work.
     */
    readonly credential: (slot: string) => Promise<string | undefined>;
    /** True when a person answers the approval of a call of the agent. A tool that always asks exists only then. */
    readonly personAnswers: boolean;
    /** What the clone of a GitHub repository needs from the composition. */
    readonly githubClone: GithubCloneBase;
    /** The endpoint of the connector: the override of the host, else the default of the connector. */
    readonly endpoint: string | undefined;
    readonly logger?: Logger;
    /** The shared bibliographic verification service. Absent, the citation connector gives no tool. */
    readonly citationResolver?: CitationResolver;
    readonly toolOutputStore?: ToolOutputStore;
    /** The web-search engine of the host. An endpoint of the connector replaces it. */
    readonly webSearch?: WebSearchEngine;
};

export type ConnectorDefinition = ConnectorMetadata & {
    /** The tools of the connector. An empty list is a normal state, for example a connector with no engine. */
    readonly tools: (ctx: ConnectorContext) => readonly Tool[];
};

/**
 * The knowledge connector is a gate: the knowledge tools of the planner need the client of the host and the hooks of
 * the planner, thus the planner builds them itself when it attaches this connector. A template step gets its tool from
 * the step, not from a connector.
 */
export const KNOWLEDGE_CONNECTOR_ID = "knowledge";

/** The tools of each connector, by id. Each id of the metadata has one entry, and a test holds the two equal. */
/** The read of one slot of a connector at each call. */
function slot(ctx: ConnectorContext, name: string): CredentialRead {
    return () => ctx.credential(name);
}

export const CONNECTOR_TOOLS: Readonly<Record<string, (ctx: ConnectorContext) => readonly Tool[]>> = {
    pubmed: (ctx) => [createPubMedTool({ ncbiApiKey: slot(ctx, "ncbi") })],
    citations: (ctx) =>
        ctx.citationResolver === undefined
            ? []
            : [createResolveCitationTool(ctx.citationResolver, { ncbi: slot(ctx, "ncbi"), semanticScholar: slot(ctx, "semantic-scholar") })],
    "semantic-scholar": (ctx) => [createSearchSemanticScholarTool({ apiKey: slot(ctx, "semantic-scholar") })],
    arxiv: () => [searchArxivTool],
    github: (ctx) => [
        createSearchGithubReposTool({ githubToken: slot(ctx, "github") }),
        ...(ctx.personAnswers ? [createCloneGithubRepoTool({ ...ctx.githubClone, logger: ctx.logger, token: slot(ctx, "github") })] : []),
    ],
    context7: () => [resolveLibraryIdTool, queryDocsTool],
    "web-search": (ctx) => {
        const engine = ctx.endpoint === undefined ? ctx.webSearch : createSearxngEngine({ baseUrl: ctx.endpoint });
        return engine === undefined ? [] : [createWebSearchTool({ engine })];
    },
    "web-fetch": (ctx) => [createWebFetchTool({ toolOutputStore: ctx.toolOutputStore })],
    [KNOWLEDGE_CONNECTOR_ID]: () => [],
    "gene-search": () => [searchGeneTool],
    "protein-search": () => [searchProteinTool],
    mygene: () => [resolveGeneIdsTool],
    annotations: () => [lookupAnnotationTool],
    string: () => [searchInteractionsTool],
    humanbase: () => [humanbaseTool],
    alphafold: () => [alphafoldPredictionTool],
    interpro: () => [getProteinDomainsTool],
    gnomad: () => [getVariantFrequenciesTool],
    geo: () => [searchGeoDatasetsTool],
    chembl: () => [chemblTool],
    pubchem: () => [pubchemTool],
    opentargets: () => [openTargetsTool],
    "target-safety": () => [targetSafetyTool],
    preclinical: () => [genePreclinicalProfileTool],
    faers: () => [searchFaersTool],
    "clinical-trials": () => [searchClinicalTrialsTool],
    "gene-disease-evidence": (ctx) => [
        createGeneDiseaseEvidenceTool({ disgenetApiKey: slot(ctx, "disgenet"), ncbiApiKey: slot(ctx, "ncbi"), logger: ctx.logger }),
    ],
    "drug-gene-interactions": (ctx) => [createDrugGeneInteractionsTool({ drugbankApiKey: slot(ctx, "drugbank"), logger: ctx.logger })],
    comptox: (ctx) => [createComptoxTool({ apiKey: requiredCredential(slot(ctx, "epa-ccte"), "epa-ccte") })],
    "regulatory-approvals": (ctx) => [createSearchRegulatoryApprovalsTool({ apiKey: requiredCredential(slot(ctx, "amass"), "amass") })],
    patents: (ctx) => [createSearchPatentsTool({ apiKey: requiredCredential(slot(ctx, "amass"), "amass") })],
};

const CONNECTOR_LIST: readonly ConnectorDefinition[] = CONNECTOR_METADATA.map((metadata) => {
    const tools = CONNECTOR_TOOLS[metadata.id];
    if (tools === undefined) throw new Error(`the connector ${metadata.id} has no tools`);
    return { ...metadata, tools };
});

/** Each connector of the harness, by id. */
export const CONNECTORS: ReadonlyMap<string, ConnectorDefinition> = new Map(CONNECTOR_LIST.map((connector) => [connector.id, connector]));

/** The connector ids that a host can attach, in a stable order. */
export const CONNECTOR_IDS: readonly string[] = CONNECTOR_LIST.map((connector) => connector.id);

/** The connectors that a host can show: the metadata of each. */
export function describeConnectors(): readonly ConnectorMetadata[] {
    return CONNECTOR_METADATA;
}
