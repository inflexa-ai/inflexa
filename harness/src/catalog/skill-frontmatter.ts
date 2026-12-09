/** The frontmatter of a `SKILL.md`. The module reads no disk, thus a browser can parse a skill too. */

import { load } from "js-yaml";
import { z } from "zod";

import type { SkillInfo } from "./types.js";

const SkillFrontmatterSchema = z.looseObject({
    name: z.string().min(1),
    description: z.string().min(1),
    metadata: z
        .looseObject({ category: z.string().min(1).optional().catch(undefined), tags: z.array(z.string()).optional().catch(undefined) })
        .optional()
        .catch(undefined),
});

/** The text of the first `# ` heading of a Markdown body, or `undefined` when the body has none. */
function firstHeading(body: string): string | undefined {
    for (const line of body.split("\n")) {
        if (line.startsWith("# ")) {
            const title = line.slice(2).trim();
            return title.length > 0 ? title : undefined;
        }
    }
    return undefined;
}

export type SkillFrontmatterProblem = "no_frontmatter" | "invalid_yaml" | "missing_name_or_description";

/** The `name` and the `description` of a `SKILL.md`. The frontmatter is YAML, thus a block, quoted or multi-line value reads whole. */
export function parseSkillFrontmatter(
    text: string,
): { readonly ok: true; readonly skill: SkillInfo } | { readonly ok: false; readonly problem: SkillFrontmatterProblem } {
    const normalized = text.replaceAll("\r\n", "\n");
    if (!normalized.startsWith("---\n")) return { ok: false, problem: "no_frontmatter" };
    const end = normalized.indexOf("\n---", 3);
    if (end === -1) return { ok: false, problem: "no_frontmatter" };
    let raw: unknown;
    try {
        raw = load(normalized.slice(4, end));
    } catch {
        return { ok: false, problem: "invalid_yaml" };
    }
    const parsed = SkillFrontmatterSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, problem: "missing_name_or_description" };
    const { name, description, metadata } = parsed.data;
    const skill: SkillInfo = {
        name,
        description: description.trim(),
        title: firstHeading(normalized.slice(end + 4)),
        category: metadata?.category,
        tags: metadata?.tags,
    };
    return { ok: true, skill };
}
