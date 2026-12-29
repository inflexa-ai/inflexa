// The wire types of the data reader routes. The read and its answers have the contract of `images/data-reader/CONTRACT.md`.

/** The body of `POST /api/v1/reader/grants`. */
export type ReaderGrantRequest = {
    /** The absolute path of a file, or of the folder of a 10x matrix, whose three files the grant then opens. */
    path: string;
    /** The rule for the links of this analysis applies, as for `GET /api/v1/fs/read`. */
    analysisId?: string;
    /** The absolute folder that each file must stay in. */
    within?: string;
    /** The version that the client has open. The answer is 409 when a file has a different one. */
    versionTag?: string;
};

/** A grant for one file, or for the files of one 10x matrix. */
export type ReaderGrant = {
    /** Where to send the reads, a path at the origin of the page. */
    readerUrl: string;
    grant: string;
    /** The version of what the grant opens. The one of a file is equal to the `ETag` of `GET /api/v1/fs/read`. */
    versionTag: string;
    /** The end of the grant, as ISO 8601. */
    expiresAt: string;
};

/** Why the reader cannot run: `details.reason` of a `reader_unavailable`. */
export type ReaderUnavailableReason = "no_engine" | "engine_stopped" | "start_failed";

/** The `details` of a `reader_unavailable`. */
export type ReaderUnavailableDetails = { reason: ReaderUnavailableReason };

/**
 * The step of a start that goes on: the `details` of a `reader_starting`. `bytes` is the size of the whole download, and it is
 * absent while the size is not known.
 */
export type ReaderStartingDetails = { reason: "start" } | { reason: "download"; bytes?: number };

/** The path of the read route, the `readerUrl` of each grant. */
export const READER_READ_PATH = "/api/v1/reader/read";
