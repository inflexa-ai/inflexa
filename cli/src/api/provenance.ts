// Type-only: erased at compile time, thus a client that imports this file loads no kernel code.
import type { LineageActivityNode, VerifyResult } from "@inflexa-ai/prov-kernel";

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

/**
 * The body of `GET {A}/provenance/document`: the stored document of the analysis. The signature signs `chainHash`, which
 * hashes the chain hash before this one and `provJson`. The body does not hold that earlier hash, thus a client checks the
 * document with `GET {A}/provenance/verify`, not with this body.
 */
export type ProvenanceDocument = {
    /** The exact stored PROV-JSON text. */
    provJson: string;
    /** Empty for a document that is not signed. */
    chainHash: string;
    /** Empty for a document that is not signed. */
    signature: string;
};

/** The body of `GET {A}/provenance/verify`: the verdict on the stored document of the analysis. */
export type ProvenanceVerification = VerifyResult & {
    /**
     * The `chainHash` of the {@link ProvenanceDocument} that the server checked, thus a client can tell whether the verdict is
     * about the document that it shows. Absent when the analysis has no document.
     */
    chainHash?: string;
};

/** How `GET {A}/provenance/lineage` renders the walk. */
export type LineageFormat = "tree" | "json" | "dot" | "mermaid";

/** A node of the flat JSON graph — kind-discriminated, carrying only the facts that kind has. */
export type LineageJsonNode =
    | { kind: "file"; path: string | null; hash: string | null; source: string | null; truncated?: true }
    | { kind: "command"; command?: string; exitCode?: number; unresolvedScript?: string; runId?: string; stepId?: string }
    /** `template` is the render of a template, from any template source, on the call that wrote a rendered script. */
    | { kind: "file_tool"; tool?: string; runId?: string; stepId?: string; template?: LineageActivityNode["template"] }
    | { kind: "step" | "activity"; runId?: string; stepId?: string }
    /** Where a downloaded file comes from: its URL, or its repository at a commit. */
    | { kind: "download_source"; label: string };

/** The flat JSON graph: direction-independent nodes + edges in PROV semantics, plus the walk's roots. */
export type LineageJson = {
    roots: string[];
    nodes: Record<string, LineageJsonNode>;
    edges: { from: string; to: string; kind: "wasGeneratedBy" | "used" | "wasDerivedFrom" }[];
};

/** The body of `GET {A}/provenance/lineage`: the graph for `json`, else the rendered text. */
export type LineageView = { format: "json"; lineage: LineageJson } | { format: Exclude<LineageFormat, "json">; text: string };

/** One recorded run of an analysis. */
export type ProvRunListEntry = {
    qn: string;
    runId: string;
    status?: string;
    startedAt?: string;
    endedAt?: string;
    durationMs?: number;
    planSummary?: string;
};

/** The body of `GET {A}/provenance/runs`. */
export type ProvRunList = { runs: ProvRunListEntry[] };

/** A file that a run read or wrote. */
export type ProvRunFileEntry = { qn: string; path: string | null; hash: string | null; size?: number };

export type ProvRunAgentEntry = { qn: string; agent: "system" | "user" | "model"; label: string };

export type ProvRunCommandEntry = {
    qn: string;
    command?: string;
    args?: string;
    exitCode?: number;
    durationMs?: number;
    /** The script path that no recorded read of the command holds. */
    unresolvedScript?: string;
    models: string[];
    inputs: ProvRunFileEntry[];
    outputs: ProvRunFileEntry[];
};

export type ProvRunFileToolEntry = {
    qn: string;
    tool?: string;
    invocationId?: string;
    template?: LineageActivityNode["template"];
    models: string[];
    outputs: ProvRunFileEntry[];
};

/** A step of a run. A step with no `status` did not settle: it is in progress, or the process stopped. */
export type ProvRunStepEntry = {
    qn: string;
    stepId: string;
    status?: string;
    endedAt?: string;
    durationMs?: number;
    models: string[];
    commands: ProvRunCommandEntry[];
    fileTools: ProvRunFileToolEntry[];
    inputs: ProvRunFileEntry[];
    /** The files of the step that no recorded command or file tool wrote. */
    leafOutputs: ProvRunFileEntry[];
};

/** What the provenance records of one run. `inputs` holds each file that the run read and did not write. */
export type ProvRunSummaryJson = {
    run: ProvRunListEntry;
    approval: { qn: string; approvedAt?: string; actors: ProvRunAgentEntry[] } | null;
    actors: ProvRunAgentEntry[];
    models: string[];
    steps: ProvRunStepEntry[];
    inputs: ProvRunFileEntry[];
    outputs: ProvRunFileEntry[];
    edges: { id: string; kind: string; from: string; to: string }[];
};

/** The body of `GET {A}/provenance/runs/:runId`: the summary for `json`, else the rendered text. */
export type ProvRunSummaryView = { format: "json"; summary: ProvRunSummaryJson } | { format: Exclude<LineageFormat, "json">; text: string };
