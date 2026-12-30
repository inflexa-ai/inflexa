/** The downloads that gave the project files that a tool shows. */

import { describeSource } from "../../downloads/source.js";
import { unwrapOrThrow } from "../../lib/result.js";
import type { Querier } from "../../state/db.js";
import { readDownloadSources, type DownloadedFile, type ProjectFile } from "../../state/downloads.js";
import type { ReadTarget } from "../../workspace/read-access.js";

type VersionedProjectFile = ProjectFile & { readonly version: string };

/** The project file at `target` with its version, or `undefined` when the target is not a project file. */
export function projectFileOf(target: ReadTarget, version: string): VersionedProjectFile | undefined {
    return target.root.kind === "index_root" ? { indexRootId: target.root.indexRootId, path: target.relative, version } : undefined;
}

/** The download of each given file that a download gave and that did not change after it, by its position. */
export async function downloadsOf(pool: Querier, files: readonly (VersionedProjectFile | undefined)[]): Promise<readonly (DownloadedFile | undefined)[]> {
    const keyOf = (file: ProjectFile): string => `${file.indexRootId}/${file.path}`;
    const downloads = unwrapOrThrow(
        await readDownloadSources(
            pool,
            files.filter((file) => file !== undefined),
        ),
    );
    const downloadOf = new Map(downloads.map((download) => [keyOf(download), download]));
    return files.map((file) => {
        const download = file === undefined ? undefined : downloadOf.get(keyOf(file));
        return download?.version === file?.version ? download : undefined;
    });
}

/** The source and stored reason of a downloaded project file, as a tool shows them. */
export type DownloadFact = { readonly source: string; readonly reason?: string };

/** The source and stored reason of each file of {@link downloadsOf}, as a tool shows them. */
export async function downloadFactsOf(pool: Querier, files: readonly (VersionedProjectFile | undefined)[]): Promise<readonly (DownloadFact | undefined)[]> {
    return (await downloadsOf(pool, files)).map((download) =>
        download === undefined ? undefined : { source: describeSource(download.source), reason: download.reason ?? undefined },
    );
}
