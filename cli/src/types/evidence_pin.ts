import type { AnalysisId } from "./analysis.ts";

/** What a pin marks: a finding of the evidence of an analysis, or a file of its workspace. */
export type EvidencePinKind = "finding" | "file";

/**
 * A finding or a file that the person pinned. It has no project of its own: the project is the one of its analysis,
 * thus an analysis that moves takes its pins with it. The row never changes.
 */
export type EvidencePin = {
    /** Primary key. */
    id: string;
    createdAt: number;

    kind: EvidencePinKind;
    /** The id of the finding in the evidence of the analysis, or the path of the file relative to its workspace folder. */
    evidenceId: string;

    analysisId: AnalysisId;
};
