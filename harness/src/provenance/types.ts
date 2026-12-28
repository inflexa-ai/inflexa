/**
 * Unified provenance types for tracking artifact lineage.
 *
 * Each output artifact gets a ProvenanceRecord that captures:
 *   - What produced it (file tool write or sandbox command)
 *   - What inputs it consumed (lineage chain)
 *   - What script generated it (if any)
 */

import { z } from "zod";

import { DownloadSourceSchema } from "../downloads/source.js";
import { AnsweredBySchema } from "./answered-by.js";

// ── Producer ────────────────────────────────────────────────────────

/** A setting value of a template render: a scalar, or a list of strings. */
const TemplateSettingValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);

/**
 * The facts of one template render: which template, from which release, with which settings. The write of the
 * rendered script carries them, thus the script version that the render wrote names its template.
 */
export const TemplateRenderSchema = z.object({
    /** The template id with its version, for example `tpl-deseq2-two-group@1.0.0` or `custom/my-de@1`. */
    template: z.string(),
    label: z.string(),
    method: z.object({ id: z.string(), label: z.string() }).optional(),
    /** The snapshot digest of the release that served the render. Absent for a template source with no releases. */
    snapshot: z.string().optional(),
    /** Each setting that the script reads, with its value, where the value came from (the plan, a default, the agent), and the 1-based lines of the script that carry it. */
    settings: z.array(z.object({ name: z.string(), value: TemplateSettingValueSchema.optional(), source: z.string(), lines: z.array(z.number()).optional() })),
    /** Each plan value that the agent changed, with the reason. */
    overrides: z.array(z.object({ slot: z.string(), reason: z.string() })),
    /** How the installed packages matched the pins of the template. Absent when the template pins no environment. */
    environmentMatch: z.string().optional(),
});
export type TemplateRender = z.infer<typeof TemplateRenderSchema>;

/**
 * File tool write (write_file, edit_file, run_template). Carries the loop's tool-call
 * `invocationId` — replay-stable, and the identity the bridge mixes into the
 * deterministic call-activity QName — instead of a wall-clock timestamp,
 * which would be re-minted on every durable replay.
 */
export const FileToolProducerSchema = z.object({
    type: z.literal("file_tool"),
    tool: z.string(),
    invocationId: z.string(),
    by: AnsweredBySchema,
    /** Present on the write of a rendered template script. */
    template: TemplateRenderSchema.optional(),
});

/** Sandbox command execution (execute_command). */
export const CommandProducerSchema = z.object({
    type: z.literal("command"),
    command: z.string(),
    args: z.array(z.string()).optional(),
    exitCode: z.number(),
    durationMs: z.number(),
    timestamp: z.string(),
    by: AnsweredBySchema,
});

export const ProducerSchema = z.discriminatedUnion("type", [FileToolProducerSchema, CommandProducerSchema]);
export type Producer = z.infer<typeof ProducerSchema>;

// ── InputRef ────────────────────────────────────────────────────────

/**
 * What a read file is to the step that read it: an analysis input, a file of the project, an artifact that
 * another step, another run, or another analysis made, or an earlier output of the step itself.
 */
export const InputSourceSchema = z.enum(["input", "project", "artifact", "own"]);
export type InputSource = z.infer<typeof InputSourceSchema>;

/**
 * The hash of a file of the project in each record of the lineage. A download, a read of a step, and a read of a script
 * use it, because an entity of the lineage is a path and a hash.
 */
export function projectFileHash(version: string): string {
    return `version:${version}`;
}

/**
 * The hash of an input whose version nobody knows. It names the step, thus two steps that read one path never seem to have
 * read the same bytes. It is no checksum, and no reader can compare it with one.
 */
export function unknownVersionHash({ runId, stepId }: { readonly runId: string; readonly stepId: string }): string {
    return `unknown:${runId}/${stepId}`;
}

/** A single input reference in a lineage chain. */
export const InputRefSchema = z.object({
    /**
     * The container path of the read: under the mount of the analysis (/{resourceId}/data/inputs/...,
     * /{resourceId}/runs/{runId}/{stepId}/...), or the canonical path of a project file (/project/{sourceId}/...) or of a
     * file of another analysis (/{analysisId}/...).
     */
    path: z.string(),
    /**
     * The identity of the read bytes, with its scheme: `sha256:{hex}`, `version:{version}` for a file of the project, or
     * `unknown:{runId}/{stepId}` for a file whose version nobody knows. The version is the opaque text of the host. Empty
     * until the reconcile sets it.
     */
    hash: z.string(),
    /** Size in bytes, from the stat or the item that gave the identity. Absent until then, and for a file with no known size. */
    size: z.number().optional(),
    source: InputSourceSchema,
    /** Step ID that produced this input (absent for analysis inputs). */
    stepId: z.string().optional(),
    /** Run ID that produced this input (absent for analysis inputs). */
    runId: z.string().optional(),
    /** S3 file identity of an analysis input (source: "input"). */
    fileId: z.string().optional(),
    /** The other analysis that produced an artifact. Absent for each read of the own analysis. */
    analysisId: z.string().optional(),
    /** Where a downloaded file of the project came from. Absent for a file that no download gave. */
    download: DownloadSourceSchema.optional(),
});
export type InputRef = z.infer<typeof InputRefSchema>;

/** The hash of an input that its reader knows, and the size of the file when the reader knows it. */
export type InputContent = { readonly hash: string; readonly size?: number };

// ── ProvenanceRecord ────────────────────────────────────────────────

/** Provenance record for a single output artifact. */
export const ProvenanceRecordSchema = z.object({
    /** Path relative to /artifacts. */
    outputPath: z.string(),
    /** SHA-256 hash of the output. */
    outputHash: z.string(),
    /** Size in bytes. */
    outputSize: z.number(),
    /** How this artifact was produced. */
    producer: ProducerSchema,
    /** Input files consumed to produce this artifact. */
    inputs: z.array(InputRefSchema),
    /** Analysis-relative path of the script that produced this, or null when the command named no script in the analysis. */
    scriptPath: z.string().nullable(),
    /** Workflow step that produced this artifact. */
    stepId: z.string(),
    /** Workflow run ID. */
    runId: z.string(),
});
export type ProvenanceRecord = z.infer<typeof ProvenanceRecordSchema>;
