/**
 * `scan_inputs` tool — re-run the deterministic input scan over a subtree.
 *
 * The data-profile body runs the scan once before the agent loop and injects the
 * manifest into the briefing, because the scan is always needed and its result does
 * not depend on agent judgement. This tool is the other half: an agent that disagrees
 * with the observed shapes, or wants a directory the injected manifest summarised, can
 * get the evidence to group differently.
 *
 * Dependency-bearing factory. The walk, the shape observation, and each header readout
 * but the HDF5 family and PDF run in-process over the workspace read seam; those reach
 * into the sandbox (see `input-scan/enrich.ts`).
 */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { enrichShapes } from "../../input-scan/enrich.js";
import { renderInputScanManifest, scanInputTree } from "../../input-scan/scan.js";

import type { BoundLease } from "../../sandbox/leases.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { PROJECT_ROOT } from "../../workspace/read-access.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";

/** The path without its leading and trailing slashes. */
function stripEdgeSlashes(value: string): string {
    let start = 0;
    let end = value.length;
    while (start < end && value.charAt(start) === "/") start++;
    while (end > start && value.charAt(end - 1) === "/") end--;
    return value.slice(start, end);
}

/** The directory of a scan: a path of the project files stays absolute, and each other path is relative to the own tree. */
function scanRootOf(path: string): string {
    const relative = stripEdgeSlashes(path);
    return path.startsWith(`${PROJECT_ROOT}/`) ? `/${relative}` : relative;
}

export type ScanInputsDeps = {
    readonly workspaceFs: WorkspaceFilesystem;
    readonly analysisId: string;
    /** Omit to skip the sandbox readouts; each other readout runs regardless. */
    readonly lease?: BoundLease;
};

type ScanInputsOutput = {
    readonly path: string;
    readonly fileCount: number;
    readonly shapeCount: number;
    /** The rendered manifest — bounded whatever the subtree's size. */
    readonly manifest: string;
};

const ScanInputsInputSchema = z.object({
    path: z.string().min(1).describe("Directory to scan: the `/project/...` path of a folder of the project, or a path relative to the analysis root."),
});

export function createScanInputsTool(deps: ScanInputsDeps): Tool<z.infer<typeof ScanInputsInputSchema>, ScanInputsOutput> {
    return defineTool({
        id: "scan_inputs",
        concurrent: true,
        ownStep: true,
        inline: true,
        description:
            "Scan a directory of input files and report what is OBSERVABLE about it: per-format counts, " +
            "the shapes its filenames form (sets of files whose names differ only at marked positions), " +
            "the distinct values each varying position takes, how those positions co-occur, value overlap " +
            "between shapes, and the files that share structure with nothing else. " +
            "A folder whose files are one dataset (a Zarr store, a 10x matrix, a DICOM series) counts as one entry with the path of the folder. " +
            "It also reads the header of one member file for each shape (magic bytes, a preamble, a header row, or a container index). " +
            "Each header reads on the host, except an HDF5-family container or a PDF, which needs a sandbox: with none held, its readout says so. " +
            "Deterministic — no model — and the manifest it returns is bounded, so it costs the same context on three files as on three thousand. " +
            "The walk stops at a ceiling of files; a manifest marked INCOMPLETE describes part of the subtree, so scan a narrower path. " +
            "Your briefing already carries a scan of the whole input tree; call this to look at a subtree more closely, " +
            "or to check a grouping you are unsure about. " +
            "It reports observations only: which files are one KIND of data, and what a varying position MEANS, are yours to decide.",
        inputSchema: ScanInputsInputSchema,
        view: {
            input: (input) => input,
            result: (_input, result) => result,
            error: true,
        },
        describeCall: ({ path }) => path,
        execute: async ({ path }, ctx): Promise<Result<ScanInputsOutput, ToolError>> => {
            const scan = await scanInputTree({
                session: ctx.session,
                fs: deps.workspaceFs,
                root: scanRootOf(path),
                signal: ctx.signal,
            });

            const shapes = await enrichShapes({
                shapes: scan.manifest.shapes,
                session: ctx.session,
                fs: deps.workspaceFs,
                lease: deps.lease,
                mountRoot: `/${deps.analysisId}`,
                emit: ctx.emit,
                signal: ctx.signal,
            });

            const manifest = { ...scan.manifest, shapes };
            return ok({
                path: manifest.root,
                fileCount: manifest.fileCount,
                shapeCount: manifest.shapes.length,
                manifest: renderInputScanManifest(manifest),
            });
        },
    });
}
