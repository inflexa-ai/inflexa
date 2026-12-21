/**
 * The selection relay of a rendered page, run through the page itself.
 *
 * Each test renders a document, parses the page into a DOM, and runs the relay script of the page against
 * that DOM. The browser gives the selection and the parent window, thus a small fake stands in for those
 * two and records each posted message with its target origin.
 */

import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { z } from "zod";

import type { Block, ClaimBlock, ReportDocument, TextBlock } from "../../contracts/report-blocks.js";
import { REPORT_SELECTION_MESSAGE_TYPE, ReportHostOriginSchema, ReportSelectionMessageSchema } from "../../contracts/report-selection.js";
import { renderReportPage, type RenderOptions } from "../render.js";
import { BLOCK_ID_ATTRIBUTE } from "../views/block-mark.js";
import { runPageScript } from "./page-function.js";

const HOST = ReportHostOriginSchema.parse("https://app.example.com");
const RELAY = { hostOrigin: HOST, reportId: "report-1" };
/** The bounds of the spec, written out, thus a change of a production constant fails these tests. */
const TEXT_BOUND = 2000;
const BLOCK_ID_BOUND = 128;

const citation: ClaimBlock["bindings"][number] = { kind: "citation", idKind: "pmid", id: "12345", raw: "Doe 2020" };
const paragraphs: TextBlock = { kind: "text", id: "t1", content: { prose: "First paragraph.\n\nSecond paragraph." } };
const claim: ClaimBlock = { kind: "claim", id: "c1", content: { prose: "The depth is enough." }, bindings: [citation] };

function documentOf(blocks: Block[]): ReportDocument {
    return { title: "The report title", sections: [{ kind: "section", id: "s", title: "Results", blocks }] };
}

async function pageOf(document: ReportDocument, options: RenderOptions): Promise<string> {
    return (await renderReportPage(document, {}, options))._unsafeUnwrap().html;
}

type Posted = { message: unknown; origin: string };

/** The DOM of one page, and the act of a person who selects a range of it. */
type OpenedPage = {
    readonly document: Document;
    select(start: Node, end: Node, text: string, event?: "pointerup" | "keyup", rangeCount?: number): Posted[];
};

/**
 * Open the page in a DOM and run its relay script. `framed: false` makes the page the top window, thus its
 * parent is the window itself.
 */
function openPage(html: string, { framed }: { framed: boolean } = { framed: true }): OpenedPage {
    const { document, Event } = parseHTML(html);
    const relay = [...document.querySelectorAll("script")].find((script) => script.textContent.includes(REPORT_SELECTION_MESSAGE_TYPE));
    if (relay === undefined) throw new Error("the page holds no selection relay");

    const posted: Posted[] = [];
    let selection: object | null = null;
    const parent = { postMessage: (message: unknown, origin: string) => posted.push({ message, origin }) };
    const window: Record<string, unknown> = { getSelection: () => selection };
    window["parent"] = framed ? parent : window;
    window["postMessage"] = parent.postMessage;
    runPageScript(["window", "document"], [window, document], relay.textContent);

    return {
        document,
        select(start, end, text, event = "pointerup", rangeCount = 1) {
            const range = { startContainer: start, endContainer: end, commonAncestorContainer: commonAncestor(start, end) };
            selection = { rangeCount, toString: () => text, getRangeAt: () => range };
            const before = posted.length;
            document.dispatchEvent(new Event(event));
            return posted.slice(before);
        },
    };
}

function commonAncestor(start: Node, end: Node): Node {
    for (let node: Node | null = start; node !== null; node = node.parentNode) {
        if (node.contains(end)) return node;
    }
    throw new Error("the two nodes share no ancestor");
}

/** The first text node inside the element. */
function textIn(element: Element | null): Node {
    const walk = (node: Node): Node | undefined => {
        if (node.nodeType === 3) return node;
        for (const child of node.childNodes) {
            const found = walk(child);
            if (found !== undefined) return found;
        }
        return undefined;
    };
    const found = element === null ? undefined : walk(element);
    if (found === undefined) throw new Error("the element holds no text");
    return found;
}

function marked(document: Document, id: string): Element[] {
    return [...document.querySelectorAll(`[${BLOCK_ID_ATTRIBUTE}]`)].filter((element) => element.getAttribute(BLOCK_ID_ATTRIBUTE) === id);
}

describe("the selection message contract", () => {
    it("posts the exact message of a valid selection to the configured origin", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs]), { selection: RELAY }));
        const first = textIn(marked(page.document, "t1")[0] ?? null);

        const posted = page.select(first, first, "First paragraph.");

        expect(posted).toEqual([
            {
                message: {
                    type: "inflexa.report-selection",
                    version: 1,
                    reportId: "report-1",
                    kind: "text",
                    blockId: "t1",
                    text: "First paragraph.",
                    truncated: false,
                },
                origin: "https://app.example.com",
            },
        ]);
        expect(ReportSelectionMessageSchema.safeParse(posted[0]?.message).success).toBe(true);
    });

    it("posts at the end of a keyboard selection too", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs]), { selection: RELAY }));
        const first = textIn(marked(page.document, "t1")[0] ?? null);

        expect(page.select(first, first, "First", "keyup").map((post) => post.message)).toEqual([
            { type: "inflexa.report-selection", version: 1, reportId: "report-1", kind: "text", blockId: "t1", text: "First", truncated: false },
        ]);
    });
});

describe("the configured host origin", () => {
    it("holds no selection script when the render has no host origin, and changes no other byte", async () => {
        const document = documentOf([paragraphs, claim]);
        const without = await pageOf(document, {});
        const withOrigin = await pageOf(document, { selection: RELAY });

        expect(without).not.toContain(REPORT_SELECTION_MESSAGE_TYPE);
        expect(() => openPage(without)).toThrow("the page holds no selection relay");
        const relay = [...parseHTML(withOrigin).document.querySelectorAll("script")].find((script) =>
            script.textContent.includes(REPORT_SELECTION_MESSAGE_TYPE),
        );
        expect(withOrigin.replace(`<script>${relay?.textContent ?? ""}</script>`, "")).toBe(without);
    });

    it("fails the render for an origin that did not pass the schema", async () => {
        // A schema with the brand and no check stands for a caller that skipped the check, for example in JavaScript.
        const unchecked = z.string().brand<"ReportHostOrigin">().parse("*");

        await expect(pageOf(documentOf([paragraphs]), { selection: { hostOrigin: unchecked, reportId: "report-1" } })).rejects.toThrow(
            "the report host origin must be one http or https origin",
        );
    });

    it("fails the render for a report id outside printable ASCII", async () => {
        await expect(pageOf(documentOf([paragraphs]), { selection: { hostOrigin: HOST, reportId: "report\u00E9" } })).rejects.toThrow(
            "the report id must be 1 to 128 characters of printable ASCII",
        );
    });

    it("posts nothing when the page is the top window", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs]), { selection: RELAY }), { framed: false });
        const first = textIn(marked(page.document, "t1")[0] ?? null);

        expect(page.select(first, first, "First paragraph.")).toEqual([]);
    });
});

describe("the originating block", () => {
    it("names the text block for a range across two of its paragraphs", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs]), { selection: RELAY }));
        const [first, second] = marked(page.document, "t1");

        const posted = page.select(textIn(first ?? null), textIn(second ?? null), "First paragraph.\n\nSecond paragraph.");

        expect(posted.map((post) => post.message)).toEqual([
            {
                type: "inflexa.report-selection",
                version: 1,
                reportId: "report-1",
                kind: "text",
                blockId: "t1",
                text: "First paragraph.\n\nSecond paragraph.",
                truncated: false,
            },
        ]);
    });

    it("names the section for a range from a text block to a claim block", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs, claim]), { selection: RELAY }));
        const start = textIn(marked(page.document, "t1")[1] ?? null);
        const end = textIn(marked(page.document, "c1")[0] ?? null);

        const posted = page.select(start, end, "Second paragraph. The depth");

        expect(posted.map((post) => post.message)).toEqual([
            {
                type: "inflexa.report-selection",
                version: 1,
                reportId: "report-1",
                kind: "section",
                blockId: "s",
                text: "Second paragraph. The depth",
                truncated: false,
            },
        ]);
    });

    it("posts nothing for a range outside each block", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs]), { selection: RELAY }));
        const title = textIn(page.document.querySelector("h1"));

        expect(page.select(title, title, "The report title")).toEqual([]);
    });

    it("posts nothing for a range of white space alone", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs]), { selection: RELAY }));
        const first = textIn(marked(page.document, "t1")[0] ?? null);

        expect(page.select(first, first, " \n\t ")).toEqual([]);
    });

    it("posts for a block id at the bound, and nothing for a block id one past it", async () => {
        const atBound = "a".repeat(BLOCK_ID_BOUND);
        const pastBound = "b".repeat(BLOCK_ID_BOUND + 1);
        const blocks: Block[] = [
            { kind: "text", id: atBound, content: { prose: "At the bound." } },
            { kind: "text", id: pastBound, content: { prose: "Past the bound." } },
        ];
        const page = openPage(await pageOf(documentOf(blocks), { selection: RELAY }));
        const atText = textIn(marked(page.document, atBound)[0] ?? null);
        const pastText = textIn(marked(page.document, pastBound)[0] ?? null);

        expect(page.select(atText, atText, "At the bound.").map((post) => post.message)).toEqual([
            { type: "inflexa.report-selection", version: 1, reportId: "report-1", kind: "text", blockId: atBound, text: "At the bound.", truncated: false },
        ]);
        expect(page.select(pastText, pastText, "Past the bound.")).toEqual([]);
    });

    it("posts nothing for a selection of two ranges", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs, claim]), { selection: RELAY }));
        const first = textIn(marked(page.document, "t1")[0] ?? null);

        expect(page.select(first, first, "First paragraph.The depth", "pointerup", 2)).toEqual([]);
    });

    it("posts nothing for an id outside printable ASCII, and still posts for a printable id beside it", async () => {
        const unrelayed = ["a\r\nb", "\uFEFFa", "caf\u00E9", "a\u0000b"];
        const blocks: Block[] = [
            ...unrelayed.map((id): Block => ({ kind: "text", id, content: { prose: `Block ${unrelayed.indexOf(id)}.` } })),
            { kind: "text", id: "a b", content: { prose: "Printable." } },
        ];
        const page = openPage(await pageOf(documentOf(blocks), { selection: RELAY }));
        const marks = [...page.document.querySelectorAll(`p[${BLOCK_ID_ATTRIBUTE}]`)];

        for (const [index] of unrelayed.entries()) {
            const text = textIn(marks[index] ?? null);
            expect(page.select(text, text, `Block ${index}.`)).toEqual([]);
        }
        const printable = textIn(marks[unrelayed.length] ?? null);
        expect(page.select(printable, printable, "Printable.").map((post) => post.message)).toEqual([
            { type: "inflexa.report-selection", version: 1, reportId: "report-1", kind: "text", blockId: "a b", text: "Printable.", truncated: false },
        ]);
    });

    it("posts nothing for an id that two blocks share", async () => {
        const blocks: Block[] = [
            { kind: "text", id: "twin", content: { prose: "The text." } },
            { kind: "claim", id: "twin", content: { prose: "The claim." }, bindings: [citation] },
        ];
        const page = openPage(await pageOf(documentOf(blocks), { selection: RELAY }));
        const text = textIn(marked(page.document, "twin")[0] ?? null);

        expect(page.select(text, text, "The text.")).toEqual([]);
    });

    it("keeps a block id with markup as data", async () => {
        const id = "</script><script>window.injected = true</script>";
        const page = openPage(await pageOf(documentOf([{ kind: "text", id, content: { prose: "Marked." } }]), { selection: RELAY }));
        const text = textIn(marked(page.document, id)[0] ?? null);

        expect(page.select(text, text, "Marked.").map((post) => post.message)).toEqual([
            { type: "inflexa.report-selection", version: 1, reportId: "report-1", kind: "text", blockId: id, text: "Marked.", truncated: false },
        ]);
    });
});

describe("the bound of the quoted text", () => {
    it("cuts a long selection at the bound and sets truncated", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs]), { selection: RELAY }));
        const first = textIn(marked(page.document, "t1")[0] ?? null);

        const [posted] = page.select(first, first, "x".repeat(2500));

        expect(posted?.message).toEqual({
            type: "inflexa.report-selection",
            version: 1,
            reportId: "report-1",
            kind: "text",
            blockId: "t1",
            text: "x".repeat(TEXT_BOUND),
            truncated: true,
        });
        expect(ReportSelectionMessageSchema.safeParse(posted?.message).success).toBe(true);
    });

    it("cuts a selection one past the bound", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs]), { selection: RELAY }));
        const first = textIn(marked(page.document, "t1")[0] ?? null);

        const [posted] = page.select(first, first, "x".repeat(TEXT_BOUND + 1));

        expect(posted?.message).toMatchObject({ text: "x".repeat(TEXT_BOUND), truncated: true });
    });

    it("keeps a selection at the bound whole", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs]), { selection: RELAY }));
        const first = textIn(marked(page.document, "t1")[0] ?? null);

        const [posted] = page.select(first, first, "x".repeat(TEXT_BOUND));

        expect(posted?.message).toMatchObject({ text: "x".repeat(TEXT_BOUND), truncated: false });
    });

    it("trims the white space before it applies the bound", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs]), { selection: RELAY }));
        const first = textIn(marked(page.document, "t1")[0] ?? null);

        const [posted] = page.select(first, first, ` \n${"x".repeat(TEXT_BOUND)}\n `);

        expect(posted?.message).toMatchObject({ text: "x".repeat(TEXT_BOUND), truncated: false });
    });

    it("keeps a surrogate pair whole at the cut", async () => {
        const page = openPage(await pageOf(documentOf([paragraphs]), { selection: RELAY }));
        const first = textIn(marked(page.document, "t1")[0] ?? null);
        const lead = "x".repeat(TEXT_BOUND - 1);

        const [posted] = page.select(first, first, `${lead}\u{1F600}tail`);

        expect(posted?.message).toMatchObject({ text: lead, truncated: true });
    });
});
