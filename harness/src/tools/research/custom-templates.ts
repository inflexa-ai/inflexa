import { ok, type Result } from "neverthrow";
import { z } from "zod";

import {
    formatCustomTemplateRef,
    isCustomTemplateRef,
    parseCustomTemplateRef,
    templateNotSharedMessage,
    type CustomTemplateSummary,
    type TemplateCatalog,
} from "../../catalog/templates.js";
import { countTokens } from "../../memory/count-tokens.js";
import { stepTemplateOf } from "../../schemas/workflow-state.js";
import type { PlannerPlan } from "../../schemas/plan-schemas.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";

export const FIND_TEMPLATE_TOOL_ID = "find_template";

export const CUSTOM_TEMPLATE_INDEX_TOKEN_BUDGET = 2_000;

const DEFAULT_FIND_LIMIT = 15;
const MAX_FIND_LIMIT = 50;

export function formatTemplateIndex(templates: readonly CustomTemplateSummary[]): string {
    const lines = [
        "## Custom Templates",
        "",
        'These user-defined templates can be assigned to a template step (`kind: "template"`, `template: "custom/<id>@<version>"`).',
        "When a custom template and a vetted knowledge template both cover a step, choose the one that best fits the user's request and copy the template's declared `packages` onto the step.",
        "",
    ];
    for (const template of templates) {
        const ref = formatCustomTemplateRef(template.id, template.version);
        const tags: string[] = [];
        if (template.realizes.length > 0) tags.push(`realizes: ${template.realizes.join(", ")}`);
        if (template.packages.length > 0) tags.push(`packages: ${template.packages.join(", ")}`);
        const suffix = tags.length > 0 ? ` [${tags.join("; ")}]` : "";
        lines.push(`- \`${ref}\` (${template.language}): ${template.description}${suffix}`);
    }
    return lines.join("\n");
}

const LARGE_CATALOG_NOTICE =
    "## Custom Templates\n\nCustom templates are available in this workspace; call `find_template` by knowledge method id (`M-dddd`) or text query before drafting template steps.";

const FindTemplateInputSchema = z.object({
    method_id: z.string().min(1).optional().describe("Exact knowledge method catalog id (`M-dddd`) to match against template `realizes`."),
    query: z.string().min(1).optional().describe("Free-text search over template id, label, description, notes, and packages."),
    limit: z.number().int().min(1).max(MAX_FIND_LIMIT).optional().describe(`Maximum number of matches to return (default ${DEFAULT_FIND_LIMIT}).`),
});

type FindTemplateMatch = {
    readonly ref: string;
    readonly id: string;
    readonly version: number;
    readonly label: string;
    readonly description: string;
    readonly language: "R" | "python";
    readonly realizes: readonly string[];
    readonly packages: readonly string[];
};

type FindTemplateOutput = {
    readonly matches: readonly FindTemplateMatch[];
    readonly total: number;
};

function matchesQuery(template: CustomTemplateSummary, query: string): boolean {
    const tokens = query
        .toLowerCase()
        .replaceAll("\t", " ")
        .replaceAll("\n", " ")
        .split(" ")
        .filter((token) => token.length > 0);
    if (tokens.length === 0) return true;
    const haystack = [template.id, template.label, template.description, template.notes ?? "", ...template.realizes, ...template.packages]
        .join(" ")
        .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
}

export function createFindTemplateTool(catalog: TemplateCatalog): Tool<z.infer<typeof FindTemplateInputSchema>, FindTemplateOutput> {
    return defineTool({
        id: FIND_TEMPLATE_TOOL_ID,
        description:
            "Search the custom template catalog by exact knowledge method id (`M-dddd`) or free-text query. " +
            "Returns matching template refs (`custom/<id>@<version>`), descriptions, realized methods, and declared packages.",
        inputSchema: FindTemplateInputSchema,
        view: "none",
        describeCall: (input) => input.method_id ?? input.query ?? "all",
        describeResult: (_input, result) => `${result.matches.length} matches`,
        execute: async ({ method_id, query, limit }): Promise<Result<FindTemplateOutput, ToolError>> => {
            const all = await catalog.list();
            const filtered = all.filter((template) => {
                if (method_id !== undefined && !template.realizes.includes(method_id)) return false;
                if (query !== undefined && !matchesQuery(template, query)) return false;
                return true;
            });
            const cap = limit ?? DEFAULT_FIND_LIMIT;
            const matches: FindTemplateMatch[] = filtered.slice(0, cap).map((template) => ({
                ref: formatCustomTemplateRef(template.id, template.version),
                id: template.id,
                version: template.version,
                label: template.label,
                description: template.description,
                language: template.language,
                realizes: template.realizes,
                packages: template.packages,
            }));
            return ok({ matches, total: filtered.length });
        },
    });
}

export type TemplateDiscovery = {
    readonly promptSection?: string;
    readonly tool?: Tool;
};

export async function buildTemplateDiscovery(
    catalog: TemplateCatalog | undefined,
    tokenBudget = CUSTOM_TEMPLATE_INDEX_TOKEN_BUDGET,
): Promise<TemplateDiscovery> {
    if (catalog === undefined) return {};
    const templates = await catalog.list();
    if (templates.length === 0) return {};
    const index = formatTemplateIndex(templates);
    if (countTokens(index) <= tokenBudget) {
        return { promptSection: index };
    }
    return { promptSection: LARGE_CATALOG_NOTICE, tool: createFindTemplateTool(catalog) };
}

export type CustomTemplateValidationIssue = {
    readonly path: string;
    readonly code: "semantic";
    readonly message: string;
};

export async function validateCustomTemplates(plan: PlannerPlan, catalog: TemplateCatalog | undefined): Promise<CustomTemplateValidationIssue[]> {
    const issues: CustomTemplateValidationIssue[] = [];
    for (const [index, step] of plan.steps.entries()) {
        const ref = stepTemplateOf(step);
        if (ref === undefined || !isCustomTemplateRef(ref)) continue;
        const path = `plan.steps.${index}.template`;
        const parsed = parseCustomTemplateRef(ref);
        if (parsed === undefined) {
            issues.push({
                path,
                code: "semantic",
                message: `Custom template "${ref}" must use the versioned form custom/<id>@<n> (for example custom/my-de@1).`,
            });
            continue;
        }
        if (catalog === undefined) {
            issues.push({
                path,
                code: "semantic",
                message: `Custom template "${ref}" cannot be used because no custom template catalog is configured.`,
            });
            continue;
        }
        const found = await catalog.get(parsed.id, parsed.version);
        if (found !== undefined && "kind" in found) {
            issues.push({ path, code: "semantic", message: templateNotSharedMessage(found) });
            continue;
        }
        if (found === undefined) {
            issues.push({
                path,
                code: "semantic",
                message: `Custom template "${ref}" does not exist or is an unresolved draft. Name a valid custom template version from the catalog, or make the step open.`,
            });
        }
    }
    return issues;
}

export async function pinCustomTemplates(plan: PlannerPlan, catalog: TemplateCatalog | undefined): Promise<void> {
    const pin = catalog?.pin;
    if (pin === undefined) return;
    const seen = new Set<string>();
    for (const step of plan.steps) {
        const ref = stepTemplateOf(step);
        if (ref === undefined || !isCustomTemplateRef(ref) || seen.has(ref)) continue;
        seen.add(ref);
        const parsed = parseCustomTemplateRef(ref);
        if (parsed !== undefined) {
            await pin(parsed.id, parsed.version);
        }
    }
}
