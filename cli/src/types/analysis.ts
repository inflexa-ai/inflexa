import type { ID, Str256 } from "@/lib/types";
import type { AnchorId } from "./anchor";
import type { ProjectId } from "./project";

export type AnalysisId = ID;

/**
 * The primary entity — the unit of work. Each analysis lives in a home folder (its
 * `anchor`, identified by UUID so it survives moves/renames) and owns a real, browsable
 * output directory. Each analysis belongs to exactly one project.
 */
export type Analysis = {
    /** Primary key. */
    id: AnalysisId;
    createdAt: number;
    updatedAt: number;

    /** Required human label, validated to 1–256 code points via `str256` at the CLI boundary. */
    name: Str256;
    /**
     * URL-safe handle derived from `name` (else a generated one). Unique **within an
     * anchor**, because the whole workspace — staged inputs, run artifacts, provenance
     * exports — lives at `…/analyses/<slug>/` and must not collide there. The workspace
     * root is always DERIVED from anchor + slug (never stored), so it follows anchor moves.
     */
    slug: string;

    /** The home folder's stable identity; always set. */
    anchorId: AnchorId;
    /** The project of the analysis; always set. */
    projectId: ProjectId;
};
