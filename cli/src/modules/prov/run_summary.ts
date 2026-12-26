import { err, ok, type Result } from "neverthrow";
import {
    computeReachable,
    deriveLineageModel,
    type LineageActivityNode,
    type LineageAgentNode,
    type LineageEdge,
    type LineageEdgeKind,
    type LineageModel,
    type LineageNode,
} from "@inflexa-ai/prov-kernel";

import type {
    LineageFormat,
    ProvRunAgentEntry,
    ProvRunFileEntry,
    ProvRunListEntry,
    ProvRunStepEntry,
    ProvRunSummaryJson,
    ProvRunSummaryView,
} from "../../api/provenance.ts";
import type { DbError } from "../../db/errors.ts";
import { getAnalysisProvenance } from "../../db/primary_query.ts";
import { visibleRow } from "../../lib/env.ts";
import { withoutPrefix } from "../../lib/text.ts";
import type { Analysis } from "../../types/analysis.ts";
import { dotQuoted, identityText, localpart, mermaidIds, mermaidLabel, shortHash } from "./lineage.ts";

/** Why a run reference names no single run of the document. */
export type RunRefError =
    | { readonly type: "not_found"; readonly knownRuns: readonly ProvRunListEntry[] }
    | { readonly type: "ambiguous"; readonly candidates: readonly ProvRunListEntry[] };

/** Why the stored document of an analysis gives no runs. */
export type AnalysisRunsError =
    | { readonly type: "no_provenance"; readonly message: string }
    | { readonly type: "corrupt"; readonly cause: unknown }
    | { readonly type: "storage"; readonly cause: DbError };

export type AnalysisRunSummaryError = AnalysisRunsError | { readonly type: "ref"; readonly error: RunRefError; readonly message: string };

/** The records of one run: the nodes and the asserted edges between them. `writers` tells who wrote each file with a recorded writer. */
export type RunScope = {
    readonly run: LineageActivityNode;
    readonly approval: LineageActivityNode | undefined;
    readonly graph: LineageModel;
    readonly writers: ReadonlyMap<string, "run" | "other">;
};

/** Sound as a type predicate, because `kind` alone discriminates the node union. */
function isActivity(node: LineageNode, activity: LineageActivityNode["activity"]): node is LineageActivityNode {
    return node.kind === "activity" && node.activity === activity;
}

function runIdOf(node: LineageActivityNode): string {
    return node.runId ?? withoutPrefix(localpart(node.qn), "run-");
}

/** The prefix of the QName of each step of a run (`step-{runId}-{stepId}`). */
function stepPrefix(run: LineageActivityNode): string {
    return `step-${runIdOf(run)}-`;
}

/** A step that did not settle records no step id, thus its QName gives it. */
function stepIdOf(step: LineageActivityNode, run: LineageActivityNode): string {
    return step.stepId ?? withoutPrefix(localpart(step.qn), stepPrefix(run));
}

function toRunListEntry(node: LineageActivityNode): ProvRunListEntry {
    return {
        qn: node.qn,
        runId: runIdOf(node),
        status: node.status,
        startedAt: node.startTime,
        endedAt: node.endTime,
        durationMs: node.durationMs,
        planSummary: node.planSummary,
    };
}

function runNodesOf(model: LineageModel): LineageActivityNode[] {
    return model.nodes
        .filter((n) => isActivity(n, "run"))
        .sort((a, b) => (a.startTime ?? "").localeCompare(b.startTime ?? "") || runIdOf(a).localeCompare(runIdOf(b)));
}

/** The runs of the document, by start time. */
export function listRunsInModel(model: LineageModel): ProvRunListEntry[] {
    return runNodesOf(model).map(toRunListEntry);
}

/** Resolve `ref` to one run: an exact run id or QName first, then a unique prefix or suffix of a run id. */
export function resolveRunRef(model: LineageModel, ref: string): Result<LineageActivityNode, RunRefError> {
    const runs = runNodesOf(model);
    const exact = runs.find((n) => runIdOf(n) === ref) ?? runs.find((n) => n.qn === ref || localpart(n.qn) === ref);
    if (exact !== undefined) return ok(exact);
    const [hit, ...others] = runs.filter((n) => runIdOf(n).startsWith(ref) || runIdOf(n).endsWith(ref));
    if (hit === undefined) return err({ type: "not_found", knownRuns: runs.map(toRunListEntry) });
    return others.length === 0 ? ok(hit) : err({ type: "ambiguous", candidates: [hit, ...others].map(toRunListEntry) });
}

/**
 * The records of one run. The walk goes forward over `informed` and `generated` only: a `used` edge leads from an
 * output into each later run that read it. The reads, the agents, and the approval are one edge away from the walk.
 */
export function scopeRun(model: LineageModel, run: LineageActivityNode): RunScope {
    // Only `step_completed` links a step to its run, thus a step that did not settle has no edge to it.
    const linked = new Set(model.edges.filter((e) => e.kind === "informed").map((e) => e.from));
    // The longest prefix wins, because a host can give a run id that starts with a different one.
    const runs = runNodesOf(model).sort((a, b) => stepPrefix(b).length - stepPrefix(a).length);
    const openSteps = model.nodes.filter(
        (n) => isActivity(n, "step") && !linked.has(n.qn) && runs.find((r) => localpart(n.qn).startsWith(stepPrefix(r)))?.qn === run.qn,
    );
    const walk = computeReachable(model, [run.qn, ...openSteps.map((n) => n.qn)], { direction: "forward", edgeKinds: ["informed", "generated"] });

    const nodeByQn = new Map(model.nodes.map((n) => [n.qn, n]));
    const activities = new Set(walk.nodes.filter((n) => n.kind === "activity").map((n) => n.qn));
    const edges = [...walk.edges];

    let approval: LineageActivityNode | undefined;
    for (const edge of model.edges) {
        const informant = edge.kind === "informed" && edge.from === run.qn ? nodeByQn.get(edge.to) : undefined;
        if (informant?.kind !== "activity") continue;
        approval = informant;
        edges.push(edge);
    }

    for (const edge of model.edges) {
        const isRead = edge.kind === "used" && activities.has(edge.from) && nodeByQn.get(edge.to)?.kind !== "analysis";
        const isAgent = edge.kind === "associated" && (activities.has(edge.from) || edge.from === approval?.qn);
        if (isRead || isAgent) edges.push(edge);
    }

    const inScope = new Set([...walk.nodes.map((n) => n.qn), ...edges.flatMap((e) => [e.from, e.to])]);
    const writers = new Map(model.edges.filter((e) => e.kind === "generated").map((e) => [e.from, activities.has(e.to) ? "run" : "other"] as const));
    return { run, approval, graph: { nodes: model.nodes.filter((n) => inScope.has(n.qn)), edges }, writers };
}

/** A file record is shared by each run that reads it, thus the entry leaves out the `source` that the last reader gave. */
function toFileEntry(node: LineageNode): ProvRunFileEntry {
    if (node.kind === "file") return { qn: node.qn, path: node.path ?? null, hash: node.hash ?? null, size: node.size };
    return { qn: node.qn, path: node.kind === "input" ? (node.path ?? null) : null, hash: null };
}

/**
 * The script path of each command that no read of the command has. A later emission of a command can resolve its
 * script, and the attribute of the earlier emission stays.
 */
function attributionGaps(graph: LineageModel): Map<string, string> {
    const gaps = new Map<string, string>();
    for (const n of graph.nodes) if (n.kind === "activity" && n.unresolvedScript !== undefined) gaps.set(n.qn, n.unresolvedScript);
    const pathByQn = new Map(graph.nodes.map((n) => [n.qn, toFileEntry(n).path]));
    for (const e of graph.edges) if (e.kind === "used" && gaps.get(e.from) === pathByQn.get(e.to)) gaps.delete(e.from);
    return gaps;
}

/** The entries with no duplicate record, by path. */
function byPath(files: readonly ProvRunFileEntry[]): ProvRunFileEntry[] {
    return [...new Map(files.map((f) => [f.qn, f])).values()].sort((a, b) => (a.path ?? a.qn).localeCompare(b.path ?? b.qn));
}

/** Project the scope of a run to the JSON shape that each text format also reads. */
export function buildRunSummary(scope: RunScope): ProvRunSummaryJson {
    const { run, approval, graph } = scope;
    const gaps = attributionGaps(graph);
    const nodeByQn = new Map(graph.nodes.map((n) => [n.qn, n]));
    const neighbors = new Map<string, LineageNode[]>();
    for (const edge of graph.edges) {
        // An activity owns its reads and its agents (`from`), its outputs and its children (`to`).
        const [activity, other] = edge.kind === "used" || edge.kind === "associated" ? [edge.from, edge.to] : [edge.to, edge.from];
        const node = nodeByQn.get(other);
        if (node === undefined) continue;
        const key = `${edge.kind} ${activity}`;
        const list = neighbors.get(key);
        if (list === undefined) neighbors.set(key, [node]);
        else list.push(node);
    }
    const of = (kind: LineageEdgeKind, activityQn: string): readonly LineageNode[] => neighbors.get(`${kind} ${activityQn}`) ?? [];
    const files = (kind: "used" | "generated", activityQn: string): ProvRunFileEntry[] => byPath(of(kind, activityQn).map(toFileEntry));
    const agents = (activityQn: string): LineageAgentNode[] => of("associated", activityQn).filter((n) => n.kind === "agent");
    const models = (activityQn: string): string[] =>
        agents(activityQn)
            .filter((a) => a.agent === "model")
            .map((a) => a.model ?? a.label)
            .sort();
    const children = (activityQn: string, activity: LineageActivityNode["activity"]): LineageActivityNode[] =>
        of("informed", activityQn).filter((n) => isActivity(n, activity));

    const steps = graph.nodes
        .filter((n) => isActivity(n, "step"))
        .map((step): ProvRunStepEntry => ({
            qn: step.qn,
            stepId: stepIdOf(step, run),
            status: step.status,
            endedAt: step.endTime,
            durationMs: step.durationMs,
            models: models(step.qn),
            commands: children(step.qn, "command").map((cmd) => {
                const inputs = files("used", cmd.qn);
                return {
                    qn: cmd.qn,
                    command: cmd.command,
                    args: cmd.args,
                    exitCode: cmd.exitCode,
                    durationMs: cmd.durationMs,
                    unresolvedScript: gaps.get(cmd.qn),
                    models: models(cmd.qn),
                    inputs,
                    outputs: files("generated", cmd.qn),
                };
            }),
            fileTools: children(step.qn, "file_tool").map((call) => ({
                qn: call.qn,
                tool: call.tool,
                invocationId: call.invocationId,
                template: call.template,
                models: models(call.qn),
                outputs: files("generated", call.qn),
            })),
            inputs: files("used", step.qn),
            leafOutputs: files("generated", step.qn),
        }))
        .sort((a, b) => a.stepId.localeCompare(b.stepId));

    const entitiesOf = (kind: "used" | "generated", end: (e: LineageEdge) => string): ProvRunFileEntry[] =>
        byPath(
            graph.edges
                .filter((e) => e.kind === kind)
                .map((e) => nodeByQn.get(end(e)))
                .filter((n) => n !== undefined)
                .map(toFileEntry),
        );
    const outputs = entitiesOf("generated", (e) => e.from);
    // The manifest of a step leaves out some files, for example a cache. Such a file has no writer, thus its folder decides.
    const isInput = (f: ProvRunFileEntry): boolean => {
        const writer = scope.writers.get(f.qn);
        return writer === undefined ? f.path?.startsWith(`runs/${runIdOf(run)}/`) !== true : writer === "other";
    };
    const actor = (a: LineageAgentNode): ProvRunAgentEntry => ({ qn: a.qn, agent: a.agent, label: a.label });
    const allAgents = graph.nodes.filter((n) => n.kind === "agent");

    return {
        run: toRunListEntry(run),
        approval:
            approval === undefined ? null : { qn: approval.qn, approvedAt: approval.startTime ?? approval.endTime, actors: agents(approval.qn).map(actor) },
        actors: allAgents.map(actor),
        models: allAgents
            .filter((a) => a.agent === "model")
            .map((a) => a.model ?? a.label)
            .sort(),
        steps,
        inputs: entitiesOf("used", (e) => e.to).filter(isInput),
        outputs,
        edges: graph.edges,
    };
}

/** Join the rows of a text. A script in the sandbox can choose a path or a command line, thus no row can act on the terminal. */
function rowsText(rows: readonly string[]): string {
    return rows.map(visibleRow).join("\n");
}

function commandText(cmd: { command?: string; args?: string }): string {
    return [cmd.command ?? "command", cmd.args].filter(Boolean).join(" ");
}

function fileText(f: ProvRunFileEntry): string {
    return `${f.path ?? f.qn}  (${identityText(f.hash)})`;
}

/** Render a run for a person. */
export function formatRunSummaryTree(summary: ProvRunSummaryJson): string {
    const { run, approval } = summary;
    const lines = [["Run " + run.runId, run.status && `[${run.status}]`, run.durationMs !== undefined && `(${run.durationMs}ms)`].filter(Boolean).join("  ")];
    if (run.planSummary !== undefined) lines.push(`  Plan:     ${run.planSummary}`);
    if (run.startedAt !== undefined) lines.push(`  Started:  ${run.startedAt}`);
    if (run.endedAt !== undefined) lines.push(`  Ended:    ${run.endedAt}`);
    if (approval !== null) {
        const who = approval.actors.map((a) => a.label).join(", ") || "unknown";
        lines.push(`  Approval: ${who}${approval.approvedAt === undefined ? "" : ` at ${approval.approvedAt}`}`);
    }
    if (summary.models.length > 0) lines.push(`  Models:   ${summary.models.join(", ")}`);
    if (summary.inputs.length > 0) lines.push("  Inputs:", ...summary.inputs.map((f) => `    - ${fileText(f)}`));

    lines.push(summary.steps.length === 0 ? "  Steps:    (none recorded)" : "  Steps:");
    let gaps = 0;
    for (const [i, step] of summary.steps.entries()) {
        const children: { text: string; under: string[] }[] = [];
        for (const cmd of step.commands) {
            const under = cmd.outputs.map((f) => `out: ${fileText(f)}`);
            if (cmd.unresolvedScript !== undefined) {
                gaps += 1;
                under.push(`gap: unresolved script ${cmd.unresolvedScript}`);
            }
            children.push({ text: `cmd: ${commandText(cmd)}${cmd.exitCode === undefined ? "" : ` (exit ${cmd.exitCode})`}`, under });
        }
        for (const call of step.fileTools) {
            const template = call.template === undefined ? "" : ` [template ${call.template.template}]`;
            children.push({ text: `file_tool: ${call.tool ?? "file_tool"}${template}`, under: call.outputs.map((f) => `out: ${fileText(f)}`) });
        }
        for (const f of step.leafOutputs) children.push({ text: `leaf out: ${fileText(f)}`, under: [] });

        const [branch, rail] = connectors(i, summary.steps.length);
        const facts = `${step.status === undefined ? " [not settled]" : ` [${step.status}]`}${step.durationMs === undefined ? "" : ` (${step.durationMs}ms)`}`;
        lines.push(`    ${branch}step ${step.stepId}${facts}`);
        for (const [j, child] of children.entries()) {
            const [childBranch, childRail] = connectors(j, children.length);
            lines.push(`    ${rail}${childBranch}${child.text}`);
            for (const [k, text] of child.under.entries()) lines.push(`    ${rail}${childRail}${connectors(k, child.under.length)[0]}${text}`);
        }
    }

    if (summary.outputs.length > 0) lines.push(`  Outputs (${summary.outputs.length}):`, ...summary.outputs.map((f) => `    - ${fileText(f)}`));
    if (gaps > 0) lines.push("", `${gaps} attribution gap${gaps === 1 ? "" : "s"}: script paths that no recorded read of the command holds`);
    return rowsText(lines);
}

/** The branch of a tree row, and the rail that its children continue. */
function connectors(index: number, count: number): readonly [branch: string, rail: string] {
    return index === count - 1 ? ["└─ ", "   "] : ["├─ ", "│  "];
}

type GraphShape = "entity" | "activity" | "agent";

function graphNodesOf(scope: RunScope): { qn: string; shape: GraphShape; label: string }[] {
    const gaps = attributionGaps(scope.graph);
    return scope.graph.nodes.map((n) => {
        if (n.kind === "agent") return { qn: n.qn, shape: "agent", label: `${n.agent}: ${n.label}` };
        if (n.kind !== "activity")
            return { qn: n.qn, shape: "entity", label: n.kind === "file" ? `${n.path ?? n.qn} (${shortHash(n.hash ?? null)})` : n.label };
        if (n.activity === "step") return { qn: n.qn, shape: "activity", label: `step ${stepIdOf(n, scope.run)} [${n.status ?? "not settled"}]` };
        const name = n.activity === "action" ? (n.actionType ?? n.label) : n.activity === "command" ? commandText(n) : `${n.activity} ${n.label}`;
        const gap = gaps.get(n.qn);
        const facts = [n.status, n.exitCode === undefined ? undefined : `exit ${n.exitCode}`, gap && `unresolved script ${gap}`].filter((f) => f !== undefined);
        return { qn: n.qn, shape: "activity", label: [name, ...facts.map((f) => `[${f}]`)].join(" ") };
    });
}

const DOT_SHAPES = { entity: "box", activity: "ellipse", agent: "house" } as const satisfies Record<GraphShape, string>;

/** Render the records of a run as Graphviz DOT. */
export function formatRunDot(scope: RunScope): string {
    return rowsText([
        "digraph run_provenance {",
        ...graphNodesOf(scope).map((n) => `    ${dotQuoted(n.qn)} [shape=${DOT_SHAPES[n.shape]}, label=${dotQuoted(n.label)}];`),
        ...scope.graph.edges.map((e) => `    ${dotQuoted(e.from)} -> ${dotQuoted(e.to)} [label=${dotQuoted(e.kind)}];`),
        "}",
    ]);
}

const MERMAID_BRACKETS = { entity: ["([", "])"], activity: ["[", "]"], agent: ["{{", "}}"] } as const satisfies Record<GraphShape, readonly [string, string]>;

/** Render the records of a run as Mermaid `flowchart` source. */
export function formatRunMermaid(scope: RunScope): string {
    const idOf = mermaidIds();
    return rowsText([
        "flowchart LR",
        ...graphNodesOf(scope).map((n) => `    ${idOf(n.qn)}${MERMAID_BRACKETS[n.shape][0]}${mermaidLabel(n.label)}${MERMAID_BRACKETS[n.shape][1]}`),
        ...scope.graph.edges.map((e) => `    ${idOf(e.from)} -->|${e.kind}| ${idOf(e.to)}`),
    ]);
}

function describeRunRefError(error: RunRefError, ref: string, analysisName: string): string {
    const list = (runs: readonly ProvRunListEntry[]): string[] => runs.map((r) => `  ${r.runId}${r.status === undefined ? "" : `  [${r.status}]`}`);
    if (error.type === "ambiguous") return rowsText([`Run reference "${ref}" is ambiguous — candidates:`, ...list(error.candidates)]);
    const known = error.knownRuns.length === 0 ? [] : ["Known runs:", ...list(error.knownRuns)];
    return rowsText([`No run matching "${ref}" in the provenance of "${analysisName}".`, ...known]);
}

function loadModel(analysis: Analysis): Result<LineageModel, AnalysisRunsError> {
    return getAnalysisProvenance(analysis.id)
        .mapErr((cause): AnalysisRunsError => ({ type: "storage", cause }))
        .andThen((stored) =>
            stored === null
                ? err<string, AnalysisRunsError>({
                      type: "no_provenance",
                      message: visibleRow(`No provenance recorded for "${analysis.name}" yet — run an analysis first.`),
                  })
                : ok(stored),
        )
        .andThen((stored) => deriveLineageModel(stored).mapErr((e): AnalysisRunsError => ({ type: "corrupt", cause: e.cause })));
}

/** The runs that the stored document of `analysis` records. */
export function listAnalysisRuns(analysis: Analysis): Result<ProvRunListEntry[], AnalysisRunsError> {
    return loadModel(analysis).map(listRunsInModel);
}

/** Resolve `ref` in the stored document of `analysis`, and render that run in `format`. */
export function summarizeAnalysisRun(analysis: Analysis, ref: string, format: LineageFormat): Result<ProvRunSummaryView, AnalysisRunSummaryError> {
    return loadModel(analysis).andThen((model) =>
        resolveRunRef(model, ref)
            .mapErr((error): AnalysisRunSummaryError => ({ type: "ref", error, message: describeRunRefError(error, ref, analysis.name) }))
            .map((run): ProvRunSummaryView => {
                const scope = scopeRun(model, run);
                switch (format) {
                    case "json":
                        return { format, summary: buildRunSummary(scope) };
                    case "dot":
                        return { format, text: formatRunDot(scope) };
                    case "mermaid":
                        return { format, text: formatRunMermaid(scope) };
                    case "tree":
                        return { format, text: formatRunSummaryTree(buildRunSummary(scope)) };
                    default: {
                        const exhaustive: never = format;
                        throw new Error(`unhandled run summary format: ${String(exhaustive)}`);
                    }
                }
            }),
    );
}
