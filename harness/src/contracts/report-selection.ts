/**
 * The selection message that a framed report page posts to its host, and the origin that it posts to.
 *
 * Browser-safe: imports only `zod`, so a host validates a message with the exact schema and bounds of the
 * page that sent it.
 *
 * A host accepts a message only when `event.origin` is the origin that serves the page, `event.source` is the
 * window of its frame, and `reportId` is the report session that it opened. The frame can navigate to a
 * different document, and one origin serves each report session, thus the origin and the window alone do not
 * name the sender. A page with an opaque origin (a `sandbox` policy without `allow-same-origin`) posts with
 * `event.origin === "null"`, like any other opaque document in that frame. Thus a host cannot authenticate
 * such a message, and it must not accept it.
 */

import { z } from "zod";

export const REPORT_SELECTION_MESSAGE_TYPE = "inflexa.report-selection";
export const REPORT_SELECTION_MESSAGE_VERSION = 1;
/** In UTF-16 code units, the unit of `String.length`. */
export const MAX_REPORT_SELECTION_TEXT_CHARS = 2000;
/** In UTF-16 code units, for `blockId` and `reportId`. The page sends no message for a block whose id is longer. */
export const MAX_REPORT_SELECTION_ID_CHARS = 128;

/**
 * Whether an id is 1 to {@link MAX_REPORT_SELECTION_ID_CHARS} characters of printable ASCII (U+0020 to U+007E).
 *
 * The markup escapes `& < > " '` and the parser decodes them, thus such an id reads back from an attribute
 * unchanged. An id with any other character reads back with a character outside that range: the parser turns
 * a CR into LF and a NUL into U+FFFD, the UTF-8 write turns a lone surrogate into U+FFFD, and U+FEFF stays.
 * Thus the page names a block only by such an id, and no other id reads back as one.
 */
export function isSelectionId(id: string): boolean {
    if (id.length === 0 || id.length > MAX_REPORT_SELECTION_ID_CHARS) {
        return false;
    }
    for (let index = 0; index < id.length; index += 1) {
        const code = id.charCodeAt(index);
        if (code < 0x20 || code > 0x7e) {
            return false;
        }
    }
    return true;
}

export const ReportSelectionKindSchema = z.enum(["text", "claim", "metric", "table", "chart", "figure", "citation", "section"]);

export type ReportSelectionKind = z.infer<typeof ReportSelectionKindSchema>;

export const ReportSelectionMessageSchema = z.strictObject({
    type: z.literal(REPORT_SELECTION_MESSAGE_TYPE),
    version: z.literal(REPORT_SELECTION_MESSAGE_VERSION),
    reportId: z.string().refine(isSelectionId, { message: "an id is 1 to 128 characters of printable ASCII" }),
    kind: ReportSelectionKindSchema,
    blockId: z.string().refine(isSelectionId, { message: "an id is 1 to 128 characters of printable ASCII" }),
    text: z
        .string()
        .max(MAX_REPORT_SELECTION_TEXT_CHARS)
        .refine((text) => text.trim().length > 0, { message: "the quoted text holds a character that is not white space" }),
    truncated: z.boolean(),
});

export type ReportSelectionMessage = z.infer<typeof ReportSelectionMessageSchema>;

/** Whether the text is exactly one `http` or `https` origin: no path, query, fragment, or credentials. */
function isWebOrigin(text: string): boolean {
    if (!URL.canParse(text)) {
        return false;
    }
    const url = new URL(text);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === text;
}

/**
 * The origin of the host that frames a report page. The page posts each selection to this origin alone.
 * The brand makes an unchecked string unrepresentable where a render takes the origin.
 */
export const ReportHostOriginSchema = z
    .string()
    .refine(isWebOrigin, { message: "the report host origin must be one http or https origin" })
    .brand<"ReportHostOrigin">();

export type ReportHostOrigin = z.infer<typeof ReportHostOriginSchema>;
