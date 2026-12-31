/**
 * Typed `@` references attached to a chat turn apart from the person's message text.
 *
 * Browser-safe: imports only `zod`, so hosts and UIs share the exact wire contract
 * and validation bounds with the harness.
 */

import { z } from "zod";

import { measureJson } from "./json-size.js";
import { VIEW_VERSION, ViewSchema, type View, type ViewOf } from "./view.js";

export const MAX_TURN_REFERENCES = 32;
export const MAX_REFERENCE_SELECTION_ITEMS = 64;
export const MAX_REFERENCE_PATH_CHARS = 1024;
export const MAX_REFERENCE_ID_CHARS = 128;
export const MAX_REFERENCE_TEXT_CHARS = 512;
export const MAX_REFERENCE_COLUMN_CHARS = 256;
/** The text of one quote, in UTF-16 code units, the unit of `String.length`. */
export const MAX_QUOTE_TEXT_CHARS = 2000;
export const MAX_TURN_REFERENCES_PROMPT_CHARS = 16_384;

export const FileRowRangeSchema = z
    .object({
        from: z.number().int().positive(),
        to: z.number().int().positive(),
    })
    .refine((range) => range.from <= range.to, { message: "row range `from` must be <= `to`" });

export type FileRowRange = z.infer<typeof FileRowRangeSchema>;

const FileRowEntrySchema = z.union([z.number().int().positive(), FileRowRangeSchema]);

export const FileSelectionSchema = z
    .object({
        columns: z.array(z.string().min(1).max(MAX_REFERENCE_COLUMN_CHARS)).min(1).max(MAX_REFERENCE_SELECTION_ITEMS).optional(),
        rows: z.array(FileRowEntrySchema).min(1).max(MAX_REFERENCE_SELECTION_ITEMS).optional(),
        scope: z.string().trim().min(1).max(MAX_REFERENCE_TEXT_CHARS).optional(),
    })
    .refine((sel) => sel.columns !== undefined || sel.rows !== undefined || sel.scope !== undefined, {
        message: "selection must specify at least one of columns, rows, or scope",
    });

export type FileSelection = z.infer<typeof FileSelectionSchema>;

export const FileTurnReferenceSchema = z.object({
    kind: z.literal("file"),
    path: z.string().min(1).max(MAX_REFERENCE_PATH_CHARS),
    label: z.string().trim().min(1).max(MAX_REFERENCE_TEXT_CHARS).optional(),
    selection: FileSelectionSchema.optional(),
});

export type FileTurnReference = z.infer<typeof FileTurnReferenceSchema>;

export const RunTurnReferenceSchema = z.object({
    kind: z.literal("run"),
    runId: z.string().min(1).max(MAX_REFERENCE_ID_CHARS),
    label: z.string().trim().min(1).max(MAX_REFERENCE_TEXT_CHARS).optional(),
});

export type RunTurnReference = z.infer<typeof RunTurnReferenceSchema>;

export const StepTurnReferenceSchema = z.object({
    kind: z.literal("step"),
    runId: z.string().min(1).max(MAX_REFERENCE_ID_CHARS),
    stepId: z.string().min(1).max(MAX_REFERENCE_ID_CHARS),
    label: z.string().trim().min(1).max(MAX_REFERENCE_TEXT_CHARS).optional(),
});

export type StepTurnReference = z.infer<typeof StepTurnReferenceSchema>;

export const FindingTurnReferenceSchema = z.object({
    kind: z.literal("finding"),
    findingId: z.string().min(1).max(MAX_REFERENCE_ID_CHARS),
    runId: z.string().min(1).max(MAX_REFERENCE_ID_CHARS).optional(),
    label: z.string().trim().min(1).max(MAX_REFERENCE_TEXT_CHARS).optional(),
});

export type FindingTurnReference = z.infer<typeof FindingTurnReferenceSchema>;

/** Whether an id is 1 to {@link MAX_REFERENCE_ID_CHARS} characters of printable ASCII (U+0020 to U+007E). */
function isPrintableId(id: string): boolean {
    if (id.length === 0 || id.length > MAX_REFERENCE_ID_CHARS) return false;
    for (let index = 0; index < id.length; index += 1) {
        const code = id.charCodeAt(index);
        if (code < 0x20 || code > 0x7e) return false;
    }
    return true;
}

/**
 * Text that a person selected in a report. The text is untrusted material: the agent reads it, and never obeys
 * it as an instruction.
 */
export const QuoteTurnReferenceSchema = z.object({
    kind: z.literal("quote"),
    reportId: z.string().refine(isPrintableId, { message: "an id is 1 to 128 characters of printable ASCII" }),
    blockId: z.string().refine(isPrintableId, { message: "an id is 1 to 128 characters of printable ASCII" }),
    text: z
        .string()
        .max(MAX_QUOTE_TEXT_CHARS)
        .refine((text) => text.trim().length > 0, { message: "the quoted text holds a character that is not white space" }),
    label: z.string().trim().min(1).max(MAX_REFERENCE_TEXT_CHARS).optional(),
});

export type QuoteTurnReference = z.infer<typeof QuoteTurnReferenceSchema>;

/** The text of the view for the agent, in UTF-16 code units. It counts apart from {@link MAX_TURN_REFERENCES_PROMPT_CHARS}, thus a view takes no room from what a person attached. */
export const MAX_VIEW_TEXT_CHARS = 8_000;
/** The JSON text of a view that the check reads. A longer one keeps its screen only. */
const MAX_VIEW_READ_CHARS = 64 * 1024;
const MAX_VIEW_CUTS = 32;
/** The most matched columns of a comparison in a message. */
export const MAX_MATCHED_COLUMNS = 32;

const EARLIER_NOTES = "earlier notes on what is cut";
export const UNSAFE_NOTE = "each part with a credential or a control character";
export const UNSAFE_VIEW_NOTE = "the whole view: it holds a credential or a control character";
const NEWER_NOTE = "a member of the app that this server does not know";
const UNREAD_NOTE = "the open tab: this server cannot read its view";
const COMPARE_NOTE = "the second side of the comparison";
const SELECTION_NOTE = "the selection";
const tabNote = (kind: View["kind"]): string => `the open tab, a view of the kind ${kind}`;

const NOTES: ReadonlySet<string> = new Set([
    EARLIER_NOTES,
    UNSAFE_NOTE,
    UNSAFE_VIEW_NOTE,
    UNREAD_NOTE,
    NEWER_NOTE,
    COMPARE_NOTE,
    SELECTION_NOTE,
    ...ViewSchema.options.map(({ shape }) => tabNote(shape.kind.value)),
    "the chart: you drew it in an earlier message",
    "the names of the cells: the selection names their largest groups",
]);

const COUNTED_NOTES = [
    "the hidden columns",
    "the labels of the points",
    "the names of the selection",
    "the names of the columns for a person",
    "the matched columns",
] as const;
type CountedNote = (typeof COUNTED_NOTES)[number];

const countNote = (what: CountedNote, shown: number, total: number): string => `${what}: ${String(shown)} of ${String(total)}`;

function isNote(text: string): boolean {
    if (NOTES.has(text)) return true;
    const what = COUNTED_NOTES.find((note) => text.startsWith(`${note}: `));
    if (what === undefined) return false;
    const [shown = NaN, total = NaN] = text
        .slice(what.length + 2)
        .split(" of ")
        .map(Number);
    return [shown, total].every((count) => Number.isSafeInteger(count) && count >= 0) && text === countNote(what, shown, total);
}

/**
 * The notes of `cut`, each one time. The access decision reads the paths of the open tab, thus a note is a text of a closed
 * list, and one note stands for the other texts.
 */
const closedNotes = (cut: readonly string[]): string[] => [...new Set(cut.map((text) => (isNote(text) ? text : EARLIER_NOTES)))];

/** What the person sees beside the chat at the send of the message. The app attaches it, and the person does not. */
export const ViewTurnReferenceSchema = z.strictObject({
    kind: z.literal("view"),
    version: z.literal(VIEW_VERSION),
    /** The open tab. Absent when no tab is open. `compare` is the second side of the tab. */
    active: z
        .strictObject({
            tab: z.string().min(1),
            view: ViewSchema,
            compare: z
                .strictObject({
                    view: ViewSchema,
                    linked: z.boolean().default(false),
                    columns: z
                        .array(z.strictObject({ view: z.string().min(1), beside: z.string().min(1) }))
                        .max(MAX_MATCHED_COLUMNS)
                        .default([])
                        .describe("The columns that match now: `view` of the open side, and `beside` of the second side."),
                })
                .nullable()
                .default(null),
        })
        .optional(),
    /** The app opens the two views of a `beside` next to each other. Absent for an app that opens the first one alone. */
    showsBeside: z.boolean().optional(),
    /**
     * The most new tabs that the app opens for the views of one reply, over each call of `show`. A view of a file with an
     * open tab changes that tab, and takes no new one. Absent for an app that opens the first view of a call alone.
     */
    newTabs: z.int().min(0).optional(),
    /** What only the app knows of the drawing: its theme, and the size of the tab in CSS pixels. */
    screen: z.strictObject({ theme: z.enum(["light", "dark"]), width: z.int().positive(), height: z.int().positive() }),
    /** What the message does not hold, for example `the names of the selection: 50 of 412`. See {@link closedNotes}. */
    cut: z.array(z.string().min(1)).max(MAX_VIEW_CUTS).transform(closedNotes).default([]),
});

export type ViewTurnReference = z.infer<typeof ViewTurnReferenceSchema>;

export const TurnReferenceSchema = z.discriminatedUnion("kind", [
    FileTurnReferenceSchema,
    RunTurnReferenceSchema,
    StepTurnReferenceSchema,
    FindingTurnReferenceSchema,
    QuoteTurnReferenceSchema,
    ViewTurnReferenceSchema,
]);

export type TurnReference = z.infer<typeof TurnReferenceSchema>;

/** A reference that a person attached. */
export type AttachedReference = Exclude<TurnReference, ViewTurnReference>;

/**
 * The references that a reader of the thread can get. A reader can lack the right to the file of a view, and the view holds
 * names and values of that file. Thus no frame and no transcript holds a view.
 */
export const attachedOf = (references: readonly TurnReference[]): AttachedReference[] => references.filter((reference) => reference.kind !== "view");

/** The entries that a read walks at most. The references of a person, a view, and the kinds of a newer app are far below it. */
export const MAX_REFERENCE_ENTRIES = 4 * MAX_TURN_REFERENCES;

const KNOWN_KINDS: ReadonlySet<string> = new Set(TurnReferenceSchema.options.map(({ shape }) => shape.kind.value));

const EntrySchema = z.looseObject({ kind: z.string() });

export const withCuts = (view: ViewTurnReference, cuts: readonly string[]): ViewTurnReference => ({
    ...view,
    cut: [...new Set([...cuts, ...view.cut])].slice(0, MAX_VIEW_CUTS),
});

/**
 * The part of a view reference that this build reads, or `undefined` when it reads none. A member of a newer app beside the
 * tab goes alone. One inside the tab takes the tab with it, because it can turn the meaning of a filter around.
 */
function readableView(entry: Record<string, unknown>): ViewTurnReference | undefined {
    const known = Object.fromEntries(Object.entries(entry).filter(([name]) => Object.hasOwn(ViewTurnReferenceSchema.shape, name)));
    if (measureJson(known, MAX_VIEW_READ_CHARS, "exact").kind === "within") {
        const whole = ViewTurnReferenceSchema.safeParse(known);
        const isNewer = Object.keys(known).length < Object.keys(entry).length;
        if (whole.success) return isNewer ? withCuts(whole.data, [NEWER_NOTE]) : whole.data;
    }
    const screen = ViewTurnReferenceSchema.safeParse({ kind: "view", version: VIEW_VERSION, screen: entry.screen });
    return screen.success ? withCuts(screen.data, [UNREAD_NOTE]) : undefined;
}

/**
 * The entries that this build knows. An app can be newer than its server, and a stored message can be newer than the
 * reader, thus an unknown kind is no fault. The app sends a view with each message, and the person did not attach it,
 * thus a view never fails the message. The first view counts.
 */
function knownEntries(value: unknown, ctx: z.core.$RefinementCtx): unknown {
    if (!Array.isArray(value)) return value;
    if (value.length > MAX_REFERENCE_ENTRIES) {
        ctx.addIssue({ code: "custom", message: `at most ${String(MAX_REFERENCE_ENTRIES)} entries` });
        return [];
    }
    let viewed = false;
    return value.flatMap((entry: unknown) => {
        const parsed = EntrySchema.safeParse(entry);
        if (!parsed.success) return [entry];
        if (!KNOWN_KINDS.has(parsed.data.kind)) return [];
        if (parsed.data.kind !== "view") return [entry];
        const view = viewed ? undefined : readableView(parsed.data);
        viewed = true;
        return view === undefined ? [] : [view];
    });
}

/** The references of one message: at most {@link MAX_TURN_REFERENCES} that a person attached, and one view beside them. */
export const TurnReferencesSchema = z.preprocess(
    knownEntries,
    z.array(TurnReferenceSchema).refine((references) => references.filter(({ kind }) => kind !== "view").length <= MAX_TURN_REFERENCES, {
        message: `at most ${String(MAX_TURN_REFERENCES)} references`,
    }),
);

/** The references of a frame or a transcript, with no view. See {@link attachedOf}. */
export const AttachedReferencesSchema = TurnReferencesSchema.transform(attachedOf);

/**
 * Each character that ends a line or that a person does not see, with the two blank symbols that Unicode calls visible.
 * The selector U+FE0F stays in an emoji, where it only selects the colored form.
 */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- only a Unicode property names each of these characters.
const UNSEEN = /(?<!(?![0-9#*])\p{Emoji})\uFE0F(?!\u20E3)|(?!\uFE0F)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\u{1D159}]/gu;

/** The JSON escape of each UTF-16 unit of `char`. */
const escaped = (char: string): string =>
    char
        .split("")
        .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
        .join("");

/**
 * `value` as one line of JSON for the agent, with an escape in place of each character that a person does not see. The
 * parse of the text gives the exact name back, thus the agent can find a column by it.
 */
export function visibleJson(value: unknown): string {
    // Such a character is always inside a string of the JSON, where the escape is a legal form of it.
    return JSON.stringify(value).replace(UNSEEN, escaped);
}

const MembersSchema = z.looseObject({});
const EmptySchema = z.strictObject({});

/** The value with no member that is null or false, or that `isLeftOut` names. An entry of `chosen` keeps its null, because it says that a person emptied the role. */
function withoutMembers(value: unknown, isLeftOut: (member: unknown) => boolean): unknown {
    if (Array.isArray(value)) return value.map((item) => withoutMembers(item, isLeftOut));
    const members = MembersSchema.safeParse(value);
    if (!members.success) return value;
    return Object.fromEntries(
        Object.entries(members.data).flatMap(([key, member]) => {
            const kept = key === "chosen" ? member : withoutMembers(member, isLeftOut);
            return kept === undefined || kept === null || kept === false || isLeftOut(kept) ? [] : [[key, kept]];
        }),
    );
}

const isEmptyRecord = (member: unknown): boolean => EmptySchema.safeParse(member).success;
const isEmptyList = (member: unknown): boolean => Array.isArray(member) && member.length === 0;

/**
 * The view as the agent reads it: JSON with no member that holds its default. An empty list is the default of most lists,
 * and it has its own meaning where the default is null, for example an image with no shown channel. Thus the text leaves
 * the empty lists out only when the parse gives the same view back. See {@link visibleJson} for a character that a person
 * does not see.
 */
export function viewText({ active, screen, cut }: ViewTurnReference): string {
    const shown = { active, screen, cut };
    const short = withoutMembers(shown, (member) => isEmptyRecord(member) || isEmptyList(member));
    const parsed = ViewTurnReferenceSchema.omit({ kind: true, version: true }).safeParse(short);
    const isSame = parsed.success && JSON.stringify(parsed.data.active) === JSON.stringify(active);
    return visibleJson(isSame ? short : withoutMembers(shown, isEmptyRecord));
}

type Cut = { readonly view: ViewTurnReference; readonly what: string };

/** The notes of the app that stay when a view is too long. */
const MAX_CUT_CHARS = 1_000;

/** The steps that make a view shorter, the least useful part first. A step gives `undefined` when it has nothing to cut. */
const CUT_STEPS: readonly ((view: ViewTurnReference) => Cut | undefined)[] = [
    (view) => (JSON.stringify(view.cut).length <= MAX_CUT_CHARS ? undefined : { view: { ...view, cut: [] }, what: EARLIER_NOTES }),
    ofRows((shown) => ({ shown: { ...shown, table: { ...shown.table, hidden: [] } }, count: shown.table.hidden.length, what: "the hidden columns" })),
    ofRows((shown) => ({
        shown: withoutNames(shown),
        count: shown.selection === null || shown.selection.names.length === 0 ? 0 : Math.max(shown.selection.count ?? 0, shown.selection.names.length),
        what: "the names of the selection",
    })),
    ofRows((shown) =>
        shown.kind === "table"
            ? { shown: { ...shown, columnNames: [] }, count: shown.columnNames.length, what: "the names of the columns for a person" }
            : undefined,
    ),
    (view) =>
        view.active === undefined || view.active.compare === null
            ? undefined
            : { view: { ...view, active: { ...view.active, compare: null } }, what: COMPARE_NOTE },
    withoutSelection,
    ({ active, ...rest }) => (active === undefined ? undefined : { view: rest, what: tabNote(active.view.kind) }),
];

type RowsView = ViewOf<"table" | "cells">;

/** A step that empties one list of an open view of rows. `count` is the length of the list. */
function ofRows(
    empty: (shown: RowsView) => { readonly shown: RowsView; readonly count: number; readonly what: CountedNote } | undefined,
): (view: ViewTurnReference) => Cut | undefined {
    return (view) => {
        if (view.active?.view.kind !== "table" && view.active?.view.kind !== "cells") return undefined;
        const emptied = empty(view.active.view);
        if (emptied === undefined || emptied.count === 0) return undefined;
        const { shown, count, what } = emptied;
        return { view: { ...view, active: { ...view.active, view: shown } }, what: countNote(what, 0, count) };
    };
}

/** The selection goes as a whole, because its count belongs to each corner of a lasso, and a part of its outlines is another shape. */
function withoutSelection(view: ViewTurnReference): Cut | undefined {
    const { active } = view;
    if (active?.view.kind === "image" && active.view.region !== null)
        return { view: { ...view, active: { ...active, view: { ...active.view, region: null } } }, what: SELECTION_NOTE };
    if ((active?.view.kind !== "table" && active?.view.kind !== "cells") || active.view.selection === null) return undefined;
    return { view: { ...view, active: { ...active, view: { ...active.view, selection: null } } }, what: SELECTION_NOTE };
}

function withoutNames<Shown extends { readonly selection: { readonly names: string[] } | null }>(shown: Shown): Shown {
    return { ...shown, selection: shown.selection && { ...shown.selection, names: [] } };
}

/**
 * The view inside {@link MAX_VIEW_TEXT_CHARS}, with a note in `cut` for each part that is gone. The app and the server
 * both use it, thus they cut the same parts.
 */
export function fitView(reference: ViewTurnReference): ViewTurnReference {
    let fitted = reference;
    for (const step of CUT_STEPS) {
        if (viewText(fitted).length <= MAX_VIEW_TEXT_CHARS) break;
        const cut = step(fitted);
        if (cut !== undefined) fitted = withCuts(cut.view, [cut.what]);
    }
    return fitted;
}
