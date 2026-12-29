/**
 * The project of every eval: the analysis `analysis-001`, one source of staged files, and one other analysis. The
 * layout is the one of the project boundary: the files of a source are at `/project/{sourceId}/...`, and the
 * output of another analysis is at `/{analysisId}/...`.
 */

import { InspectDataProfileInputSchema, serveIndexRoots, type InspectDataProfileOutput } from "@inflexa-ai/harness/tools/research/inspect-data-profile.js";
import type { ProfiledIndexRoot } from "@inflexa-ai/harness/app/session-profiles.js";
import type { DataProfileItem, DataProfileResult } from "@inflexa-ai/harness/contracts/data-profile.js";
import type { FileKind } from "@inflexa-ai/harness/contracts/file-notes.js";
import type { Scope } from "@inflexa-ai/harness/auth/types.js";
import type { ProjectIndexRoot, ProjectSibling, ProjectView } from "@inflexa-ai/harness/workspace/project-view.js";
import { renderProjectMap } from "@inflexa-ai/harness/workspace/project-map.js";

export const ANALYSIS_ID = "analysis-001";
export const PROJECT_ID = "project-001";

/** The index root that holds the data of the cases. */
export const SOURCE_ID = "src-cohort";
export const SOURCE_NAME = "Cohort data";

export const analysisScope: Scope = { kind: "analysis", analysisId: ANALYSIS_ID, projectId: PROJECT_ID };
/** The scope of a profile of the index root of the cases. */
export const sourceScope: Scope = { kind: "index_root", indexRootId: SOURCE_ID };

/** The view of the eval session. `hostPath` is the root of the index root on the host, which only a sandbox trial reads. */
export function evalProjectView(
    hostPath = "/eval/index-roots/src-cohort",
    siblings: readonly ProjectSibling[] = [],
    otherIndexRoots: readonly Pick<ProjectIndexRoot, "indexRootId" | "name">[] = [],
): ProjectView {
    const indexRoot: ProjectIndexRoot = { indexRootId: SOURCE_ID, name: SOURCE_NAME, root: { hostPath }, protected: false };
    const others = otherIndexRoots.map((other) => ({ ...other, root: { hostPath: `/eval/index-roots/${other.indexRootId}` }, protected: false }));
    return { project: { indexRoots: [indexRoot, ...others] }, output: null, outputsProtected: false, siblings };
}

/** The project map of the first message of a chat turn. The default view has no other analysis. */
export function evalProjectMap(view: ProjectView = evalProjectView()): string {
    return renderProjectMap(view);
}

/** What a case states about its study: the words of the profiler, with no fact of the host. */
export type StudyProfile = {
    readonly summary: string;
    /** `null`: nothing in the data names the organism. */
    readonly organism: { readonly scientificName: string; readonly taxonId: string; readonly source: "metadata"; readonly confidence: "high" } | null;
    readonly files: readonly StudyFile[];
};

export type StudyFile = {
    readonly path: string;
    readonly description: string;
    readonly kind: FileKind;
    /** The format that the scan detects. */
    readonly format: string;
    readonly watchOut?: string;
    /** The whole text, for an agent that reads the file with no disk. The profile does not hold it. */
    readonly text?: string;
};

export const HUMAN = { scientificName: "Homo sapiens", taxonId: "9606", source: "metadata", confidence: "high" } as const;

/** The path of a {@link StudyFile} from the path that an agent reads. */
export const inSource = (path: string): string => path.replace(`/project/${SOURCE_ID}/`, "");

/** The stored profile of a study. */
export function storedProfile({ summary, organism, files }: StudyProfile, indexRootId = SOURCE_ID): DataProfileResult {
    const items = files.map(({ path, description, kind, format, watchOut }): DataProfileItem => {
        const pattern = `/project/${indexRootId}/${path}`;
        return {
            id: pattern,
            target: { kind: "file", path: pattern, fileKey: null },
            facts: { pattern, members: 1, files: 1, bytes: 1_000, formats: [{ format: format.toLowerCase(), count: 1 }], slots: [], companions: null, header: null },
            note: { description, kind, ...(watchOut === undefined ? {} : { watchOut }) },
            within: null,
        };
    });
    return {
        overview: { summary, organism: organism === null ? null : { ...organism }, varies: [] },
        items,
        partition: {
            scannedFiles: files.length,
            keptFiles: files.length,
            unclassifiedFiles: 0,
            quarantine: { count: 0, totalBytes: 0, reasons: [], sample: [] },
            contested: { files: 0, sample: [] },
            scanTruncated: false,
        },
        inputSignature: { count: files.length, digest: "eval" },
        profiledAt: "2026-10-27T08:00:00.000Z",
    };
}

/** The completed profile row of an index root, as the session of the run reads it. The default is the index root of the cases. */
export function profiledSourceOf(study: StudyProfile, indexRoot: Pick<ProjectIndexRoot, "indexRootId" | "name"> = { indexRootId: SOURCE_ID, name: SOURCE_NAME }): ProfiledIndexRoot {
    const result = storedProfile(study, indexRoot.indexRootId);
    return {
        indexRootId: indexRoot.indexRootId,
        name: indexRoot.name,
        status: "completed",
        error: null,
        startedAt: result.profiledAt,
        completedAt: result.profiledAt,
        hasResult: true,
        result,
        withheld: null,
        withheldItems: new Map(),
        fileCount: result.partition.keptFiles,
    };
}

/** The profiles that the session of a run reads when the one index root of the cases holds `study`. */
export function sourceProfiles(study: StudyProfile): ProfiledIndexRoot[] {
    return [profiledSourceOf(study)];
}

/** `inspect_data_profile` over the profile of `study`, or over a project with no profile. The harness makes the answer. */
export function profileTool(study: StudyProfile | null): (input: unknown) => { readonly ok: InspectDataProfileOutput } {
    return profilesTool(study === null ? [] : sourceProfiles(study));
}

/** `inspect_data_profile` over the profiles of the index roots of a project. */
export function profilesTool(indexRoots: readonly ProfiledIndexRoot[]): (input: unknown) => { readonly ok: InspectDataProfileOutput } {
    return (raw) => {
        const input = InspectDataProfileInputSchema.parse(raw);
        // The real tool reads only the rows of the index root that the call names (`readSessionProfiles`).
        const profiles = indexRoots.filter(({ indexRootId }) => input.indexRootId === undefined || indexRootId === input.indexRootId);
        return { ok: serveIndexRoots(profiles, input) };
    };
}
