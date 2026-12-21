import { describe, expect, it } from "bun:test";

import {
    MAX_BRIEF_ITEM_CHARS,
    MAX_BRIEF_SECTION_ITEMS,
    REPORT_BRIEF_HEADING,
    ReportBriefSchema,
    formatReportBriefSeed,
    parseReportBriefSeed,
    type ReportBrief,
} from "../report-brief.js";

const BRIEF: ReportBrief = {
    title: "Interferon response for the lab meeting",
    objective: "How strongly does the treatment switch on the interferon response?",
    audience: ["The members of the lab", "They know the assay, not the pipeline"],
    findings: ["ISG15 and MX1 lead the response", "The response holds in each replicate"],
    exclusions: ["The raw alignment logs"],
    openQuestions: ["How much room the limitations take"],
};

describe("the brief schema", () => {
    it("accepts a brief with no findings", () => {
        expect(ReportBriefSchema.safeParse({ ...BRIEF, findings: [] }).success).toBe(true);
    });

    it("refuses a brief with no audience", () => {
        expect(ReportBriefSchema.safeParse({ ...BRIEF, audience: [] }).success).toBe(false);
    });

    it("refuses an item with a line break, a carriage return, or a line separator", () => {
        for (const item of ["two\nlines", "two\rlines", "two\u2028lines"]) {
            expect(ReportBriefSchema.safeParse({ ...BRIEF, findings: [item] }).success).toBe(false);
        }
    });

    it("bounds an item and a section at the limit and one past it", () => {
        expect(ReportBriefSchema.safeParse({ ...BRIEF, findings: ["a".repeat(MAX_BRIEF_ITEM_CHARS)] }).success).toBe(true);
        expect(ReportBriefSchema.safeParse({ ...BRIEF, findings: ["a".repeat(MAX_BRIEF_ITEM_CHARS + 1)] }).success).toBe(false);
        // The spec states the bound as a literal, thus the test reads the literal and not the constant.
        expect(MAX_BRIEF_SECTION_ITEMS).toBe(8);
        expect(ReportBriefSchema.safeParse({ ...BRIEF, findings: Array.from({ length: 8 }, () => "a") }).success).toBe(true);
        expect(ReportBriefSchema.safeParse({ ...BRIEF, findings: Array.from({ length: 9 }, () => "a") }).success).toBe(false);
    });

    it("trims the white space at the ends of an item", () => {
        expect(ReportBriefSchema.parse({ ...BRIEF, title: "  Interferon response  " }).title).toBe("Interferon response");
    });
});

describe("the seed text", () => {
    it("gives the brief back from its own text", () => {
        expect(parseReportBriefSeed(formatReportBriefSeed(BRIEF))).toEqual(BRIEF);
    });

    it("writes each part under its heading, and no heading for an empty section", () => {
        const text = formatReportBriefSeed({ ...BRIEF, findings: [], exclusions: [] });

        expect(text).toBe(
            [
                REPORT_BRIEF_HEADING,
                "",
                "## Title",
                "- Interferon response for the lab meeting",
                "## Objective",
                "- How strongly does the treatment switch on the interferon response?",
                "## Audience",
                "- The members of the lab",
                "- They know the assay, not the pipeline",
                "## Open questions",
                "- How much room the limitations take",
                "",
            ].join("\n"),
        );
        expect(parseReportBriefSeed(text)).toEqual({ ...BRIEF, findings: [], exclusions: [] });
    });

    it("keeps an item that reads as a heading an item", () => {
        const brief = { ...BRIEF, findings: ["## Audience", "- a dash"] };
        const text = formatReportBriefSeed(brief);

        expect(text).toContain("- ## Audience\n");
        expect(parseReportBriefSeed(text)).toEqual(brief);
    });

    it("stops at the copy of the working memory after the brief", () => {
        const text = `${formatReportBriefSeed(BRIEF)}\n# Working Memory\n\n## Findings\n- a finding of the memory\n`;

        expect(parseReportBriefSeed(text)).toEqual(BRIEF);
    });

    it("gives no brief for a text without the heading, or without a required part", () => {
        expect(parseReportBriefSeed("The user asked for a report.")).toBeNull();
        expect(parseReportBriefSeed(formatReportBriefSeed(BRIEF).replace("## Title\n- Interferon response for the lab meeting\n", ""))).toBeNull();
    });

    it("gives no brief for the free-text form of an earlier release", () => {
        expect(parseReportBriefSeed(`${REPORT_BRIEF_HEADING}\n\nObjective: a\nAudience: b\nAngle: c\n`)).toBeNull();
    });
});
