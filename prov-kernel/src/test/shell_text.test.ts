import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { createProvDocumentModel, PROV_UNIFY_OPTIONS } from "../document.js";
import { applyProvEvent } from "../events.js";
import { auditProvPhi, type PhiAuditOptions } from "../phi_audit.js";
import { shellElements, shellText } from "../shell_text.js";

/** The document of one command with these arguments. */
function documentOf(args: string[]): string {
    const model = createProvDocumentModel();
    const doc = model.freshDocument({ analysisId: "a1" });
    applyProvEvent(model, doc, {
        type: "command_executed",
        analysisId: "a1",
        actor: { kind: "system", label: "test-host", version: "0.0.0" },
        step: { runId: "r1", stepId: "s1" },
        model: "anthropic/test-model",
        command: { kind: "command", command: "x", args, exitCode: 0, outputs: [], inputs: [] },
    });
    return doc.unified(PROV_UNIFY_OPTIONS).serialize("json");
}

const oneCommand = z.object({ activity: z.record(z.string(), z.object({ "inflexa:args": z.string().optional() })) });

function argsOf(args: string[]): string | undefined {
    return Object.values(oneCommand.parse(JSON.parse(documentOf(args))).activity)[0]["inflexa:args"];
}

/** The vector that a POSIX shell makes of the text. */
function readByShell(text: string): string[] {
    const { stdout, exitCode } = Bun.spawnSync(["sh", "-c", `set -- ${text}\nfor a in "$@"; do printf '%s\\0' "$a"; done`]);
    expect(exitCode).toBe(0);
    return stdout.toString().split("\0").slice(0, -1);
}

describe("the text of the arguments", () => {
    test("a vector of plain elements has the text that the kernel 0.12.0 gave", () => {
        expect(argsOf(["--fdr", "0.05", "runs/r1/s1/a_b-c.csv", "x=1,2:3", "a@b.org", "+5%"])).toBe("--fdr 0.05 runs/r1/s1/a_b-c.csv x=1,2:3 a@b.org +5%");
    });

    test("an empty vector has no attribute", () => {
        expect(argsOf([])).toBeUndefined();
    });

    test("only the characters of the plain set stay without quotes", () => {
        const ascii = Array.from({ length: 127 }, (_, i) => String.fromCharCode(i + 1));
        const plain = "%+,-./0123456789:=@ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz".split("");
        expect(ascii.filter((char) => shellText([char]) === char)).toEqual(plain);
        expect(readByShell(shellText(ascii))).toEqual(ascii);
    });

    const elements = ["A", "B", "A B", "", " ", "'", "''", "\\", "'A", "B'", "'A B'", "\\'", "'\\''", '"', "é", "a\nb"];
    const vectors = [...elements.map((a) => [a]), ...elements.flatMap((a) => elements.map((b) => [a, b])), ["A", "A", "B"], ["A", "B", "B"]];

    test("no two vectors give one text", () => {
        const texts = vectors.map((vector) => argsOf(vector));
        expect(new Set(texts).size).toBe(vectors.length);
    });

    test("the elements of the text are the vector", () => {
        for (const vector of vectors) expect(shellElements(shellText(vector))).toEqual(vector);
    });

    test("a shell gives the vector back", () => {
        const vector = [
            "",
            "A B",
            "it's",
            "'",
            "a\nb",
            "$HOME",
            "*",
            "~",
            "#c",
            "a;b",
            "`id`",
            "$(id)",
            "\\n",
            '"q"',
            "é",
            "--title=A B",
            "!",
            "[1]",
            "{a,b}",
            "x|y",
            "a&b",
            "<f",
            ">g",
        ];
        expect(readByShell(argsOf(vector) ?? "")).toEqual(vector);
    });
});

describe("the audit of the arguments", () => {
    const rulesOf = (args: string[], options?: PhiAuditOptions): string[] =>
        auditProvPhi(documentOf(args), options)
            ._unsafeUnwrap()
            .findings.filter((finding) => finding.attribute === "inflexa:args")
            .map((finding) => finding.rule);

    test.each([
        [["--mrn", "12345"], "mrn_identifier"],
        [["patient id:", "AB1234"], "mrn_identifier"],
        [["--dob", "1980-01-02"], "dob_identifier"],
        [["--ssn", "123-45-6789"], "ssn_identifier"],
        [["--phone", "5551234567"], "phone_identifier"],
        [["--phone", "+1 555 123 4567"], "phone_identifier"],
        [["--patient-name=Jane Doe"], "patient_name_marker"],
        [["--notify", "a@b.org"], "email_address"],
    ])("%j gives one %s", (args, rule) => {
        expect(rulesOf(args)).toEqual([rule]);
    });

    test("a pattern of the caller matches a text with a quote", () => {
        expect(rulesOf(["Mrs O'Hara"], { forbiddenPatterns: ["O'Hara"] })).toEqual(["forbidden_pattern"]);
    });

    test("a pattern of the caller for a whole value matches one argument", () => {
        expect(rulesOf(["--subject", "884120"], { forbiddenPatterns: ["^[0-9]{6}$"] })).toEqual(["forbidden_pattern"]);
        expect(rulesOf(["--name", "Jane Doe"], { forbiddenPatterns: ["^Jane Doe$"] })).toEqual(["forbidden_pattern"]);
    });

    test("a quote in the text of an earlier kernel stays visible to a pattern", () => {
        const json = JSON.stringify({ activity: { "inflexa:cmd-1": { "inflexa:args": "--name O'Hara" } } });
        expect(
            auditProvPhi(json, { forbiddenPatterns: ["O'Hara"] })
                ._unsafeUnwrap()
                .findings.map((finding) => finding.rule),
        ).toEqual(["forbidden_pattern"]);
    });
});
