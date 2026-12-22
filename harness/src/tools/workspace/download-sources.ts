/** The sources of the downloaded files among the project files that a tool shows. */

import { describeSource } from "../../downloads/source.js";
import { unwrapOrThrow } from "../../lib/result.js";
import type { Querier } from "../../state/db.js";
import { readDownloadSources } from "../../state/downloads.js";
import type { IndexRootFileKey } from "../../state/index-root-files.js";
import type { ReadTarget } from "../../workspace/read-access.js";

/** The staged file at a path below `target`, or `undefined` when the target is not a project file. */
export function projectFileOf(target: ReadTarget | undefined, name?: string): IndexRootFileKey | undefined {
    if (target?.root.kind !== "index_root") return undefined;
    return { indexRootId: target.root.indexRootId, path: [target.relative, name].filter((part) => part !== undefined && part !== "").join("/") };
}

/** The source of each given file that a download gave, by its position. */
export async function downloadSourcesOf(pool: Querier, files: readonly (IndexRootFileKey | undefined)[]): Promise<readonly (string | undefined)[]> {
    const keyOf = (file: IndexRootFileKey): string => `${file.indexRootId}/${file.path}`;
    const downloads = unwrapOrThrow(
        await readDownloadSources(
            pool,
            files.filter((file) => file !== undefined),
        ),
    );
    const sources = new Map(downloads.map((download) => [keyOf(download), describeSource(download.source)]));
    return files.map((file) => (file === undefined ? undefined : sources.get(keyOf(file))));
}
