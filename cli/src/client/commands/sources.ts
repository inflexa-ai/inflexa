import { realpath } from "node:fs/promises";

import { MAX_PER_PAGE } from "../../api/common.ts";
import { describePassReason, describeSourceRule, describeUnreachable, PASS_REASONS, type SourceStateView, type SourceView } from "../../api/sources.ts";
import { confirm, fail } from "../../lib/cli.ts";
import { expandAndResolve } from "../../lib/paths.ts";
import { displayPath } from "../../lib/project_name.ts";
import { DEFAULT_CLIENT_OPTS, describeClientError, type ClientError, type ClientOpts } from "../api.ts";
import { fetchProject } from "../projects.ts";
import { attachSources, detachSource, fetchProjectOfFolder, fetchSources, probeSources, refreshSource } from "../sources.ts";

// The commands of the sources of a project, as clients of the routes under `/api/v1/projects/:projectId/sources`.
// Without `--project`, a command uses the project of the nearest folder at or above its working folder that has a
// marker. Each path goes through `displayPath`, thus a control character of a file name cannot reach the terminal.

function failClient(e: ClientError): never {
    return fail(describeClientError(e));
}

/** The project of a command: `--project` by id or by name, else the project of the folder of the command. */
async function commandProject(ref: string | undefined, opts: ClientOpts): Promise<{ id: string; name: string }> {
    if (ref !== undefined) return (await fetchProject(ref, opts)).match((project) => project, failClient);
    return (await fetchProjectOfFolder(process.cwd(), opts)).match(
        (project) => project,
        (e) => (e.type === "http" && e.status === 404 ? fail(`${e.body.message} Name the project with --project <id|name>.`) : failClient(e)),
    );
}

/** Each source of a project, page by page. */
async function allSources(projectId: string, opts: ClientOpts): Promise<{ sources: SourceView[]; mountLimit: number }> {
    const sources: SourceView[] = [];
    let mountLimit = 0;
    for (let page = 0; ; page++) {
        const list = (await fetchSources(projectId, { page, perPage: MAX_PER_PAGE }, opts)).match((v) => v, failClient);
        sources.push(...list.sources);
        mountLimit = list.mountLimit;
        if (!list.hasMore) break;
    }
    return { sources, mountLimit };
}

function describeState(state: SourceStateView): string {
    switch (state.kind) {
        case "staging":
            return state.total === null ? "waits for its first pass" : `staging ${state.done} of ${state.total}`;
        case "ready":
            return "ready";
        case "unreachable":
            return `unreachable: ${describeUnreachable(state.reason)}`;
        case "refused":
            return `refused: ${describeSourceRule(state.rule)}`;
        default: {
            const exhaustive: never = state;
            throw new Error(`unhandled source state: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** `inflexa source ls [--project <p>] [--json]` — list the sources of the project, the newest attach first. */
export async function sourceLs(flags: { project?: string; json?: boolean }, opts: ClientOpts = DEFAULT_CLIENT_OPTS): Promise<void> {
    const project = await commandProject(flags.project, opts);
    const { sources, mountLimit } = await allSources(project.id, opts);
    if (flags.json === true) {
        console.log(JSON.stringify({ project: project.id, mountLimit, sources }, null, 2));
        return;
    }
    if (sources.length === 0) {
        console.log(`  Project "${displayPath(project.name)}" has no source. Add one with \`inflexa source add <path>\`.`);
        return;
    }
    console.log(`  Sources of project "${displayPath(project.name)}" (${sources.length}):`);
    for (const source of sources) {
        console.log(
            `    ${source.isDir ? "dir " : "file"}  ${displayPath(source.path)}  (${describeState(source.state)}${source.sizeAlert ? ", above 500 GB" : ""})`,
        );
    }
    if (sources.length > mountLimit) console.log(`  Only the ${mountLimit} newest sources mount in a sandbox.`);
}

/** `inflexa source add <paths...> [--project <p>]` — attach folders or files to the project. */
export async function sourceAdd(paths: string[], flags: { project?: string }, opts: ClientOpts = DEFAULT_CLIENT_OPTS): Promise<void> {
    const project = await commandProject(flags.project, opts);
    const cwd = process.cwd();
    const absolute = paths.map((path) => expandAndResolve(cwd, path));
    const probe = (await probeSources(project.id, absolute, opts)).match((v) => v, failClient);
    if (probe.copyWarning !== null && !(await confirm(`${probe.copyWarning} Continue?`))) {
        console.log("Cancelled.");
        return;
    }
    const attached = (await attachSources(project.id, absolute, opts)).match((v) => v, failClient);
    console.log(`  Attached to project "${displayPath(project.name)}": ${attached.attached.map((source) => displayPath(source.path)).join(", ")}`);
}

/**
 * The source of the project that `path` names: its stored path, or the real path of the argument. Thus a source on a
 * disk that is not connected can be named.
 */
async function matchSource(projectId: string, projectName: string, path: string, opts: ClientOpts): Promise<SourceView> {
    const absolute = expandAndResolve(process.cwd(), path);
    const real = await realpath(absolute).then(
        (resolved) => resolved,
        () => null,
    );
    const { sources } = await allSources(projectId, opts);
    const match = sources.find((source) => source.path === absolute || source.path === real);
    if (match === undefined) fail(`Project "${displayPath(projectName)}" has no source at ${displayPath(absolute)}.`);
    return match;
}

/** `inflexa source rm <path> [--project <p>]` — detach a source from the project. */
export async function sourceRm(path: string, flags: { project?: string }, opts: ClientOpts = DEFAULT_CLIENT_OPTS): Promise<void> {
    const project = await commandProject(flags.project, opts);
    const match = await matchSource(project.id, project.name, path, opts);
    (await detachSource(project.id, match.id, opts)).match(() => undefined, failClient);
    console.log(`  Detached ${displayPath(match.path)} from project "${displayPath(project.name)}".`);
}

/**
 * `inflexa source refresh <path> [--project <p>]` — stage the changes of a source now, and print what the pass did.
 * A refresh also starts again a profile of the source that failed.
 */
export async function sourceRefresh(path: string, flags: { project?: string }, opts: ClientOpts = DEFAULT_CLIENT_OPTS): Promise<void> {
    const project = await commandProject(flags.project, opts);
    const match = await matchSource(project.id, project.name, path, opts);
    const source = (await refreshSource(project.id, match.id, opts)).match((v) => v, failClient);
    console.log(`  ${displayPath(source.path)}: ${describeState(source.state)}`);
    const report = source.lastPass;
    if (report === null) return;
    const { files, staged, unchanged, removed, kept } = report.counts;
    console.log(`  ${files} files: ${staged} staged, ${unchanged} unchanged, ${removed} removed, ${kept} kept.`);
    for (const reason of PASS_REASONS) {
        const count = report.counts[reason] ?? 0;
        if (count === 0) continue;
        console.log(`  ${count} left out. ${describePassReason(reason)}`);
        for (const skipped of report.paths[reason] ?? []) console.log(`    ${displayPath(skipped)}`);
    }
}
