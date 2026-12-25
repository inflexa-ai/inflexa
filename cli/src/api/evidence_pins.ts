import type { EvidencePinKind } from "../types/evidence_pin.ts";

/** A finding or a file of an analysis that the person marked for its project. */
export type EvidencePinView = {
    id: string;
    analysisId: string;
    kind: EvidencePinKind;
    /** For a `finding`, its id. For a `file`, its path relative to the workspace folder of the analysis. */
    evidenceId: string;
    /** ISO 8601. */
    pinnedAt: string;
};

/** The body of `GET /api/v1/projects/:projectId/evidence-pins`: newest first. A pin does not prove that its finding or file still exists. */
export type EvidencePinList = { pins: EvidencePinView[] };

/** The body of `POST /api/v1/projects/:projectId/evidence-pins`. The answer is 201 for a new pin, and 200 for one that exists. */
export type PinEvidenceRequest = Pick<EvidencePinView, "analysisId" | "kind" | "evidenceId">;
