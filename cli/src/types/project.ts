import type { ID, Str256 } from "@/lib/types";
import type { AnchorId } from "./anchor";

export type ProjectId = ID;

/**
 * A grouping of analyses — the local mirror of the platform's `study.projects`, minus
 * org/billing scoping. Each analysis belongs to exactly one project, and points at it via
 * its `projectId`, not the reverse. A project can have a home folder (`anchorId`): the
 * project that a new analysis in that folder joins. It is never a storage location.
 */
export type Project = {
    /** Primary key. */
    id: ProjectId;
    createdAt: number;
    updatedAt: number;

    /** Human label, unique across projects (duplicate names are rejected at creation). */
    name: Str256;
    description: string | null;
    /**
     * Free-form labels, parsed from a comma-separated `--tags` flag. Individual tags
     * therefore hold no commas; the db layer stores them comma-joined.
     */
    tags: string[];

    /** The home folder of the project, or `null` for a project with no folder. At most one project has a given folder. */
    anchorId: AnchorId | null;
};
