/** Values of a stored profile, each complete, thus a test states only what it is about. */

import type { DataProfileFacts, DataProfileItem, DataProfileOverview, DataProfilePartition, DataProfileResult } from "../data-profile.js";
import type { FileNote } from "../file-notes.js";

export function facts(pattern: string, over: Partial<DataProfileFacts> = {}): DataProfileFacts {
    return { pattern, members: 1, files: 1, bytes: 100, formats: [{ format: "csv", count: 1 }], slots: [], companions: null, header: null, ...over };
}

export function fileItem(path: string, note: FileNote | null, over: Partial<DataProfileFacts> = {}): DataProfileItem {
    return { id: path, target: { kind: "file", path, fileKey: null }, facts: facts(path, over), note, within: null };
}

export function groupItem(name: string, pattern: string, note: FileNote | null, over: Partial<DataProfileFacts> = {}): DataProfileItem {
    return {
        id: `group/${name}`,
        target: { kind: "group", name, members: [{ kind: "template", template: pattern }] },
        facts: facts(pattern, { members: 40, files: 40, formats: [{ format: "vcf", count: 40 }], ...over }),
        note,
        within: null,
    };
}

export function overview(over: Partial<DataProfileOverview> = {}): DataProfileOverview {
    return {
        summary: "RNA-seq of 40 patients.",
        organism: { scientificName: "Homo sapiens", taxonId: "9606", source: "metadata", confidence: "high" },
        varies: [],
        ...over,
    };
}

export function partitionOf(items: readonly DataProfileItem[], over: Partial<DataProfilePartition> = {}): DataProfilePartition {
    const keptFiles = items.reduce((sum, item) => sum + (item.within === null ? item.facts.files : 0), 0);
    return {
        scannedFiles: keptFiles,
        keptFiles,
        unclassifiedFiles: 0,
        quarantine: { count: 0, totalBytes: 0, reasons: [], sample: [] },
        contested: { files: 0, sample: [] },
        scanTruncated: false,
        ...over,
    };
}

export function profileResult(items: DataProfileItem[], over: Partial<DataProfileResult> = {}): DataProfileResult {
    return {
        overview: overview(),
        items,
        partition: partitionOf(items),
        inputSignature: { count: items.length, digest: "digest" },
        profiledAt: "2026-12-22T08:00:00.000Z",
        ...over,
    };
}
