// Type-only: erased at compile time, thus a client that imports this file loads no kernel code.
import type { ProvTemplateRender } from "@inflexa-ai/prov-kernel";

/** The format of a provenance export: the signed PROV-JSON bytes, or a PROV-N rendering of them. */
export type ProvExportFormat = "prov-json" | "prov-n";

/**
 * The body of `POST {A}/provenance/export`. Without `output`, the export goes into the output folder of
 * the analysis as `provenance.json` or `provenance.provn`. `output` is an absolute file path.
 */
export type ExportProvenanceRequest = {
    format: ProvExportFormat;
    output?: string;
    /** Strip `inflexa:email` and rewrite user agent QNames to opaque actor ids before signing. */
    deidentify?: boolean;
    /** Optional caller-chosen opaque actor id used when `deidentify` is true. */
    opaqueActorId?: string;
};

/** The response of `POST {A}/provenance/export`: where the export landed. */
export type ExportProvenanceResult = {
    path: string;
    /**
     * The signed `.sig.json` attestation beside a PROV-JSON export. A PROV-N export has none: the
     * attestation claims the PROV-JSON payload type, and PROV-N is a rendering that the chain hash does
     * not cover.
     */
    attestationPath?: string;
};

/** How `GET {A}/provenance/lineage` renders the walk. */
export type LineageFormat = "tree" | "json" | "dot" | "mermaid";

/** A node of the flat JSON graph — kind-discriminated, carrying only the facts that kind has. */
export type LineageJsonNode =
    | { kind: "file"; path: string | null; hash: string | null; source: string | null; truncated?: true }
    | { kind: "command"; command?: string; exitCode?: number; unresolvedScript?: string; runId?: string; stepId?: string }
    /** `template` is the render of a template, from any template source, on the call that wrote a rendered script. */
    | { kind: "file_tool"; tool?: string; runId?: string; stepId?: string; template?: ProvTemplateRender }
    | { kind: "step" | "activity"; runId?: string; stepId?: string };

/** The flat JSON graph: direction-independent nodes + edges in PROV semantics, plus the walk's roots. */
export type LineageJson = {
    roots: string[];
    nodes: Record<string, LineageJsonNode>;
    edges: { from: string; to: string; kind: "wasGeneratedBy" | "used" }[];
};

/** The body of `GET {A}/provenance/lineage`: the graph for `json`, else the rendered text. */
export type LineageView = { format: "json"; lineage: LineageJson } | { format: Exclude<LineageFormat, "json">; text: string };

/** Summary metadata of one recorded run in an analysis's provenance document. */
export type ProvRunListEntry = {
    readonly qn: string;
    readonly runId: string;
    readonly status?: string;
    readonly startedAt?: string;
    readonly endedAt?: string;
    readonly durationMs?: number;
    readonly planSummary?: string;
};

/** The body of `GET {A}/provenance/runs`. */
export type ProvRunsListResponse = {
    readonly runs: readonly ProvRunListEntry[];
};

/** One input or output file entity scoped to a run. */
export type ProvRunFileEntry = {
    readonly qn: string;
    readonly path: string | null;
    readonly hash: string | null;
    readonly size?: number;
    readonly producer?: string;
    readonly source?: string;
};

/** One agent (user, system, or model) associated with a run or its steps. */
export type ProvRunAgentEntry = {
    readonly qn: string;
    readonly agent: "system" | "user" | "model";
    readonly label: string;
    readonly model?: string;
};

/** The plan approval activity informing a run, when recorded. */
export type ProvRunApprovalEntry = {
    readonly qn: string;
    readonly approvedAt?: string;
    readonly actors: readonly ProvRunAgentEntry[];
};

/** One sandbox command executed inside a step of the run. */
export type ProvRunCommandEntry = {
    readonly qn: string;
    readonly command?: string;
    readonly args?: string;
    readonly exitCode?: number;
    readonly durationMs?: number;
    readonly unresolvedScript?: string;
    readonly models: readonly string[];
    readonly inputs: readonly ProvRunFileEntry[];
    readonly outputs: readonly ProvRunFileEntry[];
};

/** One file-tool invocation (`write_file` / `edit_file`) inside a step of the run. */
export type ProvRunFileToolEntry = {
    readonly qn: string;
    readonly tool?: string;
    readonly invocationId?: string;
    readonly template?: ProvTemplateRender;
    readonly models: readonly string[];
    readonly outputs: readonly ProvRunFileEntry[];
};

/** One workflow step executed inside a run. */
export type ProvRunStepEntry = {
    readonly qn: string;
    readonly stepId: string;
    readonly status?: string;
    readonly endedAt?: string;
    readonly durationMs?: number;
    readonly models: readonly string[];
    readonly commands: readonly ProvRunCommandEntry[];
    readonly fileTools: readonly ProvRunFileToolEntry[];
    readonly inputs: readonly ProvRunFileEntry[];
    readonly leafOutputs: readonly ProvRunFileEntry[];
};

/** One unresolved script attribution gap observed inside a run's command activity. */
export type ProvRunUnresolvedScript = {
    readonly activityQn: string;
    readonly stepId?: string;
    readonly command?: string;
    readonly scriptPath: string;
};

/** One directed PROV edge inside the isolated run subgraph. */
export type ProvRunGraphEdge = {
    readonly id: string;
    readonly kind: string;
    readonly from: string;
    readonly to: string;
};

/** Structured JSON projection of one isolated analysis run. */
export type ProvRunSummaryJson = {
    readonly run: ProvRunListEntry;
    readonly approval: ProvRunApprovalEntry | null;
    readonly actors: readonly ProvRunAgentEntry[];
    readonly models: readonly string[];
    readonly steps: readonly ProvRunStepEntry[];
    readonly inputs: readonly ProvRunFileEntry[];
    readonly outputs: readonly ProvRunFileEntry[];
    readonly unresolvedScripts: readonly ProvRunUnresolvedScript[];
    readonly edges: readonly ProvRunGraphEdge[];
};

/** The body of `GET {A}/provenance/runs/:runId`: structured JSON or rendered text (`tree`, `dot`, `mermaid`). */
export type ProvRunSummaryView =
    { readonly format: "json"; readonly summary: ProvRunSummaryJson } | { readonly format: Exclude<LineageFormat, "json">; readonly text: string };
