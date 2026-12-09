import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";

import { contentAsk, fileListOf, unifiedDiff } from "../content-ask.js";

describe("unifiedDiff", () => {
    it("gives one hunk between the common head and the common tail", () => {
        expect(unifiedDiff("a.md", "one\ntwo\nthree", "one\n2\nthree")).toBe("--- a/a.md\n+++ b/a.md\n@@ -2,1 +2,1 @@\n-two\n+2");
        expect(unifiedDiff("a.md", "same", "same")).toBe("");
    });

    it("diffs a new file against /dev/null", () => {
        expect(unifiedDiff("b.md", undefined, "new")).toBe("--- /dev/null\n+++ b/b.md\n@@ -1,0 +1,1 @@\n+new");
    });
});

describe("fileListOf", () => {
    it("gives each path with the SHA-256 of its content, in path order", () => {
        const sha = (text: string) => createHash("sha256").update(text).digest("hex");
        expect(fileListOf({ "b.md": "B", "SKILL.md": "S" })).toBe(`SKILL.md  sha256:${sha("S")}\nb.md  sha256:${sha("B")}`);
    });
});

describe("contentAsk", () => {
    it("keys the grant on the command and the detail, thus a different change asks again", () => {
        const ask = contentAsk("Write the skill qc", "write skill qc", "detail one", "analysis");
        expect(ask).toMatchObject({ title: "Write the skill qc", command: "write skill qc", detail: "detail one", grantScope: "analysis" });
        expect(ask.grantKey).toBe(contentAsk("Other title", "write skill qc", "detail one", "analysis").grantKey);
        expect(ask.grantKey).not.toBe(contentAsk("Write the skill qc", "write skill qc", "detail two", "analysis").grantKey);
        expect(ask.grantKey).not.toBe(contentAsk("Write the skill qc", "write skill qa", "detail one", "analysis").grantKey);
    });
});
