/** Where the paths of a set of file keys start: below a source (an index root of the harness), or below the workspace of an analysis. */
export type FileKeyOwner = { readonly kind: "index_root"; readonly id: string } | { readonly kind: "analysis"; readonly id: string };

/** The key of one file that got a region. */
export type FileKeyRow = {
    readonly createdAt: number;
    readonly updatedAt: number;
    /** Unique in its owner. It never changes. */
    readonly key: string;
    /** Below the source as in the records of its staged files, or below the workspace of the analysis. */
    readonly path: string;
    /** The inode and the birth time of the file, or `null` when no look saw them at {@link path}. */
    readonly identity: string | null;
    /** Epoch milliseconds, or `null` while the file is at its path. */
    readonly goneAt: number | null;
    readonly owner: FileKeyOwner;
};

/** What a write says of one key: where its file is, its identity, and whether the file is there. */
export type FileKeyFact = {
    readonly key: string;
    readonly path: string;
    readonly identity: string | null;
    readonly isLive: boolean;
};
