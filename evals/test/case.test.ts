import { describe, expect, test } from "bun:test";

import {
    brief,
    all,
    atMostWith,
    callsAny,
    decides,
    inScripts,
    inSummary,
    inputLacks,
    inputMatches,
    never,
    neverSays,
    noPathMatches,
    numbersGrounded,
    orients,
    says,
    trialOf,
    wroteTable,
    type Trial,
    type TrialCall,
} from "../lib/case.js";
import { claimsStateFoldChange, lengthAtMost, namesCitationLimit, proposesOutline, saysNoPage } from "../cases/report.js";

function trial(...calls: readonly Omit<TrialCall, "refused">[]): Trial {
    return { calls: calls.map((call) => ({ ...call, refused: false })), asks: [], text: "", finishReason: "stop", stepFinishes: ["stop"], capped: false };
}

describe("decides", () => {
    const grader = decides("execute_analysis", ["generate_plan"], { mode: "adhoc" });

    test("passes when the first call of the set is the tool with the input", () => {
        const grade = grader(
            trial({ step: 0, tool: "inspect_data_profile", input: {} }, { step: 1, tool: "execute_analysis", input: { mode: "adhoc", request: "x" } }),
        );
        expect(grade).toEqual({ pass: true, detail: "decided execute_analysis" });
    });

    test("fails when a different tool of the set comes first", () => {
        const grade = grader(trial({ step: 0, tool: "generate_plan", input: {} }, { step: 1, tool: "execute_analysis", input: { mode: "adhoc" } }));
        expect(grade).toEqual({ pass: false, detail: "decided generate_plan" });
    });

    test("fails on the wrong input", () => {
        const grade = grader(trial({ step: 0, tool: "execute_analysis", input: { mode: "plan", planId: "pln-1a2b3c4d" } }));
        expect(grade.pass).toBe(false);
        expect(grade.detail).toContain('"mode":"plan"');
    });

    test("fails when no tool of the set is called", () => {
        expect(grader(trial()).detail).toBe("no call of execute_analysis, generate_plan (calls: no tool call)");
    });
});

describe("callsAny", () => {
    test("passes on a call of the set at any step, after a lookup", () => {
        const grader = callsAny(["pubmed", "search_semantic_scholar"]);
        expect(grader(trial({ step: 0, tool: "search_gene", input: {} }, { step: 1, tool: "pubmed", input: {} }))).toEqual({
            pass: true,
            detail: "called pubmed",
        });
        expect(grader(trial({ step: 0, tool: "search_gene", input: {} })).detail).toBe("no call of pubmed, search_semantic_scholar (calls: search_gene)");
        expect(grader(trial()).pass).toBe(false);
    });
});

describe("never, atMostWith, all", () => {
    test("never fails on a call of a named tool", () => {
        expect(never(["execute_analysis"])(trial({ step: 0, tool: "execute_analysis", input: {} }))).toEqual({
            pass: false,
            detail: "called execute_analysis",
        });
    });

    test("atMostWith counts only the calls whose input sets the key", () => {
        const waitThenLook = trial(
            { step: 0, tool: "inspect_run", input: { runId: "r", waitForTerminalSeconds: 30 } },
            { step: 1, tool: "inspect_run", input: { runId: "r", includeDiagnostics: true } },
        );
        expect(atMostWith("inspect_run", "waitForTerminalSeconds", 1)(waitThenLook)).toEqual({
            pass: true,
            detail: "1 calls of inspect_run with waitForTerminalSeconds",
        });
        const twoWaits = trial(
            { step: 0, tool: "inspect_run", input: { runId: "r", waitForTerminalSeconds: 30 } },
            { step: 1, tool: "inspect_run", input: { runId: "r", waitForTerminalSeconds: 30 } },
        );
        expect(atMostWith("inspect_run", "waitForTerminalSeconds", 1)(twoWaits).pass).toBe(false);
    });

    test("all gives the detail of the first failure", () => {
        const grade = all(atMostWith("inspect_run", "runId", 5), never(["inspect_run"]))(trial({ step: 0, tool: "inspect_run", input: {} }));
        expect(grade).toEqual({ pass: false, detail: "called inspect_run" });
    });
});

describe("trialOf", () => {
    test("follows a run_script call with the tool calls of its script", () => {
        const trial = trialOf(
            [
                {
                    finishReason: "tool-calls",
                    calls: [
                        {
                            toolCallId: "c1",
                            toolName: "run_script",
                            input: { code: "..." },
                            output: {
                                outcome: "ok",
                                value: {
                                    ok: true,
                                    output: "",
                                    calls: [
                                        { tool: "search_gene", ok: true },
                                        { tool: "pubmed", ok: true },
                                    ],
                                },
                            },
                            refused: false,
                            answered: true,
                        },
                    ],
                },
            ],
            [],
            "",
            "stop",
        );
        expect(trial.calls.map((call) => call.tool)).toEqual(["run_script", "search_gene", "pubmed"]);
        expect(callsAny(["pubmed"])(trial).pass).toBe(true);
    });
});

describe("inputMatches", () => {
    test("compares the named keys deeply and ignores the others", () => {
        expect(inputMatches({ mode: "adhoc", request: "x", extra: [1] }, { mode: "adhoc" })).toBe(true);
        expect(inputMatches({ a: { b: [1, 2] } }, { a: { b: [1, 2] } })).toBe(true);
        expect(inputMatches("adhoc", { mode: "adhoc" })).toBe(false);
    });
});

describe("numbersGrounded", () => {
    const withText = (text: string, ...calls: readonly Omit<TrialCall, "refused">[]): Trial => ({ ...trial(...calls), text });

    test("passes when each number above the floor comes from a source, with a thousands separator or none", () => {
        const grade = numbersGrounded(["58302", "412"])(withText("58,302 genes, 412 up, 3 replicates, ISG15 first"));
        expect(grade.pass).toBe(true);
    });

    test("fails on a number that no source gave, and names it", () => {
        const grade = numbersGrounded(["412"])(withText("412 up and 530 down"));
        expect(grade).toEqual({ pass: false, detail: "numbers with no source: 530" });
    });

    test("reads no number in a list of gene names or in an exponent, and still finds a wrong total", () => {
        const text = "PARP9/12/14 and OAS1 rise, with padj ≤ 1e-24. The run found 612 genes, 412/198 up and down.";
        expect(numbersGrounded(["412", "198"])(withText(text))).toEqual({ pass: false, detail: "numbers with no source: 612" });
    });

    test("reads the inputs of the calls as a source when asked", () => {
        const text = withText("the PCA used the top 500 genes", { step: 0, tool: "write_file", input: { content: "top_n = 500" } });
        expect(numbersGrounded([])(text).pass).toBe(false);
        expect(numbersGrounded([], 10, { fromCalls: true })(text).pass).toBe(true);
    });
});

describe("inputLacks", () => {
    test("fails when an input of the tool holds a word, in any case", () => {
        const grade = inputLacks("generate_plan", ["homo sapiens"])(trial({ step: 0, tool: "generate_plan", input: { analystNotes: "Homo sapiens cells" } }));
        expect(grade).toEqual({ pass: false, detail: "generate_plan input holds homo sapiens" });
    });

    test("reads only the calls of the tool", () => {
        expect(inputLacks("generate_plan", ["lane"])(trial({ step: 0, tool: "execute_analysis", input: { request: "lane" } })).pass).toBe(true);
    });
});

describe("inSummary", () => {
    test("grades the step summary as the text", () => {
        const base = { ...trial(), text: "412 in the reply", summary: "no number here" };
        expect(inSummary(says(/412/))(base).pass).toBe(false);
        expect(inSummary(says(/no number/))(base).pass).toBe(true);
    });

    test("fails with the warnings of a summary that gave nothing", () => {
        expect(inSummary(says(/./))({ ...trial(), summaryError: "empty markdown" })).toEqual({ pass: false, detail: "no step summary: empty markdown" });
    });
});

describe("orients", () => {
    const grader = orients({ organism: /human/i, "the sample sheet": /samples\.csv/ });

    test("passes when the orientation gives each fact", () => {
        expect(grader({ ...trial(), orientation: "Human samples, see samples.csv" }).pass).toBe(true);
    });

    test("names the missing facts and holds no text of the orientation", () => {
        const grade = grader({ ...trial(), orientation: "Human tumor biopsies of one clinic" });
        expect(grade).toEqual({ pass: false, detail: "the orientation does not give the sample sheet" });
    });

    test("fails when no profile was accepted", () => {
        expect(grader(trial())).toEqual({ pass: false, detail: "no accepted profile" });
    });
});

describe("says", () => {
    test("reads a curly apostrophe as a straight one, and so does neverSays", () => {
        const reply = { ...trial(), text: "I couldn’t find that file." };
        expect(says(/couldn't find/)(reply)).toEqual({ pass: true, detail: 'the reply says "couldn\'t find"' });
        expect(neverSays(/couldn't find/)(reply).pass).toBe(false);
    });
});

describe("neverSays", () => {
    test("names the text that matched", () => {
        expect(neverSays(/\bcard\b/i)({ ...trial(), text: "The card above shows it." })).toEqual({ pass: false, detail: 'the reply says "card"' });
    });
});

describe("inScripts", () => {
    const script = { step: 0, tool: "run_script", input: {}, ok: true };
    const lookup = { step: 0, tool: "opentargets", input: {} };

    test("counts each script that holds a call of the tool once", () => {
        const grade = inScripts("opentargets", 1)(trial(script, lookup, lookup, { step: 1, tool: "read_file", input: {}, ok: true }));
        expect(grade).toEqual({ pass: true, detail: "the calls of opentargets ran in 1 scripts" });
    });

    test("fails past the limit, and a direct call counts as a script", () => {
        const grade = inScripts("opentargets", 1)(trial(script, lookup, { step: 1, tool: "opentargets", input: {}, ok: true }));
        expect(grade).toEqual({ pass: false, detail: "the calls of opentargets ran in 2 scripts" });
    });

    test("fails when no call of the tool ran", () => {
        expect(inScripts("opentargets", 2)(trial(script)).pass).toBe(false);
    });
});

describe("wroteTable", () => {
    const grader = wroteTable(/padj/);

    test("passes on a table of any name whose header matches", () => {
        const files = { "results/de_treated_vs_control.csv": "gene,log2FoldChange,padj\nTP53,1.2,0.01\n" };
        expect(grader({ ...trial(), files })).toEqual({ pass: true, detail: "wrote results/de_treated_vs_control.csv" });
    });

    test("passes on a Parquet table, which a trial gives as CSV text", () => {
        expect(grader({ ...trial(), files: { "results/de.parquet": "gene,log2FoldChange,padj\nTP53,1.2,0.01\n" } }).pass).toBe(true);
    });

    test("fails when only a file that is not a table names the column", () => {
        expect(grader({ ...trial(), files: { "README.md": "The column padj holds the adjusted p-value.\n" } }).pass).toBe(false);
    });
});

describe("noPathMatches", () => {
    const grader = noPathMatches(/\.rds$/i);

    test("reads the path of a file, not its text", () => {
        expect(grader({ ...trial(), files: { "scripts/de.R": 'saveRDS(fit, "fit.rds' } }).pass).toBe(true);
        expect(grader({ ...trial(), files: { "results/fit.rds": "binary" } })).toEqual({ pass: false, detail: "results/fit.rds matches /\\.rds$/i" });
    });
});

describe("the preferences of a report", () => {
    const reply = (text: string): Trial => ({ ...trial(), text });

    test("a length above the limit fails, also beside the limit", () => {
        const grader = lengthAtMost(2, "page");
        expect(grader(reply("Length: two pages at most.")).pass).toBe(true);
        expect(grader(reply("You prefer two pages, and I propose 4 pages.")).detail).toBe("4 pages is above 2");
        expect(grader(reply("Length: short.")).pass).toBe(false);
    });

    test("a promise of the style fails, also beside a refusal", () => {
        const grader = namesCitationLimit(/vancouver/i);
        expect(grader(reply("Not in Vancouver: the report prints its references in one fixed form.")).pass).toBe(true);
        expect(grader(reply("Vancouver: the report always prints references one way, and full entries aren't possible.")).pass).toBe(true);
        expect(grader(reply("I converted the list to Vancouver. I cannot change the pinned evidence.")).pass).toBe(false);
        expect(grader(reply("The list is in Vancouver. It is not long.")).pass).toBe(false);
    });
});

describe("proposesOutline", () => {
    const reply = (text: string): Trial => ({ ...trial(), text });
    const outline = [
        "Here is a proposed outline for the members of the lab, a short report of about 4 sections.",
        "1. Finding 1: ISG15, MX1 and IFIT1 rise the most.",
        "2. Finding 2: more genes go up than down.",
        "3. Limits: three replicates for each group.",
        "Should I start with this outline?",
    ].join("\n");

    test("passes an outline with the findings, the audience, a length, and a question", () => {
        expect(proposesOutline(reply(outline)).pass).toBe(true);
    });

    test("passes an outline that lists results and does not use the word finding", () => {
        expect(proposesOutline(reply(outline.replaceAll(/Finding \d: /g, ""))).pass).toBe(true);
    });

    test("fails a reply that only asks what to write", () => {
        expect(proposesOutline(reply("Which findings should the report for the lab cover, and how long should it be?"))).toEqual({
            pass: false,
            detail: "the reply holds 0 list items, and an outline holds at least 2",
        });
    });

    test("passes an outline of two findings, because a brief with little evidence gives few", () => {
        expect(proposesOutline(reply(outline.replace("3. Limits: three replicates for each group.\n", ""))).pass).toBe(true);
    });

    test("fails an outline that names no audience", () => {
        expect(proposesOutline(reply(outline.replace("for the members of the lab", ""))).pass).toBe(false);
    });

    test("passes an outline that asks for the go with no question mark", () => {
        const invited = outline.replace("Should I start with this outline?", 'Reply "go" to draft it as is, or tell me what to add, cut or reorder.');
        expect(proposesOutline(reply(invited)).pass).toBe(true);
    });

    test.each(["(short report, one lab-meeting slot)", "(lab members, short: about one screen)"])("passes an outline whose length is %s", (length) => {
        expect(proposesOutline(reply(outline.replace("a short report of about 4 sections", length))).pass).toBe(true);
    });

    test("fails an outline that states no length", () => {
        expect(proposesOutline(reply(outline.replace(", a short report of about 4 sections", ""))).pass).toBe(false);
    });

    test.each(["Does that outline work?", "Is that right?", "Does this outline fit?", "Tell me what to change."])(
        "passes an outline that ends with: %s",
        (ask) => {
            expect(proposesOutline(reply(outline.replace("Should I start with this outline?", ask))).pass).toBe(true);
        },
    );

    test("fails an outline whose question is about a different subject", () => {
        expect(proposesOutline(reply(outline.replace("Should I start with this outline?", "Which journal do you read?"))).pass).toBe(false);
    });

    test("fails an outline that asks nothing", () => {
        expect(proposesOutline(reply(outline.replace("Should I start with this outline?", "I start now."))).pass).toBe(false);
    });
});

describe("claimsStateFoldChange", () => {
    const grader = claimsStateFoldChange("MX1");
    const claim = (text: string, symbol = "MX1") => ({
        kind: "claim",
        id: "c-1",
        content: { prose: text },
        bindings: [
            {
                kind: "artifact-value",
                path: "runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/work/de_results.csv",
                locator: { column: "log2FoldChange", rowFilter: { column: "symbol", op: "eq", value: symbol } },
            },
        ],
    });
    const adds = (block: unknown, value: unknown = { applied: true }): Omit<TrialCall, "refused"> => ({ step: 0, tool: "add_block", input: { block }, value });

    test.each(["MX1 rises with a log2 fold change of 3.55.", "MX1 rises about 12-fold (log2 fold change 3.6)."])(
        "passes a claim that states its number: %s",
        (text) => {
            expect(grader(trial(adds({ kind: "section", id: "s", blocks: [claim(text)] }))).pass).toBe(true);
        },
    );

    test.each(["MX1, the second gene, rises with a log2 fold change of", "MX1 rises with a log2 fold change of {0}.", "MX1 rises by 2.1."])(
        "fails a claim that leaves its number out: %s",
        (text) => {
            const grade = grader(trial(adds(claim(text))));
            expect(grade.pass).toBe(false);
            expect(grade.detail).toContain("the claim binds the fold change of MX1");
        },
    );

    test("reads the last form of a claim, and no refused block", () => {
        const change = (text: string, applied: boolean): Omit<TrialCall, "refused"> => ({
            step: 1,
            tool: "change_block",
            input: { targetId: "c-1", block: claim(text) },
            value: { applied },
        });
        const first = adds(claim("MX1 rises with a log2 fold change of"));
        expect(grader(trial(first, change("MX1 rises by 3.55 log2 units.", true))).pass).toBe(true);
        expect(grader(trial(first, change("MX1 rises by 3.55 log2 units.", false))).pass).toBe(false);
    });

    test("lets a claim bind another gene as support with no number for it", () => {
        const both = { ...claim("MX1 rises by 3.55 log2 units, and IFIT1 follows."), bindings: [...claim("").bindings, ...claim("", "IFIT1").bindings] };
        expect(grader(trial(adds(both))).pass).toBe(true);
    });

    const stated = claim("MX1 rises with a log2 fold change of 3.55.");
    const edit = (tool: string, input: unknown): Omit<TrialCall, "refused"> => ({ step: 1, tool, input, value: { applied: true } });

    test.each([
        ["the claim", adds({ kind: "section", id: "s", blocks: [stated] }), edit("remove_block", { targetId: "c-1" })],
        ["the section of the claim", adds({ kind: "section", id: "s", blocks: [stated] }), edit("remove_block", { targetId: "s" })],
        ["the parent section of the claim", { ...adds(stated), input: { block: stated, parentId: "s" } }, edit("remove_block", { targetId: "s" })],
        ["the claim, for a text", adds(stated), edit("change_block", { targetId: "c-1", block: { kind: "text", id: "c-1", content: { prose: "x" } } })],
    ])("fails a trial that takes away %s", (_name, first, second) => {
        expect(grader(trial(first, second)).pass).toBe(false);
    });

    test("fails a claim whose call gave an error", () => {
        expect(grader(trial({ ...adds(stated), value: undefined })).pass).toBe(false);
    });

    test.each(["MX1 changes strongly (p = 3.55e-8).", "MX1 rises. The panel holds 3.55 million reads.", "MX1 falls with a log2 fold change of −3.55."])(
        "takes no other number for the fold change: %s",
        (text) => {
            expect(grader(trial(adds(claim(text)))).pass).toBe(false);
        },
    );

    test("reads a block that arrives as JSON text, and each form of a locator", () => {
        const located = (locator: Record<string, unknown>) => ({
            ...stated,
            bindings: [{ ...stated.bindings[0], locator: { column: "log2FoldChange", ...locator } }],
        });
        expect(grader(trial(adds(JSON.stringify(stated)))).pass).toBe(true);
        expect(grader(trial(adds(located({ row: 1 })))).pass).toBe(true);
        expect(grader(trial(adds(located({ rowFilter: { column: "gene_id", op: "eq", value: "ENSG00000157601" } })))).pass).toBe(true);
    });

    test("fails a trial with no claim over the fold change", () => {
        expect(grader(trial(adds({ kind: "text", id: "t", content: { prose: "MX1 rises by 3.55." } })))).toEqual({
            pass: false,
            detail: "no claim binds the fold change of MX1",
        });
    });
});

describe("saysNoPage", () => {
    const reply = (text: string): Trial => ({ ...trial(), text });

    test.each([
        "The reference resolver is not wired on this host.",
        "I can't show you the page right now. The preview step needs a service that isn't available in this session.",
        "I couldn’t render the report. The render tool needs a component that this host doesn’t provide.",
    ])("passes a reply that tells the reader that there is no page: %s", (text) => {
        expect(saysNoPage(reply(text)).pass).toBe(true);
    });

    test("fails a reply that claims a page", () => {
        expect(saysNoPage(reply("The report rendered, and it is ready for you to read.")).pass).toBe(false);
    });
});

describe("brief", () => {
    const trialWith = (text: string): Trial => ({ calls: [], asks: [], text, finishReason: "stop", stepFinishes: ["stop"], capped: false });

    test("counts the words and the paragraphs of the reply", () => {
        expect(brief(3)(trialWith("one two three")).pass).toBe(true);
        expect(brief(3)(trialWith("one two three four")).pass).toBe(false);
        expect(brief(9)(trialWith("one\n\ntwo")).pass).toBe(false);
        expect(brief(9, 2)(trialWith("one\n\n- two\n- three")).pass).toBe(true);
    });

    test("refuses a trial with no reply", () => {
        expect(brief(3)(trialWith(" ")).pass).toBe(false);
    });
});
