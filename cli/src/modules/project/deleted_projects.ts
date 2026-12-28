import { deleteFileRegionsOfProject } from "@inflexa-ai/harness";
import type { Querier } from "@inflexa-ai/harness/state/db.js";

import { forgetDeletedProject } from "../../db/primary_mutation.ts";
import { listDeletedProjects } from "../../db/primary_query.ts";
import { getLogger } from "../../lib/log.ts";

/** How many deleted projects one read gives. */
const PAGE = 100;

/**
 * Delete the regions of each project that a person deleted. The delete of a project writes its row, thus a delete while
 * Postgres is down is done at the next start. A project that is only absent from SQLite has no row and keeps its regions,
 * because a person can restore an older copy of that file.
 */
export async function clearDeletedProjects(pool: Querier): Promise<void> {
    const log = getLogger("server");
    for (;;) {
        const page = listDeletedProjects(PAGE);
        if (page.isErr()) {
            log.warn({ err: page.error }, "the deleted projects were not read, thus their regions stay until the next delete or start");
            return;
        }
        let failed = false;
        for (const projectId of page.value) {
            const removed = await deleteFileRegionsOfProject(pool, projectId).andThen(() => forgetDeletedProject(projectId));
            if (removed.isErr()) {
                failed = true;
                log.warn({ err: removed.error, projectId }, "the regions of a deleted project stay until the next delete or start");
            }
        }
        if (failed || page.value.length < PAGE) return;
    }
}
