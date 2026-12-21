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

/** What decides where the downloads of a project go, and whether their files can be copied. */
export type ProjectDownloads = {
    /** The folder that a person set, as a canonical absolute path, or `null` for the default folder. */
    downloadDir: string | null;
    /** The answer of the person about a copy of the files of the project folder and of the download folder, or `null` with no answer. */
    copyAnswer: boolean | null;
    /** The home folder of the project, or `null` for a project with no folder. */
    homeAnchorId: AnchorId | null;
};
