/** The files of a step, with each folder of its output that is one dataset as one entry (project-items spec). */

import { createHash } from "node:crypto";

import { findDatasets, type FolderDatasetKind } from "../input-scan/datasets.js";
import { allWithConcurrency } from "../lib/async-utils.js";
import type { ArtifactManifestEntry } from "../schemas/artifact-manifest.js";
import { openBelow } from "../workspace/confined-open.js";
import { STEP_WORK_DIR } from "../workspace/paths.js";

/** `path` is relative to the step directory, as the path of a manifest entry is. */
export type StepEntry =
    | { readonly kind: "file"; readonly path: string; readonly file: ArtifactManifestEntry }
    | { readonly kind: "dataset"; readonly path: string; readonly dataset: FolderDatasetKind; readonly members: readonly ArtifactManifestEntry[] };

/** The folder whose subfolders can be datasets. It is none itself, because it holds each output of the step. */
const OUTPUT_DIR = `${STEP_WORK_DIR}/output`;

const PROBE_READS = 16;

/** The first bytes of a file of the step, or `undefined` for a file that did not read. */
async function firstBytes(stepDir: string, path: string, length: number): Promise<Buffer | undefined> {
    const read = await openBelow(stepDir, path, "file", async ({ handle, stats }) => {
        const buffer = Buffer.alloc(Math.min(length, stats.size));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return buffer.subarray(0, bytesRead);
    });
    return read.match(
        (outcome) => (outcome.kind === "ok" ? outcome.value : undefined),
        () => undefined,
    );
}

/** The entries of a manifest: its files in their order, then its datasets. Only the metadata of a candidate is read. */
export async function stepEntries(stepDir: string, manifest: readonly ArtifactManifestEntry[]): Promise<StepEntry[]> {
    const outputs = manifest.filter((file) => file.path.startsWith(`${OUTPUT_DIR}/`));
    const { datasets } = await findDatasets({ root: OUTPUT_DIR, files: outputs }, (files, length) =>
        allWithConcurrency(
            files.map((file) => () => firstBytes(stepDir, file.path, length)),
            PROBE_READS,
        ),
    );
    const members = new Set(datasets.flatMap((dataset) => dataset.members));
    return [
        ...manifest.filter((file) => !members.has(file)).map((file): StepEntry => ({ kind: "file", path: file.path, file })),
        ...datasets.map((dataset): StepEntry => ({ kind: "dataset", path: dataset.path, dataset: dataset.kind, members: dataset.members })),
    ];
}

export function sizeOf(members: readonly ArtifactManifestEntry[]): number {
    return members.reduce((sum, { size }) => sum + size, 0);
}

/** A digest over the path and the hash of each member. It names no bytes of one file. */
export function hashOf(members: readonly ArtifactManifestEntry[]): string {
    const lines = members.map(({ path, hash }) => JSON.stringify([path, hash])).sort((a, b) => (a < b ? -1 : 1));
    return `sha256:${createHash("sha256").update(lines.join("\n")).digest("hex")}`;
}
