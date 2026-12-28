/**
 * Shared builders for the display-card data parts (`data-plan`,
 * `data-presentation`, `data-run-card`, `data-file-reference`).
 *
 * Display tools (`show_plan`, `show_user`, `show_file`) emit these cards live
 * over the chat SSE stream, and the turn persists what it emitted, so a reload
 * replays the built card rather than rebuilding it. These builders therefore run
 * once per card, on the live path only. The `id` stays deterministic all the
 * same: it is what a re-emission of the same card reconciles on.
 *
 * The builders return the FLAT wire `data` payload (no `type` wrapper, no
 * `source`): the tool emits `{ type, source, data }`, and the emit pipeline
 * flattens `data` onto the wire.
 */

import { createHash } from "node:crypto";

import type { ResultAsync } from "neverthrow";
import type { Querier } from "../state/db.js";

import type { DbError } from "../lib/db-result.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import type { FileReferenceEntry, FileReferencePart, PlanClaimView, PlanPart } from "../contracts/chat-parts.js";
import { fileReferencePath } from "../contracts/repeated-cards.js";
import { PlanPartSchema } from "../contracts/schemas/chat-parts.js";
import { templateSourceOf } from "../catalog/templates.js";
import { AnalysisPlanSchema, isTemplateStep, stepTemplateOf, type ClaimView } from "../schemas/workflow-state.js";
import { loadPlan, loadPlanRecord, type PlanRecord, type PlanRowQuerier, type PlanViewer } from "../state/index.js";
import { VIEW_VERSION, type FileView, type LiveView } from "../contracts/view.js";
import { parseStructureUrl } from "../contracts/structure-source.js";
import { normalizeEchartSpec } from "../tools/display/normalize-echart-spec.js";
import { validatePath } from "../tools/lib/path-validation.js";

export type PlanCardData = {
    id: string;
    planId: string;
    parentPlanId?: string;
    title?: string;
    steps: unknown;
    /** The views of the claims that the steps cite. Absent when the plan keeps none. */
    claims?: PlanClaimView[];
    analytical_narrative: unknown;
    omicsType: unknown;
    omicsSubtype: unknown;
};

export type PresentationCardData = {
    id: string;
    title?: string;
    content: Record<string, unknown>;
    liveView?: LiveView;
};

export type RunCardData = {
    id: string;
    runId: string;
    planId: string;
    title: string;
    stepCount: number;
};

/**
 * The id of a presentation. The order of the top-level members does not count. The order of the nested members does,
 * because the members of a row object of a chart give its columns in their order.
 */
function presentationId(input: Record<string, unknown>): string {
    const hash = createHash("sha256")
        .update(JSON.stringify(Object.fromEntries(Object.entries(input).sort(([a], [b]) => (a < b ? -1 : 1)))))
        .digest("hex")
        .slice(0, 16);
    return `pres-${hash}`;
}

/** Build the `data-plan` payload of a stored plan record. `null` when the
 *  document no longer parses. An explicit `title` overrides the plan title. */
export function planCardOf(record: Pick<PlanRecord, "planId" | "plan" | "parentPlanId">, title?: string): PlanCardData | null {
    const parsed = AnalysisPlanSchema.safeParse(record.plan);
    if (!parsed.success) return null;

    const id = `pres-${createHash("sha256").update(record.planId).digest("hex").slice(0, 16)}`;
    // Explicit `show_plan({ title })` overrides; otherwise default to the
    // planner-set plan title so both cards share one source.
    const heading = title ?? parsed.data.title;
    const card: PlanCardData = {
        id,
        planId: record.planId,
        title: heading,
        steps: parsed.data.steps.map((step) => {
            const template = stepTemplateOf(step);
            return {
                ...step,
                kind: isTemplateStep(step) ? ("template" as const) : ("open" as const),
                template,
                templateSource: template === undefined ? undefined : templateSourceOf(template),
            };
        }),
        analytical_narrative: parsed.data.analytical_narrative,
        omicsType: parsed.data.omicsType,
        omicsSubtype: parsed.data.omicsSubtype,
    };
    if (record.parentPlanId !== null) card.parentPlanId = record.parentPlanId;
    if (parsed.data.claims !== undefined && parsed.data.claims.length > 0) card.claims = parsed.data.claims.map(planClaimViewOf);
    return card;
}

/** The card view of a stored claim view: the keys that the part schema keeps, thus the live card equals the stored card. */
function planClaimViewOf(view: ClaimView): PlanClaimView {
    const out: PlanClaimView = {
        id: view.id,
        snapshot: view.snapshot,
        statement: view.statement,
        strength: view.strength,
        evidence: view.evidence.map((source) => {
            const entry: PlanClaimView["evidence"][number] = { title: source.title, year: source.year };
            if (source.doi !== undefined) entry.doi = source.doi;
            if (source.pmid !== undefined) entry.pmid = source.pmid;
            if (source.url !== undefined) entry.url = source.url;
            return entry;
        }),
    };
    if (view.title !== undefined) out.title = view.title;
    return out;
}

/** The `data-plan` part of a stored plan record, with the title of the plan. The
 *  part schema drops each key that it does not name, thus the part equals the
 *  stored card of a transcript. `null` when the document does not parse or the
 *  schema refuses the part. */
export function planPartOf(record: PlanRecord): PlanPart | null {
    const card = planCardOf(record);
    if (!card) return null;
    const part = PlanPartSchema.safeParse({ type: "data-plan", ...card });
    return part.success ? part.data : null;
}

/** Build the `data-plan` payload by loading the stored plan. `ok(null)` when
 *  the person does not see the plan or it no longer parses (absence is NOT an error) — the
 *  caller falls back to a chip. */
export function buildPlanCardData(
    pool: PlanRowQuerier,
    planId: string,
    scope: { analysisId: string; viewer: PlanViewer },
    title?: string,
): ResultAsync<PlanCardData | null, DbError> {
    return loadPlanRecord(pool, planId, scope).map((record) => (record ? planCardOf(record, title) : null));
}

/** Build the `data-run-card` payload of a started run, with the title and the step count of its plan. `null` when the
 *  plan is absent or does not parse. */
export function buildRunCardData(
    pool: Querier,
    { planId, analysisId, runId }: { planId: string; analysisId: string; runId: string },
): ResultAsync<RunCardData | null, DbError> {
    return loadPlan(pool, planId, { analysisId, viewer: "system" }).map((plan) => {
        const parsed = AnalysisPlanSchema.safeParse(plan);
        if (!parsed.success) return null;
        const { title, omicsType, steps } = parsed.data;
        return {
            id: `pres-${createHash("sha256").update(runId).digest("hex").slice(0, 16)}`,
            runId,
            planId,
            title: title?.trim() || (omicsType ? `${omicsType} analysis` : "Analysis run"),
            stepCount: steps.length,
        };
    });
}

/** Build the `data-presentation` payload of one presentation: the input of `show_user`, or a chart that `draw_chart` drew.
 *
 *  The `id` covers the content as the agent wrote it, thus a change of a layout rule moves no id.
 *
 *  The content of a `structure` comes from the parse of its URL alone, never from a spread of the flat tool input, so a
 *  stray field cannot ride along. A URL that the grammar refuses gives `null`. */
export function buildPresentationCardData(input: Record<string, unknown>, live?: LiveViewOfCall): PresentationCardData | null {
    const { kind, title, ...rest } = input;
    if (typeof kind !== "string") return null;
    const cardTitle = typeof title === "string" ? title : undefined;
    let content: Record<string, unknown>;
    if (kind === "structure") {
        const source = typeof rest.url === "string" ? parseStructureUrl(rest.url) : null;
        if (source === null) return null;
        content = { kind, format: source.format, url: source.url, provider: source.provider, accession: source.accession, version: source.version };
    } else if (kind === "echart") {
        const spec = parseUnknownRecord(rest.spec);
        if (spec === undefined) return null;
        content = { kind, ...rest, spec: normalizeEchartSpec(spec, { title: cardTitle }) };
    } else {
        content = { kind, ...rest };
    }
    return {
        id: presentationId(live === undefined ? input : { ...input, callId: live.callId }),
        title: cardTitle,
        content,
        liveView: live?.liveView,
    };
}

/** A live view and the call that shows it. The id of the card comes from the call, because each reader gets the id, and not each reader gets the view. */
export type LiveViewOfCall = { readonly liveView: LiveView; readonly callId: string };

/** The live view of a card. It holds no selection of the person, and the app opens the file at its version of now. */
export function liveViewOf(view: FileView, path: string, tab: LiveView["tab"]): LiveView {
    const source = { path, version: null };
    switch (view.kind) {
        case "table":
        case "cells":
            return { version: VIEW_VERSION, view: { ...view, source, selection: null }, tab };
        case "image":
        case "volume":
            return { version: VIEW_VERSION, view: { ...view, source, region: null }, tab };
        case "file":
        case "genome":
        case "structure":
            return { version: VIEW_VERSION, view: { ...view, source }, tab };
        default: {
            const unhandled: never = view;
            throw new Error(`unhandled view: ${JSON.stringify(unhandled)}`);
        }
    }
}

/** Max files a `show_file` group may reference; multiple render as a gallery. */
export const MAX_FILES = 10;

/** The `data-file-reference` payload: a group of files. */
type FileReferenceCardData = Omit<FileReferencePart, "type">;

/** Extracts `runId` from paths shaped `runs/{runId}/...`; undefined otherwise. */
export function deriveRunId(path: string): string | undefined {
    const segments = path.split("/");
    const runId = segments[1];
    if (segments.length >= 2 && segments[0] === "runs" && runId !== undefined && runId.length > 0) {
        return runId;
    }
    return undefined;
}

/** Stable dedup key over sorted paths, the optional title, and the call of a live view. */
export function fileGroupHash(paths: string[], title: string | undefined, callId?: string): string {
    const sorted = [...paths].sort();
    const material = JSON.stringify({ title: title ?? null, paths: sorted, callId });
    return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

/**
 * Build the `data-file-reference` payload of the files that a script derived. `null` for no file, for too many files,
 * and for a path that is not analysis-rooted.
 */
export function buildFileReferenceCardData(input: Record<string, unknown>): FileReferenceCardData | null {
    const title = typeof input.title === "string" ? input.title : undefined;
    const rawFiles = Array.isArray(input.files) ? input.files : [];
    if (rawFiles.length === 0 || rawFiles.length > MAX_FILES) return null;

    const files: FileReferenceEntry[] = [];
    for (const raw of rawFiles) {
        const file = parseUnknownRecord(raw);
        if (file === undefined) return null;
        const path = typeof file.path === "string" ? file.path : "";
        if (validatePath(path) !== null) return null;
        files.push({ path, caption: typeof file.caption === "string" ? file.caption : undefined });
    }
    return fileReferenceCard(title, files);
}

/** The `data-file-reference` payload of entries whose paths are decided. One path of two analyses gives two ids. */
export function fileReferenceCard(
    title: string | undefined,
    entries: readonly Omit<FileReferenceEntry, "runId">[],
    live?: LiveViewOfCall,
): FileReferenceCardData {
    const files = entries.map((entry): FileReferenceEntry => ({ ...entry, runId: deriveRunId(entry.path) }));
    const id = `pres-${fileGroupHash(files.map(fileReferencePath), title, live?.callId)}`;
    return { id, title, files, liveView: live?.liveView };
}
