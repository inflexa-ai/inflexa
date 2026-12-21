/**
 * The brief of a report session: the contract that the conversation agent writes, the seed text that the report
 * session reads, and the parse that a host uses to show the brief.
 *
 * Browser-safe: imports only `zod`, so a host validates and parses with the exact rules of the harness.
 *
 * The seed text is the canonical form. Each line of its body is a `## ` heading or a `- ` item, and no part of the
 * brief holds a line break. Thus an item never reads as a heading, and the parse of a formatted brief gives the same
 * brief.
 */

import { z } from "zod";

export const MAX_BRIEF_TITLE_CHARS = 120;
export const MAX_BRIEF_OBJECTIVE_CHARS = 600;
export const MAX_BRIEF_ITEM_CHARS = 200;
export const MAX_BRIEF_SECTION_ITEMS = 8;

export const REPORT_BRIEF_HEADING = "# Report Brief";

/** Whether the text holds a C0 or C1 control character, or a Unicode line or paragraph separator. */
function holdsLineBreak(text: string): boolean {
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
            return true;
        }
    }
    return false;
}

function briefLine(max: number): z.ZodString {
    return z
        .string()
        .trim()
        .min(1)
        .max(max)
        .refine((text) => !holdsLineBreak(text), { message: "a part of the brief is one line with no control character" });
}

const BriefItemSchema = briefLine(MAX_BRIEF_ITEM_CHARS);

function briefSection(description: string): z.ZodArray<z.ZodString> {
    return z.array(BriefItemSchema).max(MAX_BRIEF_SECTION_ITEMS).describe(description);
}

export const ReportBriefSchema = z.strictObject({
    title: briefLine(MAX_BRIEF_TITLE_CHARS).describe("The title of the report: what it is about and for whom, in a few words."),
    objective: briefLine(MAX_BRIEF_OBJECTIVE_CHARS).describe("The question that the report answers, in one or two sentences."),
    audience: briefSection("The readers of the report, and what they already know. One item at least.").min(1),
    findings: briefSection(
        "The findings that the person asked the report to cover, in order of strength, the strongest first. " +
            "Leave it empty when the person named no finding: the report session then proposes an outline. Never fill it with each result of the analysis.",
    ),
    exclusions: briefSection("The material and the claims that the report leaves out."),
    openQuestions: briefSection("The points that the person did not decide yet."),
});

export type ReportBrief = z.infer<typeof ReportBriefSchema>;

/** The headings of the seed text, in the order of the text. */
const SECTIONS = [
    ["title", "Title"],
    ["objective", "Objective"],
    ["audience", "Audience"],
    ["findings", "Findings"],
    ["exclusions", "Exclusions"],
    ["openQuestions", "Open questions"],
] as const satisfies ReadonlyArray<readonly [keyof ReportBrief, string]>;

type BriefField = (typeof SECTIONS)[number][0];

function itemsOf(brief: ReportBrief, field: BriefField): readonly string[] {
    const value = brief[field];
    return typeof value === "string" ? [value] : value;
}

/** The seed text of a brief: the heading, then one `## ` heading and its `- ` items for each part that holds an item. */
export function formatReportBriefSeed(brief: ReportBrief): string {
    const lines: string[] = [REPORT_BRIEF_HEADING, ""];
    for (const [field, heading] of SECTIONS) {
        const items = itemsOf(brief, field);
        if (items.length === 0) continue;
        lines.push(`## ${heading}`, ...items.map((item) => `- ${item}`));
    }
    return `${lines.join("\n")}\n`;
}

/**
 * The brief of a seed text, or `null` for a text that holds no valid brief.
 *
 * The parse reads the lines after the heading, and it stops at the first line that is not a heading of the brief or
 * an item. Thus the copy of the working memory after the brief is not part of it.
 */
export function parseReportBriefSeed(text: string): ReportBrief | null {
    const lines = text.split("\n");
    if (lines[0] !== REPORT_BRIEF_HEADING) return null;
    const collected = new Map<BriefField, string[]>();
    let current: string[] | undefined;
    for (const line of lines.slice(1)) {
        if (line.length === 0 && current === undefined) continue;
        const section = SECTIONS.find(([, heading]) => line === `## ${heading}`);
        if (section !== undefined && !collected.has(section[0])) {
            current = [];
            collected.set(section[0], current);
            continue;
        }
        if (current === undefined || !line.startsWith("- ")) break;
        current.push(line.slice(2));
    }
    const single = (field: BriefField): string | undefined => {
        const items = collected.get(field);
        return items?.length === 1 ? items[0] : undefined;
    };
    const parsed = ReportBriefSchema.safeParse({
        title: single("title"),
        objective: single("objective"),
        audience: collected.get("audience") ?? [],
        findings: collected.get("findings") ?? [],
        exclusions: collected.get("exclusions") ?? [],
        openQuestions: collected.get("openQuestions") ?? [],
    });
    return parsed.success ? parsed.data : null;
}
