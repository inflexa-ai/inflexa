import {
    isCustomTemplateRef,
    parseCustomTemplateRef,
    templateNotSharedMessage,
    type CustomTemplateVersion,
    type TemplateCatalog,
} from "../../catalog/templates.js";
import type { KnowledgeRejected, RenderResponse, TemplateSource } from "./client.js";
import { renderAllSlots } from "./local-slots.js";

export function renderCustomTemplate(template: CustomTemplateVersion, slots: Readonly<Record<string, unknown>>): RenderResponse | KnowledgeRejected {
    const rendered = renderAllSlots({ language: template.language, parameters: template.contract.parameters }, template.script, slots);
    if (!rendered.ok) {
        return {
            match: "rejected",
            message: "one or more slot values are not valid for this template",
            issues: rendered.issues.map((issue) => ({
                slot: issue.slot,
                reason: issue.reason,
                permitted: issue.permitted ? [...issue.permitted] : undefined,
            })),
        };
    }
    const methodId = template.realizes[0];
    const files = Object.entries(template.files)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, content]) => ({ path, content }));
    return {
        ok: true,
        template: {
            id: template.id,
            version: String(template.version),
            label: template.label,
            method: methodId === undefined ? undefined : { id: methodId, label: methodId },
            language: template.language,
        },
        script: rendered.script,
        files: files.length > 0 ? files : undefined,
        slots: rendered.slots.map((slot) => ({
            name: slot.name,
            value: typeof slot.value === "string" || typeof slot.value === "number" || typeof slot.value === "boolean" ? slot.value : [...slot.value],
            source: slot.source,
            adaptable: slot.adaptable,
            lines: [...slot.lines],
        })),
        outputs: template.contract.outputs,
    };
}

export type TemplateRouterOpts = {
    readonly knowledge?: TemplateSource;
    readonly custom?: TemplateCatalog;
};

export function createTemplateRouter(opts: TemplateRouterOpts): TemplateSource | undefined {
    const { knowledge, custom } = opts;
    if (knowledge === undefined && custom === undefined) return undefined;

    const resolveCustom = async (
        ref: string,
    ): Promise<{ readonly ok: true; readonly template: CustomTemplateVersion } | { readonly ok: false; readonly refusal: KnowledgeRejected }> => {
        const parsed = parseCustomTemplateRef(ref);
        if (parsed === undefined) {
            return {
                ok: false,
                refusal: {
                    match: "rejected",
                    message: `Invalid custom template reference "${ref}". Expected custom/<id>@<version>.`,
                    issues: [{ field: "template", message: `Invalid custom template reference "${ref}".` }],
                },
            };
        }
        const template = await custom?.get(parsed.id, parsed.version);
        if (template === undefined) {
            return {
                ok: false,
                refusal: {
                    match: "rejected",
                    message: `Custom template "${ref}" was not found.`,
                    issues: [{ field: "template", message: `Custom template "${ref}" was not found.` }],
                },
            };
        }
        if ("kind" in template) {
            const message = templateNotSharedMessage(template);
            return { ok: false, refusal: { match: "rejected", message, issues: [{ field: "template", message }] } };
        }
        return { ok: true, template };
    };

    return {
        contract: async (ref) => {
            if (isCustomTemplateRef(ref)) {
                if (custom === undefined) {
                    return { match: "unavailable", reason: "no custom template catalog is configured" };
                }
                const resolved = await resolveCustom(ref);
                return resolved.ok ? resolved.template.contract : resolved.refusal;
            }
            if (knowledge === undefined) {
                return { match: "unavailable", reason: "no knowledge client is configured" };
            }
            return knowledge.contract(ref);
        },
        render: async (ref, slots, farm, options) => {
            if (isCustomTemplateRef(ref)) {
                if (custom === undefined) {
                    return { match: "unavailable", reason: "no custom template catalog is configured" };
                }
                const resolved = await resolveCustom(ref);
                if (!resolved.ok) return resolved.refusal;
                return renderCustomTemplate(resolved.template, slots);
            }
            if (knowledge === undefined) {
                return { match: "unavailable", reason: "no knowledge client is configured" };
            }
            return knowledge.render(ref, slots, farm, options);
        },
    };
}
