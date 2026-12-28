/**
 * The notes of a step on its output files: a follow-up request of the step agent's
 * conversation (`continueLoop`) on the harness `ChatProvider`.
 *
 * The continuation extends the prefix that the task cached, so each signed
 * thinking block of the task must stay valid across the extension.
 *
 * The request lists the files by their names: equal files on one line, thus 40 plots cost one line and one note. The
 * agent describes what a later step or a person will open. A file with no note keeps its facts, which the harness takes
 * from the file, and a failed request gives no note.
 *
 * `Session` is taken explicitly (see the harness-durable-runtime spec) — billing is a compile-time
 * obligation on every provider call.
 */

import type { AgentSession } from "../auth/types.js";
import { continueLoop, type LoopOptions, type LoopStep } from "../loop/run-loop.js";
import { recordedInputOf } from "../loop/tool-adapter.js";
import { READ_TOOL_OUTPUT_TOOL_ID, type ToolOutputStore } from "../loop/tool-output.js";
import type { AgentDefinition, LoopMessage } from "../loop/types.js";
import type { ChatProvider } from "../providers/types.js";
import type { FileNote } from "../contracts/file-notes.js";
import { detectSets } from "../input-scan/detect-sets.js";
import { detectFormat, extensionChain } from "../input-scan/formats.js";
import { buildSetMenu } from "../input-scan/menu.js";
import { contentOf } from "../input-scan/scan.js";
import type { ScannedFile } from "../input-scan/types.js";
import { notedTargetOf, resolveTargets } from "../notes/note-targets.js";
import { SubmitFileMetadataInputSchema, type SubmitFileMetadataInput } from "../schemas/file-metadata.js";
import { renderFileKinds } from "../schemas/file-notes.js";
import { SUBMIT_FILE_METADATA_TOOL_ID, SubmitOutcomeSchema, type FileMetadataCell, type OutputScan } from "../tools/sandbox/submit-file-metadata.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";

/** One output of a step: a file, or a folder that is one dataset. The path is the one that the step agent uses. */
export type OutputFile = Pick<ScannedFile, "path" | "size" | "dataset">;

export type GenerateFileMetadataOptions = {
    /** Operational logging seam; omitted falls back to no-op. */
    readonly logger?: Logger;
    /** LLM usage-accounting seam for the continuation; omitted falls back to the no-op recorder. */
    readonly usageRecorder?: UsageRecorder;
    /** The store of the task, thus the loop of the continuation keeps its texts where the read tool of the agent reads them. */
    readonly toolOutputStore?: ToolOutputStore;
    /** See `LoopOptions`. */
    readonly askedModel?: string;
    readonly recordModels?: LoopOptions["recordModels"];
    /** The provider of the task, thus each request extends the prefix that the task cached. */
    readonly provider: ChatProvider;
    readonly session: AgentSession;
    readonly files: readonly OutputFile[];
    readonly resourceId: string;
    /** The step agent: the continuation sends its system prompt and its declared tools. */
    readonly agent: AgentDefinition;
    /** The cell of the `submit_file_metadata` tool of `agent`: it holds the files of the request. */
    readonly cell: FileMetadataCell;
    /**
     * The transcript of the task that the follow-up request extends, to
     * ground each note in why the step produced the file.
     */
    readonly transcript: readonly LoopMessage[];
    readonly signal?: AbortSignal;
};

/** A note of a step with the files that it speaks for. */
export type OutputNote = {
    readonly target:
        /** The item at the one path of `paths`: a file, or a folder that the harness knows as one dataset. */
        | { readonly kind: "item" }
        /** Files with one note. A folder that the agent calls a dataset, and that no metadata proves, is one too. */
        | { readonly kind: "group"; readonly id: string; readonly name: string; readonly pattern: string };
    readonly paths: readonly string[];
    readonly note: FileNote;
};

export type FileMetadataResult = {
    readonly notes: readonly OutputNote[];
    /** The continuation's new messages: the request, then its replies. Empty when no continuation ran. */
    readonly messages: readonly LoopMessage[];
};

const NO_NOTES: FileMetadataResult = { notes: [], messages: [] };

const DESCRIBER_AGENT_ID = "file-metadata-describer";

/** Request cap: one submission plus a few correction rounds. */
const DESCRIBER_MAX_REQUESTS = 8;

/** Tool ids the continuation's mask allows; each must be a tool the step agent already declares. */
const DESCRIBER_TOOLS = [SUBMIT_FILE_METADATA_TOOL_ID, "read_file", "grep", READ_TOOL_OUTPUT_TOOL_ID];

/** The single files that the request lists before the rest is a count. The agent can still name one that it knows. */
const MAX_LISTED_FILES = 100;

/** The outputs of a step, grouped by their names with the set detection of the profile. */
export function scanOutputs(files: readonly OutputFile[]): OutputScan {
    const scanned = files.map(({ path, size, dataset }): ScannedFile => {
        if (dataset !== undefined) return { path, dataset, size, extensions: [], format: dataset.kind };
        const extensions = extensionChain(path.slice(path.lastIndexOf("/") + 1));
        return { path, size, extensions, ...detectFormat({ extensions, prefix: null }) };
    });
    const detected = detectSets(scanned);
    return { detected, menu: buildSetMenu(detected) };
}

function renderOutputs({ detected, menu }: OutputScan): string {
    const sets = menu.sets.map((set) => {
        const slots = set.slots.map((slot) => `${slot.id}: ${slot.sampleValues.slice(0, 4).join(", ")}${slot.distinctValues > 4 ? ", …" : ""}`);
        return `- set ${set.id}: ${set.memberCount} files \`${set.pathTemplate}\` (${slots.join("; ")})`;
    });
    const listed = detected.leftoverMembers
        .slice(0, MAX_LISTED_FILES)
        .map((file) => `- \`${file.path}\`${file.dataset === undefined ? "" : `: ${contentOf(file)}`}`);
    const more = menu.unlisted.members + Math.max(0, detected.leftoverMembers.length - MAX_LISTED_FILES);
    return [...sets, ...listed, ...(more > 0 ? [`- and ${more} more files, which you can name by their paths`] : [])].join("\n");
}

function describerRequest(outputs: OutputScan): string {
    return `Your work on this step has ended. Now write notes on its output files with submit_file_metadata.

Describe what a later step or a person will open: the results, the data objects, and the figures. An intermediate file,
a log, or a script needs a note only when someone must open it.

- Give equal files one note, as a group of their set. Do not write one note for each of them.
- The description says in one or two sentences what one item is and what is in it, for example what each row is, what
  the values are, and which groups were compared. A search finds the file by these words.
- For a data object (an \`.h5ad\`, an \`.rds\`), name what it holds: the matrix and its state, the annotations, the results.
- \`watchOut\` is only for something that can lead a reader to an error, for example a model that did not converge.
- The harness adds the size, the format, and the columns. Do not state them.
- When you do not know what a file holds, read it with read_file. Do not guess.

The kinds:

${renderFileKinds()}

The output files:

${renderOutputs(outputs)}`;
}

/** The notes of the last accepted submission. */
function submittedNotes(steps: readonly LoopStep[], { detected, menu }: OutputScan): OutputNote[] {
    const accepted = steps.flatMap((step) =>
        step.calls.flatMap((call): SubmitFileMetadataInput[] => {
            if (call.toolName !== SUBMIT_FILE_METADATA_TOOL_ID || call.output?.outcome !== "ok") return [];
            const input = recordedInputOf(SubmitFileMetadataInputSchema, call.input);
            const outcome = SubmitOutcomeSchema.safeParse(call.output.value);
            return input !== undefined && outcome.success && outcome.data.accepted ? [input] : [];
        }),
    );
    const chosen = accepted.at(-1);
    if (chosen === undefined) return [];
    const { targets } = resolveTargets(chosen.notes.map(notedTargetOf), detected, menu, { final: false, leftOut: new Set() });
    return targets.flatMap(({ id, target, note, members, pattern }): OutputNote[] => {
        if (note === null) return [];
        const paths = members.flatMap(({ file }) => [file.path, ...file.companions.map((companion) => companion.path)]);
        switch (target.kind) {
            case "file":
                return [{ target: { kind: "item" }, paths: [target.path], note }];
            case "dataset": {
                if (members.some(({ file }) => file.dataset !== undefined && file.path === target.path))
                    return [{ target: { kind: "item" }, paths: [target.path], note }];
                const { title, ...words } = note;
                return [{ target: { kind: "group", id, name: title ?? target.path, pattern }, paths, note: words }];
            }
            case "group":
                return [{ target: { kind: "group", id, name: target.name, pattern }, paths, note }];
            default: {
                const unhandled: never = target;
                throw new Error(`unhandled target: ${JSON.stringify(unhandled)}`);
            }
        }
    });
}

/** Ask the step agent for its notes on the output files. A failed request gives no note, and it never throws. */
export async function generateFileMetadata(opts: GenerateFileMetadataOptions): Promise<FileMetadataResult> {
    const logger = (opts.logger ?? createNoopLogger()).named("artifact-metadata").with({ resourceId: opts.resourceId });
    if (opts.files.length === 0) return NO_NOTES;

    // The mask can let only a declared tool run, and an embedder whose agent
    // factory gives no cell to the agent declares no output tool.
    if (!opts.agent.tools.some((tool) => tool.id === SUBMIT_FILE_METADATA_TOOL_ID)) {
        logger.warn("the step agent declares no submit_file_metadata, thus no output file gets a note", {
            agentId: opts.agent.id,
            fileCount: opts.files.length,
        });
        return NO_NOTES;
    }

    const outputs = scanOutputs(opts.files);
    opts.cell.expect(outputs);
    try {
        const continued = await continueLoop(
            opts.agent,
            opts.transcript,
            {
                text: describerRequest(outputs),
                mask: { allow: DESCRIBER_TOOLS },
                maxRequests: DESCRIBER_MAX_REQUESTS,
                accountingAgentId: DESCRIBER_AGENT_ID,
            },
            opts.session,
            {
                provider: opts.provider,
                signal: opts.signal ?? new AbortController().signal,
                emit: () => {},
                usageRecorder: opts.usageRecorder,
                toolOutputStore: opts.toolOutputStore,
                askedModel: opts.askedModel,
                recordModels: opts.recordModels,
            },
        );
        const notes = submittedNotes(continued.steps, outputs);
        if (notes.length === 0) logger.warn("the step agent gave no note on its output files", { fileCount: opts.files.length });
        return { notes, messages: continued.messages };
    } catch (err) {
        logger.warn("the request for the notes on the output files failed", logger.errorFields(err));
        return NO_NOTES;
    }
}
