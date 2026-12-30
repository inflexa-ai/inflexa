// The cards of one message that repeat an earlier card. Browser-safe: each import from outside `contracts/` is a type import.

import type { FileReferenceEntry, FileReferencePart, KnownChatPart } from "./chat-parts.js";
import { isKnownPartType } from "./part-registry.js";
import { pathsOfChart } from "./view.js";

// The guard narrows by the registry key alone, the same as `isKnownPartFrame`: `checkChatPart` checks the payload of a
// known part where the part arrives, thus a part with a known key in a message carries the checked shape.
function isKnownPart(part: { readonly type: string }): part is KnownChatPart {
    return isKnownPartType(part.type);
}

/**
 * The indexes of the plan cards that repeat a card earlier in the same message. The first card stays.
 *
 * The report of a planner shows the card of the plan that it makes, and a `show` of the same plan gives a card with the
 * same id. A plan part does not reconcile, thus both cards land in the message. A later message can show the plan
 * again on purpose, thus the check stays inside one message.
 */
export function repeatedPlanIndexes(parts: readonly { readonly type: string }[]): ReadonlySet<number> {
    const seen = new Set<string>();
    const repeated = new Set<number>();
    for (const [index, part] of parts.entries()) {
        if (!isKnownPart(part) || part.type !== "data-plan") continue;
        if (seen.has(part.id)) repeated.add(index);
        else seen.add(part.id);
    }
    return repeated;
}

/**
 * The path that names the file of an entry in the whole project: `/{analysisId}/...` for a file of another analysis, and
 * the path of the entry for each other file.
 */
export function fileReferencePath({ path, fromAnalysis }: Pick<FileReferenceEntry, "path" | "fromAnalysis">): string {
    return fromAnalysis === undefined ? path : `/${fromAnalysis.analysisId}/${path}`;
}

/** Whether a path is a saved script of a chat, `conversation-sessions/{threadId}/scripts/...`. Only `run_script` gives a card with one. */
function isScript({ path }: FileReferenceEntry): boolean {
    const [root, , folder] = path.split("/");
    return root === "conversation-sessions" && folder === "scripts";
}

/**
 * The file cards of a message that lose a file to a later card, by index, with the files that stay. A card that keeps
 * no file maps to null. A card that keeps each of its files is not in the map.
 *
 * `run_script` shows each file that it writes in a card with the script, and the agent can show the same file again
 * with `show` beside its text. The latest card keeps the file. A later message can show the file again on purpose,
 * thus the check stays inside one message.
 *
 * A later chart takes each table that it reads from the card of the script only, and the script alone is no card then.
 * Thus a table that only feeds a chart stays quiet, and a file that the agent shows keeps its card.
 */
export function supersededFileReferences(parts: readonly { readonly type: string }[]): ReadonlyMap<number, FileReferencePart | null> {
    const later = new Set<string>();
    const charted = new Set<string>();
    const superseded = new Map<number, FileReferencePart | null>();
    for (let index = parts.length - 1; index >= 0; index--) {
        const part = parts[index];
        if (part === undefined || !isKnownPart(part)) continue;
        if (part.type === "data-presentation" && part.liveView?.view.kind === "table") {
            const { source, chart } = part.liveView.view;
            // A view names its file with the analysis, and the card of a script names it below the folder of the analysis.
            for (const path of [source.path, ...pathsOfChart(chart)]) charted.add(path.split("/").slice(2).join("/"));
        }
        if (part.type !== "data-file-reference") continue;
        const script = part.files.find(isScript);
        // The card names no analysis. The folder of the conversation is in one analysis only, thus a path below it names one file.
        const folder = script?.path.split("/").slice(0, 2).join("/");
        const isCharted = ({ path }: FileReferenceEntry): boolean => folder !== undefined && path.startsWith(`${folder}/`) && charted.has(path);
        const files = part.files.filter((file) => !later.has(fileReferencePath(file)) && !isCharted(file));
        for (const file of part.files) later.add(fileReferencePath(file));
        // The card of the view beside comes after this one, and it can show the same file.
        if (files.length === part.files.length || part.liveView?.beside !== undefined) continue;
        const isEmpty = files.length === 0 || (part.files.some(isCharted) && files.every(isScript));
        superseded.set(index, isEmpty ? null : { ...part, files });
    }
    return superseded;
}
