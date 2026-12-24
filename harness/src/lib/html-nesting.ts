import { Parser } from "htmlparser2";

/** The nesting bound of an HTML document. Blink caps its parser DOM depth at the same number. */
export const MAX_HTML_NESTING = 512;

/**
 * The deepest element nesting of an HTML document, at most one more than {@link MAX_HTML_NESTING}: the scan stops there.
 * A deep document with stray end tags holds the parse of linkedom for minutes, and a parse is synchronous, thus no
 * deadline can stop it. The caller must refuse such a document before the parse.
 */
export function htmlNestingDepth(html: string): number {
    let depth = 0;
    let max = 0;
    // linkedom parses with this parser and these options. Another reader of the tags disagrees with it on some input,
    // and hostile HTML then hides its nesting from the bound.
    const parser = new Parser(
        {
            onopentag() {
                depth += 1;
                max = Math.max(max, depth);
                if (max > MAX_HTML_NESTING) parser.pause();
            },
            onclosetag() {
                depth -= 1;
            },
        },
        { lowerCaseAttributeNames: false, decodeEntities: true, xmlMode: false },
    );
    parser.write(html);
    return max;
}
