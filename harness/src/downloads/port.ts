import type { ResultAsync } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import type { GateFailure } from "../lib/hooks.js";

/** The download folder of the project of a session. */
export type DownloadFolder = {
    /**
     * The host path of a folder that exists. The harness writes the files of a download into it. It must not be below a
     * writable mount of a sandbox: the landing relies on it, because a script could swap a folder for a link between the
     * check and the move of a file.
     */
    readonly hostPath: string;
    readonly maxFileBytes?: number;
    /** The most bytes that one call can add. */
    readonly maxCallBytes?: number;
};

/** A complete file of a download, at its final path. */
export type CompletedFile = {
    /** The path in the download folder, with `/`. */
    readonly path: string;
    readonly sizeBytes: number;
    /** The SHA-256 of the bytes, as 64 lowercase hex digits. */
    readonly sha256: string;
};

/**
 * Where an agent reads a completed file, or why no agent can read it.
 *
 * - `placed`: `version` is the version that `HostFiles` gives for the file, thus the lineage names a download and each
 *   later read of its file as one entity.
 * - `left_out`: a rule of the host leaves the file out, thus a new download changes nothing.
 * - `failed`: the host did not publish the file, and a new download can.
 */
export type CompletedPlace =
    | { readonly kind: "placed"; readonly indexRootId: string; readonly path: string; readonly version: string }
    | { readonly kind: "left_out" | "failed"; readonly reason: string };

/** The download folder of a project, which the host gives, and the notice that files are complete. The host makes them files of the project. */
export type ProjectDownloads = {
    readonly folderOf: (session: AgentSession) => ResultAsync<DownloadFolder, GateFailure>;
    /**
     * One place for each file, in the order of `files`. `folder` is the value that `folderOf` gave to the call, because the
     * setting of the project can change during a download. The files are staged with the given hash when the promise settles.
     */
    readonly filesComplete: (
        session: AgentSession,
        folder: DownloadFolder,
        files: readonly CompletedFile[],
    ) => ResultAsync<readonly CompletedPlace[], GateFailure>;
};

/** The downloads of an embedder: its port, and the hosts and the limits that it changes. */
export type ProjectDownloadOptions = {
    readonly port: ProjectDownloads;
    /** Hosts added to the known hosts, which a download asks nothing for. A host matches an entry when it is the entry or a subdomain of it. */
    readonly knownHosts?: readonly string[];
    readonly githubLimits?: Partial<{ readonly maxBytes: number; readonly maxFiles: number; readonly maxFileBytes: number }>;
};
