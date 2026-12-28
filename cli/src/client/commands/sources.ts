import { realpath } from "node:fs/promises";

import { MAX_PER_PAGE } from "../../api/common.ts";
import {
    describePassReason,
    describeSourceRule,
    describeUnreachable,
    linkNoticeOf,
    PASS_REASONS,
    type ItemStateView,
    type ItemView,
    type SourceStateView,
    type SourceView,
} from "../../api/sources.ts";
import { confirm, fail } from "../../lib/cli.ts";
import { expandAndResolve, pathFormOf } from "../../lib/paths.ts";
import { displayPath } from "../../lib/project_name.ts";
import { foldEntry } from "../../lib/source_entry.ts";
import { DEFAULT_CLIENT_OPTS, describeClientError, type ClientError, type ClientOpts } from "../api.ts";
import { fetchProject } from "../projects.ts";
import { addItems, fetchItems, fetchProjectOfFolder, fetchSources, probeSources, refreshSource, removeItem } from "../sources.ts";

// The commands of the Local files of a project, as clients of the routes under `/api/v1/projects/:projectId/sources`.
// Without `--project`, a command uses the project of the nearest folder at or above its working folder that has a
// marker. Each path goes through `displayPath`, thus a control character of a file name cannot reach the terminal.

function failClient(e: ClientError): never {
    return fail(describeClientError(e));
}

/** The project of a command: `--project` by id or by name, else the project of the folder of the command. */
export async function commandProject(ref: string | undefined, opts: ClientOpts): Promise<{ id: string; name: string }> {
    if (ref !== undefined) return (await fetchProject(ref, opts)).match((project) => project, failClient);
    return (await fetchProjectOfFolder(process.cwd(), opts)).match(
        (project) => project,
        (e) => (e.type === "http" && e.status === 404 ? fail(`${e.body.message} Name the project with --project <id|name>.`) : failClient(e)),
    );
}

/** The Local files source of a project, or `null` before its first add. */
async function localFiles(projectId: string, opts: ClientOpts): Promise<SourceView | null> {
    const list = (await fetchSources(projectId, { page: 0, perPage: MAX_PER_PAGE }, opts)).match((v) => v, failClient);
    return list.sources[0] ?? null;
}

/** Each item of a source, page by page. */
async function allItems(projectId: string, sourceId: string, opts: ClientOpts): Promise<ItemView[]> {
    const items: ItemView[] = [];
    for (let page = 0; ; page++) {
        const list = (await fetchItems(projectId, sourceId, { page, perPage: MAX_PER_PAGE }, opts)).match((v) => v, failClient);
        items.push(...list.items);
        if (!list.hasMore) return items;
    }
}

function describeSourceState(state: SourceStateView): string {
    switch (state.kind) {
        case "staging":
            return state.total === null ? "waits for its first pass" : `staging ${state.done} of ${state.total}`;
        case "ready":
            return "ready";
        default: {
            const exhaustive: never = state;
            throw new Error(`unhandled source state: ${JSON.stringify(exhaustive)}`);
        }
    }
}

function describeItemState(state: ItemStateView): string {
    switch (state.kind) {
        case "new":
            return "waits for its first pass";
        case "ready":
            return `ready, ${state.stagedFiles} ${state.stagedFiles === 1 ? "file" : "files"}`;
        case "unreachable":
            return `unreachable: ${describeUnreachable(state.reason)}`;
        case "refused":
            return `refused: ${describeSourceRule(state.rule)}`;
        default: {
            const exhaustive: never = state;
            throw new Error(`unhandled item state: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** `inflexa source ls [--project <p>] [--json]` — list the items of the Local files, with the entry and the state of each. */
export async function sourceLs(flags: { project?: string; json?: boolean }, opts: ClientOpts = DEFAULT_CLIENT_OPTS): Promise<void> {
    const project = await commandProject(flags.project, opts);
    const source = await localFiles(project.id, opts);
    const items = source === null ? [] : await allItems(project.id, source.id, opts);
    if (flags.json === true) {
        console.log(JSON.stringify({ project: project.id, source, items }, null, 2));
        return;
    }
    if (source === null || items.length === 0) {
        console.log(`  Project "${displayPath(project.name)}" has no Local files. Add a folder or a file with \`inflexa source add <path>\`.`);
        return;
    }
    const profile = source.profile === undefined || source.profile === null ? "" : `, profile ${source.profile.status}`;
    console.log(
        `  ${source.name} of project "${displayPath(project.name)}" (${describeSourceState(source.state)}${profile}${source.sizeAlert ? ", above 500 GB" : ""}):`,
    );
    for (const item of items) {
        console.log(`    ${item.isDir ? "dir " : "file"}  ${displayPath(item.entry)}  ${displayPath(item.path)}  (${describeItemState(item.state)})`);
    }
    if (source.copyWarning !== null) console.log(`  Warning: ${source.copyWarning}`);
    const linkNotice = linkNoticeOf(source.lastPassCounts);
    if (linkNotice !== null) console.log(`  Warning: ${linkNotice}`);
}

/** `inflexa source add <paths...> [--project <p>]` — add folders or files to the Local files of the project. */
export async function sourceAdd(paths: string[], flags: { project?: string }, opts: ClientOpts = DEFAULT_CLIENT_OPTS): Promise<void> {
    const project = await commandProject(flags.project, opts);
    const cwd = process.cwd();
    const absolute = paths.map((path) => expandAndResolve(cwd, path));
    const probe = (await probeSources(project.id, absolute, opts)).match((v) => v, failClient);
    if (probe.copyWarning !== null && !(await confirm(`${probe.copyWarning} Continue?`))) {
        console.log("Cancelled.");
        return;
    }
    const added = (await addItems(project.id, absolute, probe.copyPaths, opts)).match((v) => v, failClient);
    console.log(`  Added to the Local files of project "${displayPath(project.name)}":`);
    for (const item of added.items) console.log(`    ${displayPath(item.entry)}  ${displayPath(item.path)}`);
}

/**
 * The items that a typed `ref` names: the item of the entry, else the item at the stored path `absolute` (the argument
 * resolved against the working folder) or at its real path `real`. A win32 path that does not resolve (an absent disk)
 * compares with no regard to case, because the disk of the path decides its case. The fold can join two stored paths
 * (`straße` and `strasse`), thus the result can hold more than one item.
 */
export function matchTypedRef(items: readonly ItemView[], ref: string, absolute: string, real: string | null): ItemView[] {
    const byEntry = items.filter((item) => foldEntry(item.entry) === foldEntry(ref));
    if (byEntry.length > 0) return byEntry;
    const exact = items.filter((item) => item.path === absolute || item.path === real);
    if (exact.length > 0 || real !== null || pathFormOf(absolute) !== "win32") return exact;
    return items.filter((item) => foldEntry(item.path) === foldEntry(absolute));
}

/** The item of the project that `ref` names. An item on a disk that is not connected can be named. */
async function matchItem(projectId: string, projectName: string, ref: string, opts: ClientOpts): Promise<{ sourceId: string; item: ItemView }> {
    const source = await localFiles(projectId, opts);
    if (source === null) fail(`Project "${displayPath(projectName)}" has no Local files.`);
    const items = await allItems(projectId, source.id, opts);
    const absolute = expandAndResolve(process.cwd(), ref);
    const real = await realpath(absolute).then(
        (resolved) => resolved,
        () => null,
    );
    const [match, ...others] = matchTypedRef(items, ref, absolute, real);
    if (match === undefined) fail(`Project "${displayPath(projectName)}" has no item ${displayPath(ref)}.`);
    if (others.length > 0) {
        const paths = [match, ...others].map((item) => displayPath(item.path)).join(", ");
        fail(`${displayPath(ref)} names more than one item: ${paths}. Name the item by its entry.`);
    }
    return { sourceId: source.id, item: match };
}

/** `inflexa source rm <path|entry> [--project <p>]` — remove an item from the Local files of the project. */
export async function sourceRm(ref: string, flags: { project?: string }, opts: ClientOpts = DEFAULT_CLIENT_OPTS): Promise<void> {
    const project = await commandProject(flags.project, opts);
    const { sourceId, item } = await matchItem(project.id, project.name, ref, opts);
    (await removeItem(project.id, sourceId, item.id, opts)).match(() => undefined, failClient);
    console.log(`  Removed ${displayPath(item.path)} from the Local files of project "${displayPath(project.name)}".`);
}

/**
 * `inflexa source refresh [--project <p>]` — stage the changes of the Local files now, and print what the pass did. A
 * refresh also starts again a profile that failed.
 */
export async function sourceRefresh(flags: { project?: string }, opts: ClientOpts = DEFAULT_CLIENT_OPTS): Promise<void> {
    const project = await commandProject(flags.project, opts);
    const found = await localFiles(project.id, opts);
    if (found === null) fail(`Project "${displayPath(project.name)}" has no Local files.`);
    const source = (await refreshSource(project.id, found.id, opts)).match((v) => v, failClient);
    console.log(`  ${source.name}: ${describeSourceState(source.state)}`);
    const report = source.lastPass;
    if (report === null) return;
    const { files, staged, unchanged, removed, kept, copied } = report.counts;
    console.log(`  ${files} files: ${staged} staged, ${unchanged} unchanged, ${removed} removed, ${kept} kept, ${copied} copied.`);
    for (const reason of PASS_REASONS) {
        const count = report.counts[reason] ?? 0;
        if (count === 0) continue;
        console.log(`  ${count} left out. ${describePassReason(reason)}`);
        for (const skipped of report.paths[reason] ?? []) console.log(`    ${displayPath(skipped)}`);
    }
}
