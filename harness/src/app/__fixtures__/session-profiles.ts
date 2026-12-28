/**
 * Test values of the profiles that a session reads: a result of a source, the rows of the ledgers through their
 * accessors, and a view that holds sources.
 */

import { fileItem, groupItem, overview, profileResult } from "../../contracts/__fixtures__/data-profile.js";
import type { DataProfileResult } from "../../contracts/data-profile.js";
import type { Querier } from "../../state/db.js";
import { claimIndexRootProfile, endIndexRootProfile, type IndexRootProfileEnding } from "../../state/index-root-profiles.js";
import type { ProjectView } from "../../workspace/project-view.js";

/** The result of a source with `fileCount` files, whose words and paths name the source. */
export function sourceProfileResult(indexRootId: string, fileCount: number): DataProfileResult {
    const root = `/project/${indexRootId}`;
    return profileResult(
        [
            groupItem(
                `reads of ${indexRootId}`,
                `${root}/raw/<id>.fastq`,
                { description: `The reads of ${indexRootId}, one file for each sample.`, kind: "reads" },
                { members: fileCount, files: fileCount, formats: [{ format: "fastq", count: fileCount }] },
            ),
            {
                ...fileItem(`${root}/raw/s1.fastq`, { description: `The first sample of ${indexRootId}.`, kind: "reads" }),
                within: `group/reads of ${indexRootId}`,
            },
        ],
        { overview: overview({ summary: `The study of ${indexRootId}.` }), profiledAt: "2026-12-16T10:00:00.000Z" },
    );
}

/** Start the profile of a source: its row is `running` under a live workflow, with the result of an earlier attempt when it has one. */
export async function startSourceProfile(pool: Querier, indexRootId: string, workflowId = `wf-${indexRootId}`): Promise<void> {
    (await claimIndexRootProfile(pool, indexRootId, workflowId))._unsafeUnwrap();
    await pool.query({
        text: `INSERT INTO dbos.workflow_status (workflow_uuid, status, name) VALUES ($1, 'PENDING', 'index-root-profile')
               ON CONFLICT (workflow_uuid) DO UPDATE SET status = EXCLUDED.status`,
        values: [workflowId],
    });
}

/** End the profile that {@link startSourceProfile} started, the way its workflow does: the row, and then the workflow. */
export async function endSourceProfile(pool: Querier, indexRootId: string, workflowId: string, end: IndexRootProfileEnding): Promise<void> {
    expectEnded((await endIndexRootProfile(pool, indexRootId, workflowId, end, `${workflowId}-next`))._unsafeUnwrap().kind);
    await pool.query({ text: "DELETE FROM dbos.workflow_status WHERE workflow_uuid = $1", values: [workflowId] });
}

function expectEnded(kind: string): void {
    if (kind !== "ended") throw new Error(`the end of the profile gave ${kind}`);
}

/** Profile a source to `completed` with `result`, the way the workflow does: claim the row, then settle it. */
export async function completeProfileOfSource(
    pool: Querier,
    indexRootId: string,
    result: DataProfileResult | null,
    workflowId = `wf-${indexRootId}`,
): Promise<void> {
    await startSourceProfile(pool, indexRootId, workflowId);
    await endSourceProfile(pool, indexRootId, workflowId, { status: "completed", result, attempt: null, rewritten: false });
}

/** A view whose project part holds the sources, in the order given, and no other analysis. */
export function viewOfSources(sources: readonly { readonly indexRootId: string; readonly name: string }[]): ProjectView {
    return {
        project: { indexRoots: sources.map((source) => ({ ...source, root: { hostPath: `/sources/${source.indexRootId}` }, protected: false })) },
        output: null,
        outputsProtected: false,
        siblings: [],
    };
}
