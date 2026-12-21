import { describe, expect, it } from "bun:test";

import { ReportHostOriginSchema, ReportSelectionMessageSchema, type ReportSelectionMessage } from "../report-selection.js";

/** The bounds of the spec, written out, thus a change of a production constant fails these tests. */
const TEXT_BOUND = 2000;
const BLOCK_ID_BOUND = 128;

const valid: ReportSelectionMessage = {
    type: "inflexa.report-selection",
    version: 1,
    reportId: "report-1",
    kind: "text",
    blockId: "t1",
    text: "First paragraph.",
    truncated: false,
};

describe("ReportSelectionMessageSchema", () => {
    it("accepts the message of a valid selection", () => {
        expect(ReportSelectionMessageSchema.parse(valid)).toEqual(valid);
    });

    it.each([
        ["an extra member", { ...valid, extra: 1 }, "unrecognized_keys"],
        ["an unknown kind", { ...valid, kind: "paragraph" }, "invalid_value"],
        ["an empty text", { ...valid, text: "" }, "custom"],
        ["a text of white space alone", { ...valid, text: " \n\t " }, "custom"],
        ["a block id outside printable ASCII", { ...valid, blockId: "caf\u00E9" }, "custom"],
        [
            "an absent report id",
            { type: valid.type, version: valid.version, kind: valid.kind, blockId: valid.blockId, text: valid.text, truncated: valid.truncated },
            "invalid_type",
        ],
        ["a report id outside printable ASCII", { ...valid, reportId: "a\r\nb" }, "custom"],
        ["a text past the bound", { ...valid, text: "x".repeat(TEXT_BOUND + 1) }, "too_big"],
        ["a block id past the bound", { ...valid, blockId: "x".repeat(BLOCK_ID_BOUND + 1) }, "custom"],
        ["a different version", { ...valid, version: 2 }, "invalid_value"],
        ["a different type", { ...valid, type: "selection" }, "invalid_value"],
    ])("refuses %s", (_name, message, code) => {
        const parsed = ReportSelectionMessageSchema.safeParse(message);
        expect(parsed.error?.issues.map((issue): string => issue.code)).toEqual([code]);
    });

    it("accepts a text and a block id at the bound", () => {
        const atBound = { ...valid, text: "x".repeat(TEXT_BOUND), blockId: "x".repeat(BLOCK_ID_BOUND) };
        expect(ReportSelectionMessageSchema.safeParse(atBound).success).toBe(true);
    });
});

describe("ReportHostOriginSchema", () => {
    it.each(["https://app.example.com", "http://localhost:5173", "https://app.example.com:8443"])("accepts %s", (origin) => {
        expect(String(ReportHostOriginSchema.parse(origin))).toBe(origin);
    });

    it.each([
        "*",
        "null",
        "",
        "https://app.example.com/",
        "https://app.example.com/path",
        "https://app.example.com?query",
        "https://app.example.com#fragment",
        "https://user@app.example.com",
        "ftp://app.example.com",
        "file:///tmp/page.html",
        "HTTPS://APP.EXAMPLE.COM",
    ])("refuses %j", (origin) => {
        const parsed = ReportHostOriginSchema.safeParse(origin);
        expect(parsed.error?.issues.map((issue) => issue.message)).toEqual(["the report host origin must be one http or https origin"]);
    });
});
