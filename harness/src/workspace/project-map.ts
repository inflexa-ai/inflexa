/**
 * The project map: what an agent of an analysis can read beyond its own tree, by path and by name. It rides in a
 * message (a context record of a turn, the briefing of a step), never in a system prompt, because it changes with the
 * project.
 */

import type { Logger } from "../lib/logger.js";
import { MAX_MOUNTED_INDEX_ROOTS } from "../sandbox/mount-plan.js";
import { cleanDisplayName, MAX_LISTED_SIBLINGS, resolveProjectViewOf, type ProjectView, type ResolveProjectView, type ViewSession } from "./project-view.js";
import { PROJECT_ROOT } from "./read-access.js";

/** The map of a checked view of a session of an analysis. */
export function renderProjectMap(view: ProjectView): string {
    const lines = ["[Project Map]"];
    const { indexRoots } = view.project;
    if (indexRoots.length > 0) {
        lines.push(`Project files, read-only, under ${PROJECT_ROOT}. The input files and the downloaded references are below the folder of each source:`);
        for (const indexRoot of indexRoots.slice(0, MAX_MOUNTED_INDEX_ROOTS))
            lines.push(`- ${PROJECT_ROOT}/${indexRoot.indexRootId} ${JSON.stringify(cleanDisplayName(indexRoot.name))}`);
        const unmounted = indexRoots.length - MAX_MOUNTED_INDEX_ROOTS;
        if (unmounted > 0)
            lines.push(`${unmounted} more index roots of the project are not mounted in a sandbox. The read tools reach them under ${PROJECT_ROOT}.`);
    }
    if (view.siblings.length > 0) {
        lines.push("Other analyses of the project, read-only. Their files are the work of another analysis:");
        for (const sibling of view.siblings) lines.push(`- /${sibling.analysisId} ${JSON.stringify(cleanDisplayName(sibling.name))}`);
    }
    if (view.siblings.length >= MAX_LISTED_SIBLINGS) lines.push("More analyses of the project are readable: workspace_search and the read tools reach them.");
    if (lines.length === 1) lines.push("This analysis reads no project file and no other analysis.");
    return lines.join("\n");
}

/**
 * The map of a session of an analysis, or `undefined` for a session of an index root, which gets no map, and when the
 * port fails. A turn then keeps the last map that it stored, and each read still asks the port.
 */
export async function readProjectMap(resolve: ResolveProjectView, session: ViewSession, logger: Logger): Promise<string | undefined> {
    if (session.scope.kind !== "analysis") return undefined;
    const view = await resolveProjectViewOf(resolve, session, undefined, logger);
    if (view.isErr()) {
        logger.named("project-map").warn("the view of the session could not be resolved for the project map", { failure: view.error.kind });
        return undefined;
    }
    return renderProjectMap(view.value);
}
