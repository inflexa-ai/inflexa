/**
 * `show`: the person gets files, each as a view, or a stored plan.
 *
 * The harness gives a card, and the app decides where a view shows. The first view of a call carries the change of the
 * agent, thus an app with views shows it at once. Each other one is a card that the person opens.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { readOpenViews } from "../../app/open-view.js";
import { analysisScopeOf } from "../../auth/types.js";
import { PLAN_ID_RE } from "../../contracts/schemas/chat-parts.js";
import { parseStructureUrl } from "../../contracts/structure-source.js";
import type { FileView } from "../../contracts/view.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { TOOL_OUTPUT_KEEP_MAX } from "../../loop/tool-output.js";
import { buildPlanCardData, figureCard, fileReferenceCard, liveViewOf, MAX_FILES, structureCard } from "../../memory/card-builders.js";
import type { ResolveReportAsset } from "../../report-render/assets.js";
import { createDrawView } from "../../report-render/picture.js";
import type { ViewFacts } from "../../report-render/view-facts.js";
import type { PlanRowQuerier } from "../../state/plans.js";
import type { AskDataReader } from "../../workspace/data-reader.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { defineTool, withToolResultImages, type Tool, type ToolError, type ToolResultImage } from "../define-tool.js";
import { askAlterations } from "./ask-alterations.js";
import { askTable } from "./ask-table.js";
import { calledView, KINDS, lostRight, readCalledView, type CalledView, type ViewDeps } from "./called-view.js";
import { drawView, type DrawnView } from "./draw-view.js";

/** What the person got. The reply of the agent says this and no more. */
export type PersonGot = "they can see it" | typeof APART | typeof LINKED | typeof IN_A_TAB | typeof IN_THEIR_TAB | typeof A_CARD | typeof A_PLAIN_CARD;
/** The app changes the open tab in place, and the person can look at another one by now. */
const IN_THEIR_TAB = "it changed in the tab that they had open: say that it changed, not that it is open";
/** The app opens a new view behind the tab that the person looks at, and marks it with a dot. */
export const IN_A_TAB = "it is ready in a tab beside the chat, and another tab can be in front of it: say that it is ready, not that it is open";
const BESIDE = "the two views are ready beside each other in one tab, and another tab can be in front of it: say that they are ready, not that they are open";
export const APART = `${BESIDE}. This call links no filters, and the person can link them there`;
export const LINKED = `${BESIDE}. The filters of the two are linked`;
export const A_CARD = "a card: nothing is open until they open it";
const A_PLAIN_CARD = "a card of the plain file: nothing is open until they open it, and it shows nothing of what you set, thus do not say that it does";

/**
 * What one view of a call gives. A client with no views, for example a terminal, opens the file of a card with another
 * program. Only the picture of a chart shows there what the agent set.
 */
export function personGotOf({
    isFirst,
    hasViews,
    isOpen,
    isPlain,
    isChart,
    beside,
}: Readonly<Record<"isFirst" | "hasViews" | "isOpen" | "isPlain" | "isChart", boolean>> & { readonly beside?: "apart" | "linked" }): PersonGot {
    if (!hasViews) return isPlain || isChart ? A_CARD : A_PLAIN_CARD;
    if (beside !== undefined) return beside === "linked" ? LINKED : APART;
    if (!isFirst) return A_CARD;
    if (!isOpen) return IN_A_TAB;
    // The app brings the tab of an open file to the front for a view that changes nothing.
    return isPlain ? "they can see it" : IN_THEIR_TAB;
}

type ShownView = {
    readonly path: string;
    readonly personGot: PersonGot;
    /** The numbers of the picture of a chart. */
    readonly facts?: ViewFacts;
    /** Why the agent gets no picture of a chart that the person has open. */
    readonly noPicture?: string;
};

export type ShowOutput = { readonly shown: false; readonly reason: string } | { readonly shown: true; readonly views?: readonly ShownView[] };

const ShowInputSchema = z
    .object({
        views: z
            .array(
                z.object({
                    view: z
                        .looseObject({ kind: z.enum(KINDS), path: z.string() })
                        .describe("The same View as in `look`: `kind`, `path`, and only the members that you set."),
                    title: z.string().optional().describe("What a person reads over the card, or under a file of a gallery."),
                }),
            )
            .min(1)
            .max(MAX_FILES)
            .optional()
            .describe("The first one opens where the app can open it, and the others are cards. Files with no member set make one gallery."),
        beside: z
            .enum(["apart", "linked"])
            .optional()
            .describe(
                "Opens exactly two views beside each other. `linked` joins their filters: use it only when the person asked to link or to filter both together, and else `apart`.",
            ),
        plan: z.string().regex(PLAN_ID_RE).optional().describe("The plan of a planner report, or of a run, by its id. Do not write its steps again."),
    })
    .refine(({ views, plan }) => (views === undefined) !== (plan === undefined), { message: "Give `views` or `plan`." });

/** The type, the id, the provenance, and the names of the members of a stored card. */
const CARD_FRAME_CHARS = 1_000;
const TOO_LARGE_FOR_A_CARD =
    "the view is too large for a card, with the filters that the person has open; use fewer names or outlines in `filters`, or a saved region";

const liveChars = ({ view, update }: CalledView): number => JSON.stringify(liveViewOf(view, update)).length;

type ShowDeps = {
    readonly pool: PlanRowQuerier;
    readonly workspaceFs: WorkspaceFilesystem;
    readonly resolveAsset: ResolveReportAsset;
    /** Absent: the host has no data reader. */
    readonly askDataReader?: AskDataReader;
};

type Asked = NonNullable<z.infer<typeof ShowInputSchema>["views"]>[number];
/** One view of a call that is ready to show. A structure of AlphaFold DB has a URL and no path. */
type Ready = { readonly path: string; readonly title: string | undefined } & (
    | { readonly kind: "structure"; readonly source: NonNullable<ReturnType<typeof parseStructureUrl>> }
    | { readonly kind: "chart"; readonly called: CalledView; readonly drawn: DrawnView }
    | { readonly kind: "file"; readonly called: CalledView; readonly noPicture?: string }
);

export function createShowTool({ pool, workspaceFs, resolveAsset, askDataReader }: ShowDeps): Tool<z.infer<typeof ShowInputSchema>, ShowOutput> {
    const draw = createDrawView(resolveAsset);
    const refused = (reason: string): Result<ShowOutput, ToolError> => ok({ shown: false, reason });

    /** The view of the call with its picture. The error is a sentence for the agent. `read` takes each view whose files the draw reads. */
    async function readyView(
        { view: named, title }: Asked,
        deps: ViewDeps,
        read: FileView[],
        signal: AbortSignal,
        heldChars: number,
    ): Promise<Result<Ready, string>> {
        const { path } = named;
        const parsed = readCalledView(named);
        if (parsed.isErr()) return err(parsed.error);
        const source = named.kind === "structure" ? parseStructureUrl(path) : null;
        if (source !== null) return ok({ kind: "structure", path, title, source });
        if (path.includes("://")) return err(`${path}: only a model file of AlphaFold DB shows by its URL; download the file, then give its path`);
        const called = await calledView(parsed.value, deps);
        if (called.isErr()) return err(called.error);
        const { view, isOpen } = called.value;
        read.push(view);
        const besideChars = liveChars(called.value) + heldChars + CARD_FRAME_CHARS;
        if (besideChars > TOOL_OUTPUT_KEEP_MAX) return err(TOO_LARGE_FOR_A_CARD);
        if (view.kind !== "table" || view.chart === null || view.form === "table") return ok({ kind: "file", path, title, called: called.value });
        const { session } = deps;
        const ask = askDataReader && askAlterations({ readAccess: workspaceFs.readAccess, askDataReader }, { session, signal });
        const table = askDataReader && askTable({ readAccess: workspaceFs.readAccess, askDataReader }, { session, signal });
        const drawn = await drawView(view, title, { workspaceFs, session, draw, signal, ask, askTable: table }, besideChars);
        if (drawn.isOk()) return ok({ kind: "chart", path, title, called: called.value, drawn: drawn.value });
        // The app draws the open file itself, also one that is too large for this picture.
        if (isOpen && drawn.error.kind !== "wrong_view") return ok({ kind: "file", path, title, called: called.value, noPicture: drawn.error.reason });
        return err(drawn.error.reason);
    }

    return defineTool({
        id: "show",
        description:
            "Show the person files, each as a `view`, or a stored plan by its id. Show the one view that answers, or the files that they asked for. `personGot` says what the person got: say no more than that. " +
            "For a chart you also get its picture and its `facts`: when a person cannot read it, show it again, corrected. " +
            "GMT gene sets are a named table, Sets, with gene as the element and set as the group of an UpSet chart. " +
            "For a structure of AlphaFold DB, `path` is the `pdbUrl` or the `cifUrl` that `alphafold_prediction` gave. " +
            "Your own words, code, and a small table go into the reply. To chart numbers that are in no file, write them into a CSV with `run_script`, then show the CSV with a `chart`: an SVG is a picture with no values. " +
            "Write an SVG only for a diagram, or for a chart that no type of `look` draws. An image link in the reply does not work.",
        inputSchema: ShowInputSchema,
        view: "none",
        describeCall: ({ views = [], plan }) => plan ?? (views.length === 1 ? (views[0]?.view.path ?? "") : `${String(views.length)} files`),
        execute: async ({ views = [], beside, plan }, ctx): Promise<Result<ShowOutput, ToolError>> => {
            const { session, signal, invocationId } = ctx;
            const source = session.provenance;
            if (beside !== undefined && (views.length !== 2 || views.some(({ view }) => view.kind === "structure" && parseStructureUrl(view.path) !== null)))
                return refused("`beside` takes exactly two views of files, and no plan and no structure of AlphaFold DB; nothing was shown");
            if (plan !== undefined) {
                const scope = { analysisId: analysisScopeOf(session.scope).analysisId, viewer: { userId: session.identity.user } };
                const card = unwrapOrThrow(await buildPlanCardData(pool, plan, scope));
                if (card === null) return refused("no plan has this id any more; make a new one, because the same id fails again");
                await ctx.emit({ type: "data-plan", source, data: card });
                return ok({ shown: true });
            }

            const open = await readOpenViews(workspaceFs.readAccess, ctx);
            const deps: ViewDeps = { readAccess: workspaceFs.readAccess, session, open };
            const ready: Ready[] = [];
            const read: FileView[] = [];
            let failure: string | undefined;
            const inOrder = [...views.entries()];
            // The card of the first view holds the second one too, thus the second one tells its size first.
            for (const [index, asked] of beside === undefined ? inOrder : inOrder.reverse()) {
                const [other] = beside === undefined ? [] : ready;
                const heldChars = other === undefined || other.kind === "structure" ? 0 : liveChars(other.called);
                const one = await readyView(asked, { ...deps, isBeside: beside !== undefined && index === 1 }, read, signal, heldChars);
                if (one.isErr()) {
                    failure = one.error;
                    break;
                }
                ready.push(one.value);
            }
            if (beside !== undefined) ready.reverse();
            // A refusal of a draw can hold a text of the file too, for example the names of its columns.
            const counted = ready.flatMap((one) => (one.kind === "chart" ? (one.drawn.counted ?? []) : []));
            const lost = await lostRight(read, deps, counted);
            if (lost !== undefined) return refused(lost);
            // A part of the answer can mislead, thus one view that fails shows none.
            if (failure !== undefined) return refused(views.length === 1 ? failure : `${failure}; nothing was shown`);

            const files = ready.flatMap((one) => (one.kind === "file" && one.called.isPlain ? [one] : []));
            if (beside === undefined && files.length > 1 && files.length === ready.length) {
                const data = fileReferenceCard(
                    undefined,
                    files.map(({ title, called }) => ({ ...called.entry, caption: title })),
                );
                await ctx.emit({ type: "data-file-reference", source, data });
                return ok({ shown: true, views: files.map(({ path }) => ({ path, personGot: A_CARD })) });
            }

            const second = beside === undefined ? undefined : ready.flatMap((one) => (one.kind === "structure" ? [] : [one.called]))[1];
            const besideLive = second && { ...second, isLinked: beside === "linked" };
            const shown: ShownView[] = [];
            const pictures: ToolResultImage[] = [];
            for (const [index, one] of ready.entries()) {
                if (one.kind === "structure") {
                    await ctx.emit({ type: "data-presentation", source, data: structureCard(one.source, one.title) });
                    shown.push({ path: one.path, personGot: A_CARD });
                    continue;
                }
                const { view, update, entry } = one.called;
                const isFirst = index === 0;
                const live = { liveView: isFirst ? liveViewOf(view, update, besideLive) : liveViewOf(view), callId: `${invocationId}:${String(index)}` };
                const personGot = personGotOf({
                    isFirst,
                    hasViews: open !== undefined,
                    isOpen: one.called.isOpen,
                    isPlain: one.called.isPlain,
                    isChart: one.kind === "chart",
                    beside: open?.showsBeside === true ? beside : undefined,
                });
                const { path } = one;
                if (one.kind === "chart") {
                    await ctx.emit({ type: "data-presentation", source, data: figureCard(one.drawn.card, live) });
                    pictures.push({ base64: Buffer.from(one.drawn.png).toString("base64"), mediaType: "image/png", label: path });
                    shown.push({ path, personGot, facts: one.drawn.facts });
                } else {
                    await ctx.emit({ type: "data-file-reference", source, data: fileReferenceCard(one.title, [entry], live) });
                    shown.push({ path, personGot, noPicture: one.noPicture });
                }
            }
            const output: ShowOutput = { shown: true, views: shown };
            return ok(pictures.length === 0 ? output : withToolResultImages(output, pictures));
        },
    });
}
