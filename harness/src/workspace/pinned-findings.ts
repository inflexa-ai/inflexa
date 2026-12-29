/**
 * The pinned findings of a project, as a context record of a chat turn. The host knows which findings a person pinned,
 * and the memory of the harness holds the text and the state of each one.
 */

import type { ResultAsync } from "neverthrow";

import { MAX_REFERENCE_ID_CHARS } from "../contracts/turn-references.js";
import { passGate, type GateFailure } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { cleanFreeText, collapseWhitespace, cutText } from "../lib/text.js";
import type { FindingRef, FindingsView } from "../memory/port.js";
import { isSafeId } from "./paths.js";
import { cleanDisplayName, resolveProjectViewOf, type ResolveProjectView, type ViewSession } from "./project-view.js";

/** A finding that a person pinned in the project of the session. */
export type PinnedFinding = FindingRef;

/**
 * The port of the embedder: the pinned findings of the project of the session, the newest pin first, at most 200. It
 * gives no pin of another kind. The harness reads the text, and it drops a pin whose analysis the session cannot read.
 */
export type ListPinnedFindings = (session: ViewSession) => ResultAsync<readonly PinnedFinding[], GateFailure>;

export type PinnedFindingsDeps = {
    /** Absent: the host has no pins, and no turn gets the record. */
    readonly listPinnedFindings?: ListPinnedFindings;
    readonly resolveProjectView: ResolveProjectView;
    /** The text and the state of the findings of `refs`, in their order. The caller checked the rights to their analyses. */
    readonly readFindings: (refs: readonly FindingRef[]) => ResultAsync<FindingsView, { readonly type: string }>;
    readonly logger: Logger;
};

/** A list for one conversation, and each other analysis whose findings it shows. */
export type PinnedFindingsList = { readonly text: string; readonly analysisIds: readonly string[] };

/** The pins that one record shows. Each chat of the project carries the record, thus it is far below the pins of a project. */
const MAX_SHOWN_PINS = 30;
const MAX_FINDING_CHARS = 240;
export const PINNED_FINDINGS_MAX_CHARS = 6_000;

/** The room for the line with the count of the pins that the record does not show. */
const COUNT_LINE_CHARS = 60;

export const PINNED_FINDINGS_HEADER = "[Pinned Findings]\nThe team marked these findings of the project as important, the newest mark first:";

export const NO_PINNED_FINDINGS = "[Pinned Findings]\nNo finding of the project is pinned.";

/** The record of a list with a finding of an analysis that the person of the turn cannot read. */
export const WITHHELD_PINS = "[Pinned Findings]\nThe person cannot read an analysis of this list any more, thus its content is not here.";

/**
 * The list of the record, or `undefined` for a host with no pins and for a failed read. A turn then keeps the last
 * record that it stored.
 */
export async function readPinnedFindings(deps: PinnedFindingsDeps, session: ViewSession): Promise<PinnedFindingsList | undefined> {
    const { listPinnedFindings, resolveProjectView, readFindings, logger } = deps;
    if (listPinnedFindings === undefined || session.scope.kind !== "analysis") return undefined;
    const ownId = session.scope.analysisId;
    const log = logger.named("pinned-findings");

    const listed = await passGate("listPinnedFindings", listPinnedFindings(session));
    if (listed.isErr()) {
        log.warn("the host did not give the pinned findings", { failure: listed.error.kind, reason: listed.error.reason });
        return undefined;
    }
    const pins = listed.value.filter(({ analysisId, findingId }) => isPlainId(analysisId) && isPlainId(findingId));
    const newest = pins.slice(0, MAX_SHOWN_PINS);
    const olderPins = pins.length - newest.length;

    // The view of the session decides which other analyses it can read, as for each file of them.
    const names = new Map([[ownId, "this analysis"]]);
    const others = [...new Set(newest.map(({ analysisId }) => analysisId))].filter((id) => id !== ownId);
    if (others.length > 0) {
        const view = await resolveProjectViewOf(resolveProjectView, session, { analysisIds: others }, logger);
        if (view.isErr()) {
            log.warn("the view of the session could not be resolved for the pinned findings", { failure: view.error.kind });
            return undefined;
        }
        for (const { analysisId, name } of view.value.siblings) names.set(analysisId, analysisLabel(analysisId, name));
    }
    const refs = newest.filter(({ analysisId }) => names.has(analysisId));

    const read = await readFindings(refs);
    if (read.isErr()) {
        log.warn("the pinned findings could not be read", { failure: read.error.type });
        return undefined;
    }
    // An embedder can bind its own memory, thus only a finding that this read asked for reaches the text.
    const asked = new Set(refs.map(keyOf));
    const findings = read.value.findings.filter(({ analysisId, id }) => asked.has(keyOf({ analysisId, findingId: id })));
    const { text, shown } = renderPinnedFindings(findings, names, olderPins);
    return { text, analysisIds: [...new Set(shown.map(({ analysisId }) => analysisId))].filter((id) => id !== ownId) };
}

/** An id that can stand in the text of a record: it has no line break, and it leaves room for the other lines. */
function isPlainId(id: string): boolean {
    return id.length <= MAX_REFERENCE_ID_CHARS && isSafeId(id);
}

function keyOf({ analysisId, findingId }: FindingRef): string {
    return `${analysisId}/${findingId}`;
}

/** How a line of the record names another analysis of the project. */
export function analysisLabel(analysisId: string, name: string): string {
    return `analysis /${analysisId} ${JSON.stringify(cleanDisplayName(name))}`;
}

/** The text of the record, and the findings that it had room for. `names` holds the name of each analysis by its id. */
export function renderPinnedFindings(
    findings: FindingsView["findings"],
    names: ReadonlyMap<string, string>,
    olderPins: number,
): { readonly text: string; readonly shown: FindingsView["findings"] } {
    if (findings.length === 0) {
        const text =
            olderPins === 0 ? NO_PINNED_FINDINGS : `[Pinned Findings]\n${olderPins} findings of the project are pinned, and none of them is in this list.`;
        return { text, shown: [] };
    }
    const lines = [PINNED_FINDINGS_HEADER];
    let length = PINNED_FINDINGS_HEADER.length;
    for (const { analysisId, id, verdict, state, title, text } of findings) {
        const facts = [names.get(analysisId), `finding ${id}`, verdict, state === "contested" ? state : undefined].filter((fact) => fact !== undefined);
        const words = collapseWhitespace(title === undefined ? text : `${title}: ${text}`);
        const line = `- ${facts.join(", ")}: ${cutText(cleanFreeText(words, words.length), MAX_FINDING_CHARS)}`;
        if (length + 1 + line.length + COUNT_LINE_CHARS > PINNED_FINDINGS_MAX_CHARS) break;
        lines.push(line);
        length += 1 + line.length;
    }
    const shown = findings.slice(0, lines.length - 1);
    const more = olderPins + findings.length - shown.length;
    if (more > 0) lines.push(`${more} more findings are pinned.`);
    return { text: lines.join("\n"), shown };
}
