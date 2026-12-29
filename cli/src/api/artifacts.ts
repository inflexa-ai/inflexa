// Type-only: erased at compile time, thus a client that imports this file loads no harness code.
import type { ArtifactOwnerKind, ArtifactRole, ArtifactTemplate } from "@inflexa-ai/harness/state/schema.js";

import type { OpenTarget } from "../types/session.ts";
import type { ListEnvelope } from "./common.ts";
import type { FileKind, FolderDataset } from "./fs.ts";

/**
 * The body of `POST {A}/artifacts/resolve`: the semantic references of the openable entries of one card.
 * A `workspace-file` path is relative to the workspace folder of the analysis. A folder reveal sends the
 * folder as a `workspace-file` entry.
 */
export type ResolveArtifactsRequest = {
    entries: OpenTarget[];
    /** Write the echart or svg file of each entry first, thus each path without an `error` is ready to open. */
    materialize: boolean;
};

/**
 * Why an entry is not ready to open:
 *
 * - `unresolved` — the workspace folder of the analysis cannot be located.
 * - `missing` — nothing is on disk at `path`.
 * - `materialize_failed` — the echart or svg file could not be written.
 * - `unavailable` — the entry has nothing to open, or its path leaves the workspace folder.
 */
export type ArtifactError =
    { type: "unresolved" } | { type: "missing"; path: string } | { type: "materialize_failed" } | { type: "unavailable"; reason: string };

/** One entry of a `POST {A}/artifacts/resolve` response, in the order of the request. */
export type ResolvedArtifact = {
    kind: OpenTarget["kind"];
    /** Where the entry is or will be on disk. `null` when the workspace folder cannot be located, or for `unavailable`. */
    path: string | null;
    /** True when the card shows the entry as broken: a missing workspace file, or nothing to open. An echart or svg file is made on open, thus it is never degraded. */
    degraded: boolean;
    /** With `materialize`: why the entry is not ready to open. Absent when `path` is ready. */
    error?: ArtifactError;
    /** With a ready `path`: `open` for a document, else `reveal`, which runs nothing (artifact-open). */
    action?: "open" | "reveal";
    /** With a ready `path`: the pinned folder that a reveal of Linux opens, which no sandbox can replace. */
    folder?: string;
};

/** The body of a `POST {A}/artifacts/resolve` response. */
export type ResolvedArtifacts = {
    entries: ResolvedArtifact[];
};

/** The order of `GET {A}/artifacts`: `path` is path order, and `recent` is the newest first registration. */
export type ArtifactSort = "path" | "recent";

/** One row of the artifact ledger, as `GET {A}/artifacts` gives it. */
export type ArtifactEntry = {
    /** Relative to the workspace folder of the analysis. The `path` query value of this list takes the same form. */
    path: string;
    /**
     * The canonical path of the workspace folder joined with `path`. `GET /api/v1/fs/read?path=` takes this form.
     * `null` when the server cannot locate the workspace folder of the analysis.
     */
    absolutePath: string | null;
    /** Bytes. `null` for a synthesis whose size nobody recorded. */
    size: number | null;
    fileType: string | null;
    /** The kind of the file name of `path`, from the map of the file system routes. `null` for a name that the map does not know. */
    kind: FileKind | null;
    /** The shiki language id of the file name of `path`, from the same map. `text` for a name that the map does not know. */
    language: string;
    /** The facts of an entry that is a folder of many files, and `null` for a file. */
    dataset: FolderDataset | null;
    role: ArtifactRole;
    /** The owner of the file, as the artifact list of Nexus gives it. A file that a session wrote outside a run is owned by its thread or by the analysis. */
    ownerKind: ArtifactOwnerKind;
    runId: string | null;
    stepId: string | null;
    /** The thread of a `thread` owner. `null` for each other row. */
    threadId: string | null;
    /** ISO 8601. The time of the first registration of the path. */
    createdAt: string;
    /**
     * What the agent that made the file wrote about it: the title of its note, else the description, which is a whole
     * sentence or more. `null` when no agent wrote about this one file: the words about a group of files are not here.
     */
    note: string | null;
    /** The template that rendered the file, from any template source: a script that `run_template` wrote. `null` for every other file. */
    template: ArtifactTemplate | null;
    /** The path of the target, in the form of `path`, for a result of a step that is a link. `null` for every other file. */
    linkTarget: string | null;
    /** Whether the file is a result, by the rule of the harness. */
    isResult: boolean;
};

/** The count of the selected rows that share one extension. */
export type ArtifactExtensionCount = {
    /** The extension in lower case, or `null` for the rows whose file name has none. */
    extension: string | null;
    count: number;
};

/**
 * The body of `GET {A}/artifacts`: one page of the ledger. `total` counts the rows that the filters select, and
 * `results` counts the ones of them that are a result.
 * `extensionCounts` counts the same rows by extension, in the order of the extension with the `null` entry
 * last. The counts sum to `total` and do not depend on the page.
 */
export type ArtifactList = ListEnvelope<"artifacts", ArtifactEntry> & { results: number; extensionCounts: ArtifactExtensionCount[] };
