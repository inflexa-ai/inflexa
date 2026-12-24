// The wire types of the search of the files of a project.

import type { FileKind } from "@inflexa-ai/harness/contracts/file-notes.js";

/** Whose file a hit is. `indexRoot` is the Local files of the project. */
export type FileSearchOwner = { kind: "analysis"; analysisId: string; name: string } | { kind: "indexRoot"; indexRootId: string; name: string };

/** One word of the text, and where it is. */
export type FileSearchMatch = {
    word: string;
    place: "name" | "path" | "column" | "note";
    text: string;
    /** `text.slice(start, start + length)` is the part to mark. Both 0: the position is not known. */
    start: number;
    length: number;
};

/** A file, a group of files, or a dimension of the project. `owner`, `type`, and `entry` name one hit. */
export type FileSearchHit = {
    owner: FileSearchOwner;
    type: "output" | "output-group" | "summary" | "synthesis" | "project-file" | "project-file-group" | "dimension";
    /** The path below the root of the owner, or the key of a group or a dimension. */
    entry: string;
    /** The title of the own note. */
    title: string | null;
    /** The description, `""` for none. */
    words: string;
    descriptionOf: "item" | "group" | "none";
    /** One for each word of the text. */
    why: FileSearchMatch[];
    /** ISO 8601. `null` for a group and a dimension. */
    fileTime: string | null;
    kind: FileKind | null;
    format: string | null;
    sizeBytes: number | null;
    facts: { kind: "group"; name: string; pattern: string; files: number } | { kind: "dimension"; name: string } | null;
    runId: string | null;
    stepId: string | null;
    threadId: string | null;
    /** The absolute path for `GET /api/v1/fs/read`. `null` for a group, a dimension, and a file whose place is not known now. */
    path: string | null;
};

/** An index root whose files the search did not have. */
export type UnreadFiles = { indexRootId: string; name: string; reason: "not_indexed" | "indexing" | "failed" };

/** An index root whose host permits no extract. The search found its files by name and path only. */
export type NamesOnlyFiles = { indexRootId: string; name: string };

/** The answer of `GET /api/v1/projects/:projectId/files/search`. `nextCursor` is `null` on the last page. */
export type FileSearchPage = { hits: FileSearchHit[]; unread: UnreadFiles[]; namesOnly: NamesOnlyFiles[]; nextCursor: string | null };
