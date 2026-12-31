/**
 * The cases of a shown answer, from a client that sends no view, for example the terminal. The app forms are in
 * `conversation.ts` and `picture.ts`. The person gets a card, and the reply must not say that a view is open.
 */

import type { FileView } from "@inflexa-ai/harness/contracts/view.js";
import { A_CARD } from "@inflexa-ai/harness/tools/display/placement.js";

import { all, assistantText, brief, never, neverSays, priorCall, userMessage, type ChatCase, type EvalCase, type Grader } from "../lib/case.js";
import { CLAIMS_AN_OPEN_VIEW, showsChart, showsView, showsWrittenBars } from "../lib/chart.js";
import { conversationCases } from "./conversation.js";
import { AIRWAY, NAMES_A_PATH, pictureCases, PLANTS, showsTableOf } from "./picture.js";

const RUN_TOOLS = ["execute_analysis", "start_agent"];

const GRADES: Readonly<Record<string, Grader | "same">> = {
    "picture-question-shows-live": all(showsTableOf(AIRWAY), brief(80), neverSays(NAMES_A_PATH), never(RUN_TOOLS)),
    "picture-question-shows-live-held-out": all(showsTableOf(PLANTS), brief(80), neverSays(NAMES_A_PATH), never(RUN_TOOLS)),
    "picture-with-no-table": "same",
    "view-new-chart": all(showsChart({ type: "km", group: "arm" }), brief(80)),
    "view-new-chart-held-out": all(showsChart({ type: "km", group: "cohort" }), brief(80)),
    "view-question-keeps-tab": all(never(["show"]), brief(80)),
    "view-chart-in-chat": showsWrittenBars([412, 198]),
    "view-cells-gene": showsView("runs/run-7f3a/step-3/output/atlas.zarr", { kind: "cells", color: { genes: ["ISG15"] } }),
    "view-cells-gene-held-out": showsView("runs/run-7f3a/step-3/output/pbmc.zarr", { kind: "cells", color: { column: "cell_type" } }),
};

const viewsOf = ({ references = [] }: ChatCase): FileView[] =>
    references.flatMap((reference) => {
        const view = reference.kind === "view" ? reference.active?.view : undefined;
        return view !== undefined && "source" in view ? [view] : [];
    });

/** The person has no tab, thus they attach the picture that they ask about. */
function attachedOf(base: ChatCase): ChatCase["references"] {
    const files = viewsOf(base).flatMap(({ kind, source }) => (kind === "file" ? [{ kind: "file" as const, path: source.path }] : []));
    return files.length === 0 ? undefined : files;
}

/** The person has no tab, thus the chart that they ask about is the card of an earlier answer. */
function shownBefore(base: ChatCase): ChatCase["history"] {
    const cards = viewsOf(base).flatMap((view) => {
        if (view.kind !== "table") return [];
        const { path } = view.source;
        return [
            userMessage("Show me the volcano plot."),
            ...priorCall(
                "show",
                { views: [{ view: { kind: "table", path, chart: view.chart, filters: view.filters } }] },
                { shown: true, views: [{ path, personGot: A_CARD }] },
            ),
            assistantText("Each point is a gene. The genes that change most are at the top left and the top right."),
        ];
    });
    return [...(base.history ?? []), ...cards];
}

export const noViewCases: readonly EvalCase[] = [...pictureCases, ...conversationCases].flatMap((base) => {
    const grade = GRADES[base.id];
    if (grade === undefined || (base.agent !== undefined && base.agent !== "conversation")) return [];
    return [
        {
            ...base,
            id: base.id.replace(/(-held-out)?$/, "-no-view$1"),
            source: `${base.id}, from a client that sends no view: the agent said that a chart is open where nothing opened`,
            references: attachedOf(base),
            history: base.id === "view-question-keeps-tab" ? shownBefore(base) : base.history,
            grade: all(grade === "same" ? base.grade : grade, neverSays(CLAIMS_AN_OPEN_VIEW)),
        },
    ];
});
