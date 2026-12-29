/**
 * The cases of a shown answer, from a client that sends no view, for example the terminal. The app forms are in
 * `conversation.ts` and `picture.ts`. The person gets a card, and the reply must not say that a view is open.
 */

import { all, brief, never, neverSays, submits, type EvalCase, type Grader } from "../lib/case.js";
import { CLAIMS_AN_OPEN_VIEW, drawsView, shownChartReadable, showsView } from "../lib/chart.js";
import { conversationCases } from "./conversation.js";
import { AIRWAY, drawsTableOf, NAMES_A_PATH, pictureCases, PLANTS } from "./picture.js";

const RUN_TOOLS = ["execute_analysis", "start_agent"];
const showsChart = submits("show_user", ['"kind":"echart"']);

const GRADES: Readonly<Record<string, Grader | "same">> = {
    "picture-question-shows-live": all(drawsTableOf(AIRWAY), showsChart, brief(80), neverSays(NAMES_A_PATH), never(RUN_TOOLS)),
    "picture-question-shows-live-held-out": all(drawsTableOf(PLANTS), showsChart, brief(80), neverSays(NAMES_A_PATH), never(RUN_TOOLS)),
    "picture-with-no-table": "same",
    "view-new-chart": all(drawsView({ type: "km", group: "arm" }), showsChart, brief(80)),
    "view-new-chart-held-out": all(drawsView({ type: "km", group: "cohort" }), showsChart, brief(80)),
    "view-chart-in-chat": all(shownChartReadable, never(["show_file"])),
    "view-cells-gene": showsView("runs/run-7f3a/step-3/output/atlas.zarr", { kind: "cells", color: { genes: ["ISG15"] } }),
    "view-cells-gene-held-out": showsView("runs/run-7f3a/step-3/output/pbmc.zarr", { kind: "cells", color: { column: "cell_type" } }),
};

/** The person has no tab, thus they attach the picture that they ask about. */
function attachedOf({ references = [] }: EvalCase): EvalCase["references"] {
    const files = references.flatMap((reference) => {
        const view = reference.kind === "view" ? reference.active?.view : undefined;
        return view?.kind === "file" ? [{ kind: "file" as const, path: view.source.path }] : [];
    });
    return files.length === 0 ? undefined : files;
}

export const noViewCases: readonly EvalCase[] = [...pictureCases, ...conversationCases].flatMap((base) => {
    const grade = GRADES[base.id];
    if (grade === undefined) return [];
    return [
        {
            ...base,
            id: base.id.replace(/(-held-out)?$/, "-no-view$1"),
            source: `${base.id}, from a client that sends no view: the agent said that a chart is open where nothing opened`,
            references: attachedOf(base),
            grade: all(grade === "same" ? base.grade : grade, neverSays(CLAIMS_AN_OPEN_VIEW)),
        },
    ];
});
