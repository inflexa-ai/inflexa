import { dirname } from "node:path";

import type { DeadAnchorView, KeptAnchorView, UnclearPlace } from "../../api/anchors.ts";
import { confirm, fail, stdinIsTTY, stdoutIsTTY } from "../../lib/cli.ts";
import { visibleText } from "../../lib/env.ts";
import { expandAndResolve } from "../../lib/paths.ts";
import { withinDeadline } from "../../lib/timer.ts";
import { DEFAULT_CLIENT_OPTS, describeClientError, type ClientError, type ClientOpts } from "../api.ts";
import { pruneAnchors, relocateAnchor, repairAnchor } from "../anchors.ts";

// The anchor backstop commands as clients of the local server: `repair`, `relocate`, and `prune`. Each
// path of the user resolves against the folder of THIS process before it goes to the server. A command
// that asks for a confirmation sends a dry run first, then the change.

/** Print the client error and exit: the end of each command on a failed request. */
function failClient(e: ClientError): never {
    return fail(describeClientError(e));
}

/** `inflexa repair [path]` — point the anchor of the marker at `path` (default: this folder) back at that folder. */
export async function anchorRepair(path: string | undefined, opts: ClientOpts = DEFAULT_CLIENT_OPTS): Promise<void> {
    const outcome = (await repairAnchor({ path: expandAndResolve(process.cwd(), path ?? ".") }, opts)).match((v) => v, failClient);
    if (outcome.outcome === "unchanged") console.log(`Anchor ${outcome.anchorId} already points at ${outcome.after}. Nothing to repair.`);
    else console.log(`Repaired anchor ${outcome.anchorId}\n  before: ${outcome.before}\n  after:  ${outcome.after}`);
}

/**
 * `inflexa relocate <fromPath> <toPath>` (one anchor) or `inflexa relocate --from <prefix> --to <prefix>`
 * (each anchor under a moved tree). Unlike `repair`, this forces the new path even when no marker followed
 * the folder.
 */
export async function anchorRelocate(
    args: { fromPath?: string; toPath?: string; from?: string; to?: string },
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): Promise<void> {
    const cwd = process.cwd();
    if (args.from && args.to) {
        const from = expandAndResolve(cwd, args.from);
        const to = expandAndResolve(cwd, args.to);
        const preview = (await relocateAnchor({ from, to, dryRun: true }, opts)).match((v) => v, failClient);
        if (preview.relocated.length === 0 && preview.items === 0) {
            console.log(`No anchors and no sources under ${from}. Nothing to relocate.`);
            return;
        }
        console.log(`Will rewrite ${preview.relocated.length} anchor path(s) and ${preview.items} item path(s):\n  ${from}  ->  ${to}`);
        if (!(await confirm("Apply?"))) {
            console.log("Cancelled.");
            return;
        }
        const applied = (await relocateAnchor({ from, to }, opts)).match((v) => v, failClient);
        console.log(`Rewrote ${applied.relocated.length} anchor path(s) and ${applied.items} item path(s).`);
        return;
    }
    if (args.fromPath && args.toPath) {
        const fromPath = expandAndResolve(cwd, args.fromPath);
        const toPath = expandAndResolve(cwd, args.toPath);
        const preview = (await relocateAnchor({ fromPath, toPath, dryRun: true }, opts)).match((v) => v, failClient);
        // The anchor expected an on-disk marker, but the target carries none for it (lost, or never
        // written). The new path is still valid — the confirmation keeps a mistyped path from silently
        // stranding the identity.
        if (preview.markerMissing && !(await confirm(`${preview.relocated[0]?.after ?? toPath} has no marker for this anchor. Re-point anyway?`))) {
            console.log("Cancelled.");
            return;
        }
        const applied = (await relocateAnchor({ fromPath, toPath }, opts)).match((v) => v, failClient);
        for (const r of applied.relocated) console.log(`Relocated anchor ${r.anchorId}\n  before: ${r.before}\n  after:  ${r.after}`);
        return;
    }
    fail("Usage: inflexa relocate <from-path> <to-path>   OR   inflexa relocate --from <prefix> --to <prefix>");
}

/** What a person reads about a place that gave no clear answer. */
function describePlace({ path, reason }: UnclearPlace): string {
    switch (reason) {
        case "no_answer":
            return `${path} does not answer`;
        case "unreadable":
            return `the server cannot read ${path}`;
        case "drive":
            return `${path} can be the place of a drive that is not connected`;
        default: {
            const exhaustive: never = reason;
            throw new Error(`unhandled unclear place: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The first place, and the count of the others: each line of a list can name the same places. */
function describePlaces(places: readonly UnclearPlace[]): string {
    const [first, ...others] = places;
    if (first === undefined) return "";
    return others.length === 0 ? describePlace(first) : `${describePlace(first)}, and ${others.length} more place(s) gave no clear answer`;
}

/** What a person can do about a place before the next prune. */
function describeRemedy(reason: UnclearPlace["reason"]): string {
    switch (reason) {
        case "no_answer":
        case "drive":
            return "Connect its drive";
        case "unreadable":
            return "Give the server access to it, or repair its marker .inflexa/id";
        default: {
            const exhaustive: never = reason;
            throw new Error(`unhandled unclear place: ${JSON.stringify(exhaustive)}`);
        }
    }
}

const samePlace = (a: UnclearPlace, b: UnclearPlace): boolean => a.path === b.path && a.reason === b.reason;

/** The places in the warnings of each anchor of a list of two or more: the command shows such a place one time, above the list. */
function sharedPlaces(dead: readonly DeadAnchorView[]): UnclearPlace[] {
    const [first, ...others] = dead;
    if (first === undefined || others.length === 0) return [];
    return (first.warnings ?? []).filter((place) => others.every((a) => a.warnings?.some((w) => samePlace(w, place)) === true));
}

/** Print a line that can hold a path: the name of a folder must not change what the person reads. */
function print(line: string): void {
    console.log(visibleText(line));
}

function printKept(kept: readonly KeptAnchorView[] = []): void {
    for (const a of kept) print(`  Kept anchor ${a.anchorId}  ${a.path}: ${describePlaces(a.places)}.`);
}

/** What `inflexa prune` asks of the terminal. A test replaces it. */
export type PruneTerminal = {
    /** Whether a person sees the list before the answer. */
    readonly interactive: () => boolean;
    readonly confirm: (question: string) => Promise<boolean>;
    /** How long the prune is silent before one line says that it still works. */
    readonly slowAfterMs: number;
};

const DEFAULT_PRUNE_TERMINAL: PruneTerminal = { interactive: () => stdinIsTTY() && stdoutIsTTY(), confirm, slowAfterMs: 3_000 };

/**
 * `inflexa prune` — drop the anchors whose folders are gone, and purge their analyses. The confirmation covers the
 * anchors and the warnings of the dry run only: the prune names them, thus an anchor whose folder goes after the
 * preview is not taken. With no terminal, or with the list in a pipe or a file, no person
 * saw the warnings, thus each anchor with a warning stays.
 */
export async function anchorPrune(opts: ClientOpts = DEFAULT_CLIENT_OPTS, terminal: PruneTerminal = DEFAULT_PRUNE_TERMINAL): Promise<void> {
    const cwd = process.cwd();
    const preview = (await pruneAnchors({ dryRun: true, cwd }, opts)).match((v) => v, failClient);
    if (preview.dead.length === 0) {
        print("Nothing to prune.");
        printKept(preview.kept);
        return;
    }
    const shared = sharedPlaces(preview.dead);
    for (const place of shared)
        print(`Warning for each folder of the list: ${describePlace(place)}. ${describeRemedy(place.reason)}, then run \`inflexa prune\` again.`);
    print(`Found ${preview.dead.length} anchor(s) whose folders are gone:`);
    for (const a of preview.dead) {
        print(`  ${a.anchorId}  ${a.path}  (${a.analysisCount} analyses)`);
        const own = a.warnings?.filter((place) => !shared.some((s) => samePlace(s, place))) ?? [];
        if (own.length > 0) print(`    Warning: ${describePlaces(own)}. The folder can still be there.`);
    }
    printKept(preview.kept);
    const warnings = preview.dead.flatMap((a) => (a.warnings === undefined ? [] : [{ anchorId: a.anchorId, warnings: a.warnings }]));
    const warned = warnings.length === 0 ? "" : ` ${warnings.length} of ${preview.dead.length} have a warning.`;
    if (!(await terminal.confirm(`Delete these anchors and their analyses?${warned}`))) {
        print("Cancelled.");
        return;
    }
    const accepted = terminal.interactive() ? warnings : [];
    const pruning = pruneAnchors({ anchorIds: preview.dead.map((a) => a.anchorId), accepted, cwd }, opts).match((v) => v, failClient);
    if ((await withinDeadline(pruning, terminal.slowAfterMs)).kind === "timeout") print("Still working.");
    const outcome = await pruning;
    print(`Pruned ${outcome.pruned.length} anchor(s).`);
    if (outcome.purged > 0) print(`  Reclaimed ${outcome.purged} analysis(es) from Postgres.`);
    const histories = outcome.histories ?? [];
    for (const folder of new Set(histories.map(({ path }) => dirname(path)))) print(`  Their signed provenance stays in ${folder}.`);
    for (const { analysisId, path } of histories.filter(({ hasGaps }) => hasGaps))
        print(`  The provenance of analysis ${analysisId} is possibly not complete. The file gaps.txt has the reason: ${path}`);
    for (const s of outcome.skipped)
        print(`  Kept anchor ${s.anchorId}: work holds analysis ${s.analysisId} (${s.reasons.join(", ")}). Run \`inflexa prune\` again later.`);
    printKept(outcome.kept);
}
