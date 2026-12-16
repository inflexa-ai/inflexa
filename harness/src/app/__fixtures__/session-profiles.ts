/**
 * Test values of the profiles that a session reads: a result of a source, the rows of the ledgers through their
 * accessors, and a view that holds sources.
 */

import type { DataProfileResult } from "../../contracts/data-profile.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { completeDataProfile, tryStartDataProfile } from "../../state/data-profile.js";
import type { Querier } from "../../state/db.js";
import { claimSourceProfile, completeSourceProfile } from "../../state/source-profiles.js";
import type { ProjectView } from "../../workspace/project-view.js";

/** A groups-era result of a source with `fileCount` files, whose words and paths name the source. */
export function sourceProfileResult(sourceId: string, fileCount: number): DataProfileResult {
    return {
        summary: `The reads of ${sourceId}.`,
        profiledAt: "2026-12-16T10:00:00.000Z",
        domain: "transcriptomics",
        subtype: `subtype-of-${sourceId}`,
        groups: [
            {
                id: `${sourceId}-reads`,
                name: `reads of ${sourceId}`,
                memberRepresents: "one sample",
                description: `The reads of ${sourceId}, one member per sample.`,
                role: "data",
                category: "reads",
                count: fileCount,
                fileCount,
                totalBytes: fileCount * 10,
                displayPattern: `/project/${sourceId}/raw/<id>.fastq`,
                formats: [{ format: "fastq", count: fileCount }],
                memberAnnotations: [{ path: "raw/s1.fastq", note: `The first sample of ${sourceId}.` }],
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
export async function startSourceProfile(pool: Querier, sourceId: string, workflowId = `wf-${sourceId}`): Promise<void> {
    (await claimSourceProfile(pool, sourceId, workflowId))._unsafeUnwrap();
}

/** Profile a source to `completed` with `result`, the way the workflow does: claim the row, then settle it. */
export async function completeProfileOfSource(pool: Querier, sourceId: string, result: DataProfileResult | null, workflowId = `wf-${sourceId}`): Promise<void> {
    await startSourceProfile(pool, sourceId, workflowId);
    (await completeSourceProfile(pool, sourceId, workflowId, result))._unsafeUnwrap();
}

/** A view whose project part holds the sources, in the order given, and no other analysis. */
export function viewOfSources(sources: readonly { readonly sourceId: string; readonly name: string }[]): ProjectView {
    return {
        project: { sources: sources.map((source) => ({ ...source, root: { hostPath: `/sources/${source.sourceId}` } })) },
        siblings: [],
        readable: { kind: "only", analysisIds: [] },
    };
}

/** Profile an analysis to `completed` with `result`, the way the workflow does: seed the row, claim it, then settle it. */
export async function completeProfileOfAnalysis(pool: Querier, analysisId: string, result: DataProfileResult): Promise<void> {
    (await upsertAnalysis(pool, analysisId, null, 1))._unsafeUnwrap();
    (await tryStartDataProfile(pool, analysisId))._unsafeUnwrap();
    (await completeDataProfile(pool, analysisId, result))._unsafeUnwrap();
}
