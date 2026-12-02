import { load } from "js-yaml";
import { z } from "zod";

import type { TemplateContract, TemplateParameter } from "../tools/knowledge/client.js";
import { validateLocalSlot } from "../tools/knowledge/local-slots.js";
import { METHOD_ID_RE, TEMPLATE_ID_RE, type CustomTemplateVersion } from "./templates.js";

export const SUPPORTED_SLOT_TYPES = ["string", "integer", "number", "boolean", "string_list", "formula"] as const;
export type SupportedSlotType = (typeof SUPPORTED_SLOT_TYPES)[number];

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- slot markers in template scripts follow the {{name}} grammar of local-slots.ts.
const SLOT_MARKER_RE = /\{\{([a-z][a-z0-9_]*)\}\}/g;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a slot name is a lowercase identifier matching SLOT_MARKER_RE.
const SLOT_NAME_RE = /^[a-z][a-z0-9_]*$/;

const ScalarSchema = z.union([z.string(), z.number(), z.boolean()]);
const SlotValueSchema = z.union([ScalarSchema, z.array(z.string())]);

const RawParameterSchema = z.looseObject({
    name: z.string().min(1),
    type: z.string().optional(),
    description: z.string().optional(),
    adaptable: z.boolean().optional(),
    local: z.boolean().optional(),
    required: z.boolean().optional(),
    default: SlotValueSchema.nullish().optional(),
    default_source: z.string().optional(),
    enum: z.array(z.string()).optional(),
    pattern: z.string().optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
});

const RawInputOutputSchema = z.looseObject({
    name: z.string().min(1),
    path: z.string().min(1),
    description: z.string().optional(),
});

const RawSettingBindingSchema = z.looseObject({
    setting: z.string().min(1),
    value: z.union([ScalarSchema, z.array(ScalarSchema)]),
    slot: z.string().min(1),
    slot_value: ScalarSchema,
});

const RawSettingByConstructionSchema = z.looseObject({
    setting: z.string().min(1),
    value: z.union([ScalarSchema, z.array(ScalarSchema)]),
});

const RawTemplateFrontmatterSchema = z.looseObject({
    name: z.string().min(1).optional(),
    id: z.string().min(1).optional(),
    label: z.string().min(1).optional(),
    description: z.string().min(1).optional(),
    language: z.string().min(1).optional(),
    entrypoint: z.string().min(1).optional(),
    realizes: z.array(z.string()).optional(),
    packages: z.array(z.string()).optional(),
    parameters: z.array(RawParameterSchema).optional(),
    inputs: z.array(RawInputOutputSchema).optional(),
    outputs: z.array(RawInputOutputSchema).optional(),
    setting_bindings: z.array(RawSettingBindingSchema).optional(),
    settings_by_construction: z.array(RawSettingByConstructionSchema).optional(),
});

export type TemplateGap = {
    readonly reason: string;
    readonly reference?: string;
    readonly message: string;
};

export type ParsedTemplateMarkdown = {
    readonly frontmatter: z.infer<typeof RawTemplateFrontmatterSchema> | undefined;
    readonly body: string;
    readonly title: string | undefined;
    readonly gaps: readonly TemplateGap[];
};

function firstHeading(body: string): string | undefined {
    for (const line of body.split("\n")) {
        if (line.startsWith("# ")) {
            const title = line.slice(2).trim();
            return title.length > 0 ? title : undefined;
        }
    }
    return undefined;
}

export function extractTemplateMarkers(script: string): string[] {
    const names = new Set<string>();
    for (const match of script.matchAll(SLOT_MARKER_RE)) {
        const name = match[1];
        if (name !== undefined) names.add(name);
    }
    return [...names];
}

export function inferLanguageFromFilename(filename: string | undefined): "R" | "python" | undefined {
    if (filename === undefined) return undefined;
    const lower = filename.toLowerCase();
    if (lower.endsWith(".r")) return "R";
    if (lower.endsWith(".py")) return "python";
    return undefined;
}

function normalizeLanguage(raw: string | undefined): "R" | "python" | undefined {
    if (raw === undefined) return undefined;
    const lower = raw.trim().toLowerCase();
    if (lower === "r") return "R";
    if (lower === "python" || lower === "py") return "python";
    return undefined;
}

export function parseTemplateMarkdown(text: string): ParsedTemplateMarkdown {
    const normalized = text.replaceAll("\r\n", "\n");
    if (!normalized.startsWith("---\n")) {
        return {
            frontmatter: undefined,
            body: normalized.trim(),
            title: firstHeading(normalized),
            gaps: [{ reason: "no_frontmatter", message: "TEMPLATE.md must start with YAML frontmatter between --- delimiters." }],
        };
    }
    const end = normalized.indexOf("\n---", 3);
    if (end === -1) {
        return {
            frontmatter: undefined,
            body: normalized.trim(),
            title: firstHeading(normalized),
            gaps: [{ reason: "no_frontmatter", message: "TEMPLATE.md frontmatter is missing its closing --- delimiter." }],
        };
    }
    let raw: unknown;
    try {
        raw = load(normalized.slice(4, end));
    } catch {
        return {
            frontmatter: undefined,
            body: normalized.slice(end + 4).trim(),
            title: firstHeading(normalized.slice(end + 4)),
            gaps: [{ reason: "invalid_yaml", message: "TEMPLATE.md frontmatter is not valid YAML." }],
        };
    }
    const body = normalized.slice(end + 4).trim();
    const title = firstHeading(body);
    const parsed = RawTemplateFrontmatterSchema.safeParse(raw);
    if (!parsed.success) {
        return {
            frontmatter: undefined,
            body,
            title,
            gaps: parsed.error.issues.map((issue) => ({
                reason: "invalid_frontmatter",
                reference: issue.path.join(".") || undefined,
                message: `Invalid frontmatter${issue.path.length > 0 ? ` at ${issue.path.join(".")}` : ""}: ${issue.message}.`,
            })),
        };
    }
    return { frontmatter: parsed.data, body, title, gaps: [] };
}

export type BuildCustomTemplateInput = {
    readonly expectedId?: string;
    readonly version: number;
    readonly templateMarkdown: string;
    readonly files: Readonly<Record<string, string>>;
};

export type BuildCustomTemplateResult =
    | { readonly ok: true; readonly template: CustomTemplateVersion }
    | {
          readonly ok: false;
          readonly id: string | undefined;
          readonly label: string | undefined;
          readonly description: string | undefined;
          readonly language: "R" | "python" | undefined;
          readonly realizes: readonly string[];
          readonly packages: readonly string[];
          readonly entrypoint: string | undefined;
          readonly notes: string | undefined;
          readonly gaps: readonly TemplateGap[];
      };

function resolveEntrypoint(
    declared: string | undefined,
    files: Readonly<Record<string, string>>,
    gaps: TemplateGap[],
): { readonly entrypoint: string | undefined; readonly script: string | undefined } {
    if (declared !== undefined) {
        const script = files[declared];
        if (script === undefined) {
            gaps.push({
                reason: "missing_entrypoint",
                reference: declared,
                message: `Declared entrypoint "${declared}" does not exist in the template folder.`,
            });
            return { entrypoint: declared, script: undefined };
        }
        return { entrypoint: declared, script };
    }
    const scriptCandidates = Object.keys(files)
        .filter((path) => !path.includes("/") && inferLanguageFromFilename(path) !== undefined)
        .sort();
    if (scriptCandidates.length === 1) {
        const only = scriptCandidates[0];
        if (only !== undefined) return { entrypoint: only, script: files[only] };
    }
    const defaultEntry = ["script.R", "script.r", "script.py", "main.R", "main.r", "main.py", "run.R", "run.r", "run.py"].find((name) =>
        scriptCandidates.includes(name),
    );
    if (defaultEntry !== undefined) return { entrypoint: defaultEntry, script: files[defaultEntry] };
    if (scriptCandidates.length === 0) {
        gaps.push({ reason: "missing_entrypoint", message: "No R or Python entrypoint script found in the template folder." });
    } else {
        gaps.push({
            reason: "ambiguous_entrypoint",
            message: `Multiple root scripts found (${scriptCandidates.join(", ")}); set \`entrypoint\` in TEMPLATE.md frontmatter.`,
        });
    }
    return { entrypoint: undefined, script: undefined };
}

export function buildCustomTemplateVersion(input: BuildCustomTemplateInput): BuildCustomTemplateResult {
    const parsed = parseTemplateMarkdown(input.templateMarkdown);
    const gaps: TemplateGap[] = [...parsed.gaps];
    const fm = parsed.frontmatter;
    const rawId = fm?.name ?? fm?.id;
    const id = rawId?.trim();
    const description = fm?.description?.trim();
    const realizes = fm?.realizes ?? [];
    const packages = fm?.packages ?? [];
    const notes = parsed.body.length > 0 ? parsed.body : undefined;

    const { entrypoint, script } = resolveEntrypoint(fm?.entrypoint, input.files, gaps);
    const declaredLanguage = normalizeLanguage(fm?.language);
    if (fm?.language !== undefined && declaredLanguage === undefined) {
        gaps.push({ reason: "invalid_language", reference: fm.language, message: `Unsupported language "${fm.language}". Use "R" or "python".` });
    }
    const language = declaredLanguage ?? inferLanguageFromFilename(entrypoint);
    if (fm !== undefined && language === undefined) {
        gaps.push({ reason: "missing_language", message: 'Set `language` to "R" or "python" or use a .R or .py entrypoint.' });
    }

    if (fm !== undefined) {
        if (!id) {
            gaps.push({ reason: "missing_name", message: "TEMPLATE.md frontmatter must declare `name`." });
        } else {
            if (!TEMPLATE_ID_RE.test(id)) {
                gaps.push({
                    reason: "invalid_id",
                    reference: id,
                    message: `Template id "${id}" must use lowercase letters, digits, and hyphens and start with a letter or digit.`,
                });
            }
            if (input.expectedId !== undefined && id !== input.expectedId) {
                gaps.push({
                    reason: "id_mismatch",
                    reference: id,
                    message: `Frontmatter name "${id}" does not match folder name "${input.expectedId}".`,
                });
            }
        }
        if (!description) {
            gaps.push({ reason: "missing_description", message: "TEMPLATE.md frontmatter must declare a one-line `description`." });
        }
        if (fm.parameters === undefined) {
            gaps.push({ reason: "missing_parameters", message: "TEMPLATE.md frontmatter must declare `parameters` (use `[]` when the script has no slots)." });
        }
    }

    for (const methodId of realizes) {
        if (!METHOD_ID_RE.test(methodId)) {
            gaps.push({ reason: "invalid_method_id", reference: methodId, message: `Method id "${methodId}" in \`realizes\` must match M-dddd.` });
        }
    }

    const parameters: TemplateParameter[] = [];
    const seenParams = new Set<string>();
    for (const rawParam of fm?.parameters ?? []) {
        if (!SLOT_NAME_RE.test(rawParam.name)) {
            gaps.push({
                reason: "invalid_parameter_name",
                reference: rawParam.name,
                message: `Parameter "${rawParam.name}" must start with a lowercase letter and contain only lowercase letters, digits, and underscores.`,
            });
        }
        if (seenParams.has(rawParam.name)) {
            gaps.push({ reason: "duplicate_parameter", reference: rawParam.name, message: `Parameter "${rawParam.name}" is declared more than once.` });
            continue;
        }
        seenParams.add(rawParam.name);
        const type = rawParam.type ?? "string";
        if (!SUPPORTED_SLOT_TYPES.some((candidate) => candidate === type)) {
            gaps.push({
                reason: "invalid_parameter_type",
                reference: rawParam.name,
                message: `Parameter "${rawParam.name}" has unsupported type "${type}". Use one of: ${SUPPORTED_SLOT_TYPES.join(", ")}.`,
            });
            continue;
        }
        const adaptable = rawParam.adaptable ?? true;
        const defaultValue = rawParam.default ?? undefined;
        const param: TemplateParameter = {
            name: rawParam.name,
            type,
            description: rawParam.description ?? "",
            adaptable,
            local: rawParam.local,
            required: rawParam.required,
            default: defaultValue,
            default_source: rawParam.default_source,
            enum: rawParam.enum,
            pattern: rawParam.pattern,
            minimum: rawParam.minimum,
            maximum: rawParam.maximum,
        };
        if (!adaptable && defaultValue === undefined) {
            gaps.push({
                reason: "pinned_without_default",
                reference: rawParam.name,
                message: `Pinned parameter "${rawParam.name}" (adaptable: false) must define a \`default\` value.`,
            });
        }
        if (defaultValue !== undefined) {
            const issue = validateLocalSlot(param, defaultValue);
            if (issue !== undefined) {
                gaps.push({
                    reason: "invalid_parameter_default",
                    reference: rawParam.name,
                    message: `Default value of parameter "${rawParam.name}" is invalid: ${issue.reason}.`,
                });
            }
        }
        parameters.push(param);
    }

    if (script !== undefined && fm?.parameters !== undefined) {
        for (const marker of extractTemplateMarkers(script)) {
            if (!seenParams.has(marker)) {
                gaps.push({
                    reason: "undeclared_slot",
                    reference: marker,
                    message: `Script uses \`{{${marker}}}\` which is not declared in \`parameters\`.`,
                });
            }
        }
    }

    const label = fm?.label?.trim() ?? parsed.title ?? id;

    if (gaps.length > 0 || !id || !description || !language || entrypoint === undefined || script === undefined) {
        return {
            ok: false,
            id,
            label,
            description,
            language,
            realizes,
            packages,
            entrypoint,
            notes,
            gaps,
        };
    }

    const companionFiles: Record<string, string> = {};
    for (const [path, content] of Object.entries(input.files)) {
        if (path === entrypoint || path === "TEMPLATE.md") continue;
        companionFiles[path] = content;
    }

    const contract: TemplateContract = {
        id,
        version: String(input.version),
        label: label ?? id,
        method: realizes[0],
        language,
        parameters,
        setting_bindings: fm?.setting_bindings,
        settings_by_construction: fm?.settings_by_construction,
        inputs: fm?.inputs,
        outputs: fm?.outputs ?? [],
        notes,
    };

    return {
        ok: true,
        template: {
            id,
            version: input.version,
            label: label ?? id,
            description,
            language,
            realizes,
            packages,
            notes,
            contract,
            entrypoint,
            script,
            files: companionFiles,
        },
    };
}
