/**
 * Test values of the profiles that a session reads: a result of a source, the rows of the ledgers through their
 * accessors, and a view that holds sources.
 */

import type { DataProfileResult } from "../../contracts/data-profile.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { completeDataProfile, tryStartDataProfile } from "../../state/data-profile.js";
import type { Querier } from "../../state/db.js";
import { claimIndexRootProfile, completeIndexRootProfile } from "../../state/index-root-profiles.js";
import type { ProjectView } from "../../workspace/project-view.js";

/** A groups-era result of a source with `fileCount` files, whose words and paths name the source. */
export function sourceProfileResult(indexRootId: string, fileCount: number): DataProfileResult {
    return {
        summary: `The reads of ${indexRootId}.`,
        profiledAt: "2026-12-16T10:00:00.000Z",
        domain: "transcriptomics",
        subtype: `subtype-of-${indexRootId}`,
        groups: [
            {
                id: `${indexRootId}-reads`,
                name: `reads of ${indexRootId}`,
                memberRepresents: "one sample",
                description: `The reads of ${indexRootId}, one member per sample.`,
                role: "data",
                category: "reads",
                count: fileCount,
                fileCount,
                totalBytes: fileCount * 10,
                displayPattern: `/project/${indexRootId}/raw/<id>.fastq`,
                formats: [{ format: "fastq", count: fileCount }],
                memberAnnotations: [{ path: "raw/s1.fastq", note: `The first sample of ${indexRootId}.` }],
            },
        ],
        partition: {
            scannedFiles: fileCount,
            keptFiles: fileCount,
            keptMembers: fileCount,
            groups: 1,
            unclassifiedMembers: 0,
            unclassifiedFiles: 0,
            quarantine: { count: 0, totalBytes: 0, reasons: [], sample: [] },
        },
    };
}

/** Start the profile of a source: its row is `running`, with the result of an earlier attempt when it has one. */
export async function startSourceProfile(pool: Querier, indexRootId: string, workflowId = `wf-${indexRootId}`): Promise<void> {
    (await claimIndexRootProfile(pool, indexRootId, workflowId))._unsafeUnwrap();
}

/** Profile a source to `completed` with `result`, the way the workflow does: claim the row, then settle it. */
export async function completeProfileOfSource(
    pool: Querier,
    indexRootId: string,
    result: DataProfileResult | null,
    workflowId = `wf-${indexRootId}`,
): Promise<void> {
    await startSourceProfile(pool, indexRootId, workflowId);
    (await completeIndexRootProfile(pool, indexRootId, workflowId, result))._unsafeUnwrap();
}

/** A view whose project part holds the sources, in the order given, and no other analysis. */
export function viewOfSources(sources: readonly { readonly indexRootId: string; readonly name: string }[]): ProjectView {
    return {
        project: { indexRoots: sources.map((source) => ({ ...source, root: { hostPath: `/sources/${source.indexRootId}` } })) },
        siblings: [],
    };
}

/** Profile an analysis to `completed` with `result`, the way the workflow does: seed the row, claim it, then settle it. */
export async function completeProfileOfAnalysis(pool: Querier, analysisId: string, result: DataProfileResult): Promise<void> {
    (await upsertAnalysis(pool, analysisId, null, 1))._unsafeUnwrap();
    (await tryStartDataProfile(pool, analysisId))._unsafeUnwrap();
    (await completeDataProfile(pool, analysisId, result))._unsafeUnwrap();
}
