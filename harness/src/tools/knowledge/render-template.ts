/**
 * The test render of a template directory: the import pipeline checks the files, and `renderCustomTemplate` fills
 * the slots. The tool `render_template` reads the directory from the workspace, and a host route can give the files
 * that it read, thus each host renders a template with one function.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { buildCustomTemplateVersion } from "../../catalog/template-files.js";
import type { CustomTemplateVersion } from "../../catalog/templates.js";
import { importRefusalMessage, parseCustomizationItem, type ImportFiles, type ImportGap, type ImportRefusal } from "../../contracts/customization-import.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";
import { recordingReads } from "../lib/call-reads.js";
import { readWorkspaceItem } from "../lib/workspace-item.js";
import { viewCode } from "../tool-view.js";
import type { KnowledgeRejected, RenderResponse } from "./client.js";
import { renderCustomTemplate } from "./template-router.js";

export type TemplateFilesRender =
    /** A broken limit, or a directory with no `TEMPLATE.md`. */
    | { readonly kind: "refused"; readonly refusal: ImportRefusal }
    | { readonly kind: "gaps"; readonly gaps: readonly ImportGap[] }
    /** The template parsed. `render` is the script, or the slot values that the template refuses. */
    | { readonly kind: "rendered"; readonly template: CustomTemplateVersion; readonly render: RenderResponse | KnowledgeRejected };

/** Render the files of a template directory with sample slot values. `version` is the version that the result names. */
export function renderTemplateFiles(files: ImportFiles, slots: Readonly<Record<string, unknown>>, version = 1): TemplateFilesRender {
    const parsed = parseCustomizationItem({ kind: "template", files });
    if (parsed.isErr()) return { kind: "refused", refusal: parsed.error };
    const draft = parsed.value;
    if (draft.gaps.length > 0) return { kind: "gaps", gaps: draft.gaps };
    const templateMarkdown = draft.files["TEMPLATE.md"] ?? "";
    const built = buildCustomTemplateVersion({ version, templateMarkdown, files: draft.files });
    if (!built.ok) return { kind: "gaps", gaps: built.gaps };
    return { kind: "rendered", template: built.template, render: renderCustomTemplate(built.template, slots) };
}

const RenderTemplateInputSchema = z.object({
    path: z.string().min(1).describe("The template directory in the workspace, with its TEMPLATE.md and its entrypoint script."),
    slots: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
        .optional()
        .describe("A sample value for each slot, by the name of its parameter. A slot with no value takes its default."),
});

type RenderTemplateOutput =
    | { readonly status: "refused"; readonly message: string }
    | { readonly status: "gaps"; readonly gaps: readonly ImportGap[] }
    | { readonly status: "rejected"; readonly message: string; readonly issues: KnowledgeRejected["issues"] }
    | {
          readonly status: "rendered";
          readonly language: "R" | "python";
          readonly entrypoint: string;
          readonly script: string;
          /** The companion files of the template, by path. */
          readonly files: readonly string[];
          readonly slots: readonly { readonly name: string; readonly value: unknown; readonly source: string }[];
      };

function outputOf(rendered: TemplateFilesRender): RenderTemplateOutput {
    switch (rendered.kind) {
        case "refused":
            return { status: "refused", message: importRefusalMessage(rendered.refusal) };
        case "gaps":
            return { status: "gaps", gaps: rendered.gaps };
        case "rendered": {
            const { template, render } = rendered;
            if (!("ok" in render)) return { status: "rejected", message: render.message, issues: render.issues };
            return {
                status: "rendered",
                language: template.language,
                entrypoint: template.entrypoint,
                script: render.script,
                files: (render.files ?? []).map((file) => file.path).filter((path) => path !== template.entrypoint && path !== "TEMPLATE.md"),
                slots: render.slots.map((slot) => ({ name: slot.name, value: slot.value, source: slot.source })),
            };
        }
        default: {
            const _exhaustive: never = rendered;
            return _exhaustive;
        }
    }
}

/** `render_template`: the test render of a template directory of the workspace. It reads files only, and it runs nothing. */
export function createRenderTemplateTool(fs: WorkspaceFilesystem): Tool<z.infer<typeof RenderTemplateInputSchema>, RenderTemplateOutput> {
    return defineTool({
        id: "render_template",
        concurrent: true,
        description:
            "Render a custom template directory of the workspace with sample slot values, and run nothing. " +
            "The result is the rendered entrypoint script, or the gaps of the template, or the slot values that the template refuses. " +
            "Render a template before you save it, and read the script for syntax errors.",
        inputSchema: RenderTemplateInputSchema,
        view: {
            input: (input) => input,
            result: (_input, result) => (result.status === "rendered" ? viewCode(result.language === "R" ? "r" : "python", result.script) : result),
            error: true,
        },
        describeCall: (input) => input.path,
        describeResult: (_input, result) => result.status,
        execute: ({ path, slots }, ctx) =>
            recordingReads(async (onRead): Promise<Result<RenderTemplateOutput, ToolError>> => {
                const files = await readWorkspaceItem(fs, ctx.session, "template", path, onRead);
                if (files.isErr()) return err(files.error);
                return ok(outputOf(renderTemplateFiles(files.value, slots ?? {})));
            }),
    });
}
