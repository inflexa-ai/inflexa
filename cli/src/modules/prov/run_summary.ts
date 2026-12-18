import { err, ok, type Result } from "neverthrow";
import {
    computeReachable,
    deriveLineageModel,
    type LineageActivityNode,
    type LineageAgentNode,
    type LineageEdge,
    type LineageModel,
    type LineageNode,
} from "@inflexa-ai/prov-kernel";

import type {
    LineageFormat,
    ProvRunAgentEntry,
    ProvRunApprovalEntry,
    ProvRunCommandEntry,
    ProvRunFileEntry,
    ProvRunFileToolEntry,
    ProvRunGraphEdge,
    ProvRunListEntry,
    ProvRunStepEntry,
    ProvRunSummaryJson,
    ProvRunSummaryView,
    ProvRunUnresolvedScript,
} from "../../api/provenance.ts";
import { withoutPrefix } from "../../lib/text.ts";
import type { Analysis } from "../../types/analysis.ts";
import { getAnalysisProvenance, type ProvDocumentReadError } from "./document.ts";
import { dotQuoted, localpart, makeMermaidIdMapper, mermaidLabel, shortHash } from "./lineage.ts";

// Run-scoped provenance projection backed by `@inflexa-ai/prov-kernel`'s `computeReachable`.
// Isolates one run's execution spine (`informed`), generated outputs (`informed` + `generated`,
// deliberately excluding `used` so downstream runs reading those outputs never leak in), 1-hop
// direct inputs (`used`, excluding the analysis subject), 1-hop plan approval (backward `informed`),
// and 1-hop associated actors and models (`associated`).

/** Why a run reference failed to resolve inside an analysis's provenance document. */
export type RunRefError =
    | { readonly type: "not_found"; readonly knownRuns: readonly ProvRunListEntry[] }
    | { readonly type: "ambiguous"; readonly candidates: readonly ProvRunListEntry[] };

/** Why listing or summarizing runs for a stored analysis failed. */
export type AnalysisRunSummaryError =
    | ProvDocumentReadError
    | { readonly type: "no_provenance"; readonly message: string }
    | { readonly type: "ref"; readonly error: RunRefError; readonly message: string };

function runIdOf(node: LineageActivityNode): string {
    return node.runId ?? withoutPrefix(localpart(node.qn), "run-");
}

/** Shared predicate: a script path is an unresolved attribution gap only when no recorded command input resolved to that path. */
function hasUnresolvedScriptGap(cmd: { readonly unresolvedScript?: string; readonly inputs: readonly { readonly path: string | null }[] }): boolean {
    return cmd.unresolvedScript !== undefined && !cmd.inputs.some((f) => f.path === cmd.unresolvedScript);
}

function toRunListEntry(node: LineageActivityNode): ProvRunListEntry {
    const entry: {
        qn: string;
        runId: string;
        status?: string;
        startedAt?: string;
        endedAt?: string;
        durationMs?: number;
        planSummary?: string;
    } = {
        qn: node.qn,
        runId: runIdOf(node),
    };
    if (node.status !== undefined) entry.status = node.status;
    if (node.startTime !== undefined) entry.startedAt = node.startTime;
    if (node.endTime !== undefined) entry.endedAt = node.endTime;
    if (node.durationMs !== undefined) entry.durationMs = node.durationMs;
    if (node.planSummary !== undefined) entry.planSummary = node.planSummary;
    return entry;
}

function toFileEntry(node: LineageNode): ProvRunFileEntry {
    const entry: {
        qn: string;
        path: string | null;
        hash: string | null;
        size?: number;
        producer?: string;
        source?: string;
    } = {
        qn: node.qn,
        path: (node.kind === "file" || node.kind === "input") && node.path !== undefined ? node.path : null,
        hash: node.kind === "file" && node.hash !== undefined ? node.hash : null,
    };
    if (node.kind === "file") {
        if (node.size !== undefined) entry.size = node.size;
        if (node.producer !== undefined) entry.producer = node.producer;
        if (node.source !== undefined) entry.source = node.source;
    }
    return entry;
}

function toAgentEntry(node: LineageAgentNode): ProvRunAgentEntry {
    const entry: { qn: string; agent: "system" | "user" | "model"; label: string; model?: string } = {
        qn: node.qn,
        agent: node.agent,
        label: node.label,
    };
    if (node.model !== undefined) entry.model = node.model;
    return entry;
}

function runActivityNodes(model: LineageModel): LineageActivityNode[] {
    const runs: LineageActivityNode[] = [];
    for (const n of model.nodes) {
        if (n.kind === "activity" && n.activity === "run") runs.push(n);
    }
    return runs;
}

/** Extract all recorded run entries from a derived {@link LineageModel}, ordered chronologically by start time then runId. */
export function listRunsInModel(model: LineageModel): ProvRunListEntry[] {
    const runs = runActivityNodes(model).map(toRunListEntry);
    return runs.sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? "") || a.runId.localeCompare(b.runId));
}

/**
 * Resolve a run reference against `activity: "run"` nodes in `model`:
 * 1. Exact `runId`, full QName (`inflexa:run-<id>`), or localpart (`run-<id>`).
 * 2. Unique prefix or suffix abbreviation of `runId`.
 */
export function resolveRunRef(model: LineageModel, ref: string): Result<LineageActivityNode, RunRefError> {
    const runNodes = runActivityNodes(model);
    const exact = runNodes.filter((n) => runIdOf(n) === ref || n.qn === ref || localpart(n.qn) === ref);
    const [exactHit, exactOther] = exact;
    if (exactHit !== undefined && exactOther === undefined) return ok(exactHit);
    if (exact.length > 1) return err({ type: "ambiguous", candidates: exact.map(toRunListEntry) });

    if (ref.length > 0) {
        const abbrev = runNodes.filter((n) => {
            const id = runIdOf(n);
            return id.startsWith(ref) || id.endsWith(ref);
        });
        const [hit, other] = abbrev;
        if (hit !== undefined && other === undefined) return ok(hit);
        if (abbrev.length > 1) return err({ type: "ambiguous", candidates: abbrev.map(toRunListEntry) });
    }

    return err({ type: "not_found", knownRuns: listRunsInModel(model) });
}

/**
 * Build the strictly run-scoped provenance summary over `model` for `runNode` using
 * `@inflexa-ai/prov-kernel`'s {@link computeReachable}.
 */
export function buildRunSummary(model: LineageModel, runNode: LineageActivityNode): ProvRunSummaryJson {
    const nodeByQn = new Map<string, LineageNode>(model.nodes.map((n) => [n.qn, n]));

    // 1. Execution activity spine: run -> steps -> commands & file_tool calls (forward informed).
    const spine = computeReachable(model, [runNode.qn], { direction: "forward", edgeKinds: ["informed"] });
    const spineQns = new Set(spine.nodes.map((n) => n.qn));

    // 2. Generated outputs: spine + every entity generated by a spine activity (excludes `used`,
    //    so downstream runs that later consumed those outputs are never pulled in).
    const produced = computeReachable(model, [runNode.qn], { direction: "forward", edgeKinds: ["informed", "generated"] });

    // Collect subgraph edges deterministically, deduped by edge id.
    const graphEdges = new Map<string, LineageEdge>();
    const addEdge = (edge: LineageEdge): void => {
        if (!graphEdges.has(edge.id)) graphEdges.set(edge.id, edge);
    };
    for (const edge of produced.edges) addEdge(edge);

    // 3. Plan approval: 1-hop backward `informed` edge from runQn -> ApprovePlan activity.
    let approvalNode: LineageActivityNode | undefined;
    for (const edge of model.edges) {
        if (edge.kind !== "informed" || edge.from !== runNode.qn) continue;
        const target = nodeByQn.get(edge.to);
        if (target?.kind === "activity" && target.activity === "action") {
            approvalNode = target;
            addEdge(edge);
            break;
        }
    }

    // Index 1-hop edges touching the spine (and approval).
    const associatedByActivity = new Map<string, LineageAgentNode[]>();
    const usedByActivity = new Map<string, LineageNode[]>();
    const generatedByActivity = new Map<string, LineageNode[]>();
    const childrenByParentActivity = new Map<string, LineageActivityNode[]>();

    const push = <T>(map: Map<string, T[]>, key: string, item: T): void => {
        const list = map.get(key);
        if (list !== undefined) list.push(item);
        else map.set(key, [item]);
    };

    for (const edge of produced.edges) {
        if (edge.kind === "informed") {
            const child = nodeByQn.get(edge.from);
            if (child?.kind === "activity") push(childrenByParentActivity, edge.to, child);
        } else if (edge.kind === "generated") {
            const entity = nodeByQn.get(edge.from);
            if (entity !== undefined) push(generatedByActivity, edge.to, entity);
        }
    }

    const actorScopeQns = new Set(spineQns);
    if (approvalNode !== undefined) actorScopeQns.add(approvalNode.qn);

    for (const edge of model.edges) {
        if (edge.kind === "used" && spineQns.has(edge.from)) {
            const target = nodeByQn.get(edge.to);
            if (target !== undefined && target.kind !== "analysis") {
                push(usedByActivity, edge.from, target);
                addEdge(edge);
            }
        } else if (edge.kind === "associated" && actorScopeQns.has(edge.from)) {
            const agent = nodeByQn.get(edge.to);
            if (agent?.kind === "agent") {
                push(associatedByActivity, edge.from, agent);
                addEdge(edge);
            }
        }
    }

    const dedupeFiles = (nodes: readonly LineageNode[]): ProvRunFileEntry[] => {
        const map = new Map<string, ProvRunFileEntry>();
        for (const n of nodes) {
            if (!map.has(n.qn)) map.set(n.qn, toFileEntry(n));
        }
        return [...map.values()].sort((a, b) => (a.path ?? a.qn).localeCompare(b.path ?? b.qn));
    };

    const modelsOf = (activityQn: string): string[] => {
        const agents = associatedByActivity.get(activityQn) ?? [];
        const names = new Set<string>();
        for (const agent of agents) {
            if (agent.agent === "model") names.add(agent.model ?? agent.label);
        }
        return [...names].sort();
    };

    const allActors = new Map<string, ProvRunAgentEntry>();
    const allModels = new Set<string>();
    for (const agents of associatedByActivity.values()) {
        for (const agent of agents) {
            if (!allActors.has(agent.qn)) allActors.set(agent.qn, toAgentEntry(agent));
            if (agent.agent === "model") allModels.add(agent.model ?? agent.label);
        }
    }

    const approval: ProvRunApprovalEntry | null =
        approvalNode === undefined
            ? null
            : {
                  qn: approvalNode.qn,
                  approvedAt: approvalNode.startTime ?? approvalNode.endTime,
                  actors: [...new Map((associatedByActivity.get(approvalNode.qn) ?? []).map((a) => [a.qn, toAgentEntry(a)])).values()],
              };

    const unresolvedScripts: ProvRunUnresolvedScript[] = [];
    const allOutputNodes: LineageNode[] = [];
    const allInputNodes: LineageNode[] = [];

    const stepNodes = (childrenByParentActivity.get(runNode.qn) ?? []).filter((n) => n.activity === "step");
    stepNodes.sort((a, b) => (a.stepId ?? a.qn).localeCompare(b.stepId ?? b.qn));

    const steps: ProvRunStepEntry[] = stepNodes.map((stepNode) => {
        const stepId = stepNode.stepId ?? localpart(stepNode.qn);
        const stepChildren = childrenByParentActivity.get(stepNode.qn) ?? [];

        const cmdNodes = stepChildren.filter((c) => c.activity === "command").sort((a, b) => (a.command ?? a.qn).localeCompare(b.command ?? b.qn));
        const commands: ProvRunCommandEntry[] = cmdNodes.map((cmd) => {
            const cmdInputs = dedupeFiles(usedByActivity.get(cmd.qn) ?? []);
            const cmdOutputs = dedupeFiles(generatedByActivity.get(cmd.qn) ?? []);
            for (const n of usedByActivity.get(cmd.qn) ?? []) allInputNodes.push(n);
            for (const n of generatedByActivity.get(cmd.qn) ?? []) allOutputNodes.push(n);
            if (hasUnresolvedScriptGap({ unresolvedScript: cmd.unresolvedScript, inputs: cmdInputs }) && cmd.unresolvedScript !== undefined) {
                unresolvedScripts.push({
                    activityQn: cmd.qn,
                    stepId,
                    command: cmd.command,
                    scriptPath: cmd.unresolvedScript,
                });
            }
            const entry: {
                qn: string;
                command?: string;
                args?: string;
                exitCode?: number;
                durationMs?: number;
                unresolvedScript?: string;
                models: string[];
                inputs: ProvRunFileEntry[];
                outputs: ProvRunFileEntry[];
            } = {
                qn: cmd.qn,
                models: modelsOf(cmd.qn),
                inputs: cmdInputs,
                outputs: cmdOutputs,
            };
            if (cmd.command !== undefined) entry.command = cmd.command;
            if (cmd.args !== undefined) entry.args = cmd.args;
            if (cmd.exitCode !== undefined) entry.exitCode = cmd.exitCode;
            if (cmd.durationMs !== undefined) entry.durationMs = cmd.durationMs;
            if (cmd.unresolvedScript !== undefined) entry.unresolvedScript = cmd.unresolvedScript;
            return entry;
        });

        const toolNodes = stepChildren.filter((c) => c.activity === "file_tool").sort((a, b) => (a.tool ?? a.qn).localeCompare(b.tool ?? b.qn));
        const fileTools: ProvRunFileToolEntry[] = toolNodes.map((call) => {
            const callOutputs = dedupeFiles(generatedByActivity.get(call.qn) ?? []);
            for (const n of generatedByActivity.get(call.qn) ?? []) allOutputNodes.push(n);
            const entry: {
                qn: string;
                tool?: string;
                invocationId?: string;
                template?: ProvRunFileToolEntry["template"];
                models: string[];
                outputs: ProvRunFileEntry[];
            } = {
                qn: call.qn,
                models: modelsOf(call.qn),
                outputs: callOutputs,
            };
            if (call.tool !== undefined) entry.tool = call.tool;
            if (call.invocationId !== undefined) entry.invocationId = call.invocationId;
            if (call.template !== undefined) entry.template = call.template;
            return entry;
        });

        const stepInputs = dedupeFiles(usedByActivity.get(stepNode.qn) ?? []);
        const leafOutputs = dedupeFiles(generatedByActivity.get(stepNode.qn) ?? []);
        for (const n of usedByActivity.get(stepNode.qn) ?? []) allInputNodes.push(n);
        for (const n of generatedByActivity.get(stepNode.qn) ?? []) allOutputNodes.push(n);

        const stepEntry: {
            qn: string;
            stepId: string;
            status?: string;
            endedAt?: string;
            durationMs?: number;
            models: string[];
            commands: ProvRunCommandEntry[];
            fileTools: ProvRunFileToolEntry[];
            inputs: ProvRunFileEntry[];
            leafOutputs: ProvRunFileEntry[];
        } = {
            qn: stepNode.qn,
            stepId,
            models: modelsOf(stepNode.qn),
            commands,
            fileTools,
            inputs: stepInputs,
            leafOutputs,
        };
        if (stepNode.status !== undefined) stepEntry.status = stepNode.status;
        if (stepNode.endTime !== undefined) stepEntry.endedAt = stepNode.endTime;
        if (stepNode.durationMs !== undefined) stepEntry.durationMs = stepNode.durationMs;
        return stepEntry;
    });

    // External inputs exclude intra-run outputs (files generated by this very run).
    const outputQns = new Set(allOutputNodes.map((n) => n.qn));
    const directInputs = dedupeFiles(allInputNodes.filter((n) => !outputQns.has(n.qn)));
    const outputs = dedupeFiles(allOutputNodes);

    const edges: ProvRunGraphEdge[] = [...graphEdges.values()].map((e) => ({ id: e.id, kind: e.kind, from: e.from, to: e.to }));

    return {
        run: toRunListEntry(runNode),
        approval,
        actors: [...allActors.values()].sort((a, b) => a.qn.localeCompare(b.qn)),
        models: [...allModels].sort(),
        steps,
        inputs: directInputs,
        outputs,
        unresolvedScripts,
        edges,
    };
}

/** Render a human-readable tree summary for one run. */
export function formatRunSummaryTree(summary: ProvRunSummaryJson): string {
    const lines: string[] = [];
    const { run } = summary;
    const headerBits = [`Run ${run.runId}`];
    if (run.status !== undefined) headerBits.push(`[${run.status}]`);
    if (run.durationMs !== undefined) headerBits.push(`(${run.durationMs}ms)`);
    lines.push(headerBits.join("  "));
    if (run.planSummary !== undefined) lines.push(`  Plan:     ${run.planSummary}`);
    if (run.startedAt !== undefined) lines.push(`  Started:  ${run.startedAt}`);
    if (run.endedAt !== undefined) lines.push(`  Ended:    ${run.endedAt}`);
    if (summary.approval !== null) {
        const who = summary.approval.actors.map((a) => a.label).join(", ") || "unknown";
        const when = summary.approval.approvedAt !== undefined ? ` at ${summary.approval.approvedAt}` : "";
        lines.push(`  Approval: ${who}${when}`);
    }
    if (summary.models.length > 0) {
        lines.push(`  Models:   ${summary.models.join(", ")}`);
    }

    if (summary.inputs.length > 0) {
        lines.push("  Inputs:");
        for (const f of summary.inputs) {
            const src = f.source !== undefined ? `, source ${f.source}` : "";
            lines.push(`    - ${f.path ?? f.qn}  (hash ${shortHash(f.hash)}${src})`);
        }
    }

    if (summary.steps.length === 0) {
        lines.push("  Steps:    (none recorded)");
    } else {
        lines.push("  Steps:");
        for (const [si, step] of summary.steps.entries()) {
            const lastStep = si === summary.steps.length - 1;
            const branch = lastStep ? "└─ " : "├─ ";
            const childPrefix = `    ${lastStep ? "   " : "│  "}`;
            const statusPart = step.status !== undefined ? ` [${step.status}]` : "";
            const durPart = step.durationMs !== undefined ? ` (${step.durationMs}ms)` : "";
            lines.push(`    ${branch}step ${step.stepId}${statusPart}${durPart}`);

            type StepChild =
                | { readonly kind: "cmd"; readonly cmd: ProvRunCommandEntry }
                | { readonly kind: "tool"; readonly call: ProvRunFileToolEntry }
                | { readonly kind: "leaf"; readonly leaf: ProvRunFileEntry };
            const stepChildren: StepChild[] = [
                ...step.commands.map((cmd): StepChild => ({ kind: "cmd", cmd })),
                ...step.fileTools.map((call): StepChild => ({ kind: "tool", call })),
                ...step.leafOutputs.map((leaf): StepChild => ({ kind: "leaf", leaf })),
            ];
            for (const [ci, child] of stepChildren.entries()) {
                const lastChild = ci === stepChildren.length - 1;
                const itemBranch = lastChild ? "└─ " : "├─ ";
                const subPrefix = `${childPrefix}${lastChild ? "   " : "│  "}`;
                if (child.kind === "cmd") {
                    const { cmd } = child;
                    const cmdText = [cmd.command ?? "command", cmd.args].filter(Boolean).join(" ");
                    const exitPart = cmd.exitCode !== undefined ? ` (exit ${cmd.exitCode})` : "";
                    lines.push(`${childPrefix}${itemBranch}cmd: ${cmdText}${exitPart}`);
                    const subLines = cmd.outputs.map((out) => `out: ${out.path ?? out.qn}  (hash ${shortHash(out.hash)})`);
                    if (hasUnresolvedScriptGap(cmd) && cmd.unresolvedScript !== undefined) {
                        subLines.push(`gap: unresolved script ${cmd.unresolvedScript}`);
                    }
                    for (const [subIdx, subText] of subLines.entries()) {
                        const subBranch = subIdx === subLines.length - 1 ? "└─ " : "├─ ";
                        lines.push(`${subPrefix}${subBranch}${subText}`);
                    }
                } else if (child.kind === "tool") {
                    const { call } = child;
                    const tplPart = call.template !== undefined ? ` [template ${call.template.template}]` : "";
                    lines.push(`${childPrefix}${itemBranch}file_tool: ${call.tool ?? "file_tool"}${tplPart}`);
                    for (const [oi, out] of call.outputs.entries()) {
                        const subBranch = oi === call.outputs.length - 1 ? "└─ " : "├─ ";
                        lines.push(`${subPrefix}${subBranch}out: ${out.path ?? out.qn}  (hash ${shortHash(out.hash)})`);
                    }
                } else {
                    const { leaf } = child;
                    lines.push(`${childPrefix}${itemBranch}leaf out: ${leaf.path ?? leaf.qn}  (hash ${shortHash(leaf.hash)})`);
                }
            }
        }
    }

    if (summary.outputs.length > 0) {
        lines.push(`  Outputs (${summary.outputs.length}):`);
        for (const f of summary.outputs) {
            lines.push(`    - ${f.path ?? f.qn}  (hash ${shortHash(f.hash)})`);
        }
    }

    if (summary.unresolvedScripts.length > 0) {
        lines.push("");
        lines.push(
            `${summary.unresolvedScripts.length} attribution gap${summary.unresolvedScripts.length === 1 ? "" : "s"}: script paths that resolved to no recorded file`,
        );
    }

    return lines.join("\n");
}

/** Collect every node label and shape needed for Graphviz DOT and Mermaid rendering. */
function graphNodesOf(summary: ProvRunSummaryJson): { qn: string; shape: "entity" | "activity" | "agent"; label: string }[] {
    const map = new Map<string, { qn: string; shape: "entity" | "activity" | "agent"; label: string }>();
    const add = (qn: string, shape: "entity" | "activity" | "agent", label: string): void => {
        if (!map.has(qn)) map.set(qn, { qn, shape, label });
    };

    add(summary.run.qn, "activity", `run ${summary.run.runId}${summary.run.status !== undefined ? ` [${summary.run.status}]` : ""}`);
    if (summary.approval !== null) {
        add(summary.approval.qn, "activity", `ApprovePlan${summary.approval.approvedAt !== undefined ? ` (${summary.approval.approvedAt})` : ""}`);
    }
    for (const actor of summary.actors) {
        add(actor.qn, "agent", `${actor.agent}: ${actor.label}`);
    }
    for (const step of summary.steps) {
        add(step.qn, "activity", `step ${step.stepId}${step.status !== undefined ? ` [${step.status}]` : ""}`);
        for (const cmd of step.commands) {
            const gap = hasUnresolvedScriptGap(cmd) && cmd.unresolvedScript !== undefined ? ` [unresolved script ${cmd.unresolvedScript}]` : "";
            add(cmd.qn, "activity", `${cmd.command ?? "command"}${cmd.exitCode !== undefined ? ` (exit ${cmd.exitCode})` : ""}${gap}`);
            for (const f of [...cmd.inputs, ...cmd.outputs]) add(f.qn, "entity", `${f.path ?? f.qn} (${shortHash(f.hash)})`);
        }
        for (const call of step.fileTools) {
            add(call.qn, "activity", `${call.tool ?? "file_tool"} (file tool)`);
            for (const f of call.outputs) add(f.qn, "entity", `${f.path ?? f.qn} (${shortHash(f.hash)})`);
        }
        for (const f of [...step.inputs, ...step.leafOutputs]) add(f.qn, "entity", `${f.path ?? f.qn} (${shortHash(f.hash)})`);
    }
    for (const f of [...summary.inputs, ...summary.outputs]) {
        add(f.qn, "entity", `${f.path ?? f.qn} (${shortHash(f.hash)})`);
    }
    return [...map.values()];
}

/** Render the run subgraph as Graphviz DOT. */
export function formatRunSummaryDot(summary: ProvRunSummaryJson): string {
    const lines: string[] = ["digraph run_provenance {"];
    for (const node of graphNodesOf(summary)) {
        const shape = node.shape === "entity" ? "box" : node.shape === "agent" ? "house" : "ellipse";
        lines.push(`    ${dotQuoted(node.qn)} [shape=${shape}, label=${dotQuoted(node.label)}];`);
    }
    for (const edge of summary.edges) {
        lines.push(`    ${dotQuoted(edge.from)} -> ${dotQuoted(edge.to)} [label=${dotQuoted(edge.kind)}];`);
    }
    lines.push("}");
    return lines.join("\n");
}

/** Render the run subgraph as Mermaid flowchart source. */
export function formatRunSummaryMermaid(summary: ProvRunSummaryJson): string {
    const idOf = makeMermaidIdMapper();
    const lines: string[] = ["flowchart LR"];
    for (const node of graphNodesOf(summary)) {
        if (node.shape === "entity") {
            lines.push(`    ${idOf(node.qn)}([${mermaidLabel(node.label)}])`);
        } else if (node.shape === "agent") {
            lines.push(`    ${idOf(node.qn)}{{${mermaidLabel(node.label)}}}`);
        } else {
            lines.push(`    ${idOf(node.qn)}[${mermaidLabel(node.label)}]`);
        }
    }
    for (const edge of summary.edges) {
        lines.push(`    ${idOf(edge.from)} -->|${edge.kind}| ${idOf(edge.to)}`);
    }
    return lines.join("\n");
}

function describeRunRefError(error: RunRefError, ref: string, analysisName: string): string {
    switch (error.type) {
        case "ambiguous": {
            const list = error.candidates.map((r) => `  ${r.runId}${r.status !== undefined ? `  [${r.status}]` : ""}`).join("\n");
            return `Run reference "${ref}" is ambiguous — candidates:\n${list}`;
        }
        case "not_found": {
            const hint =
                error.knownRuns.length > 0
                    ? `\nKnown runs:\n${error.knownRuns.map((r) => `  ${r.runId}${r.status !== undefined ? `  [${r.status}]` : ""}`).join("\n")}`
                    : "";
            return `No run matching "${ref}" in the provenance of "${analysisName}".${hint}`;
        }
        default: {
            const exhaustive: never = error;
            throw new Error(`unhandled run ref error: ${String(exhaustive)}`);
        }
    }
}

/** Errors returned by {@link listAnalysisProvenanceRuns} (never includes a run-ref error). */
export type AnalysisRunsListError = Exclude<AnalysisRunSummaryError, { type: "ref" }>;

function loadAnalysisModel(analysis: Analysis): Result<LineageModel, AnalysisRunsListError> {
    return getAnalysisProvenance(analysis.id)
        .mapErr((e): AnalysisRunsListError => e)
        .andThen((stored) =>
            stored === null
                ? err<string, AnalysisRunsListError>({
                      type: "no_provenance",
                      message: `No provenance recorded for "${analysis.name}" yet — run an analysis first.`,
                  })
                : ok(stored),
        )
        .andThen((stored) =>
            deriveLineageModel(stored).mapErr((e): AnalysisRunsListError => ({
                type: "corrupt",
                detail: "stored PROV-JSON could not be parsed into a lineage model",
                cause: e.cause,
            })),
        );
}

/** List all runs recorded in the stored provenance document of `analysis`. */
export function listAnalysisProvenanceRuns(analysis: Analysis): Result<ProvRunListEntry[], AnalysisRunsListError> {
    return loadAnalysisModel(analysis).map(listRunsInModel);
}

/** Resolve `runRef` in `analysis`'s provenance document and render the isolated run summary in `format`. */
export function summarizeAnalysisRun(analysis: Analysis, runRef: string, format: LineageFormat): Result<ProvRunSummaryView, AnalysisRunSummaryError> {
    return loadAnalysisModel(analysis).andThen((model) =>
        resolveRunRef(model, runRef)
            .mapErr((e): AnalysisRunSummaryError => ({ type: "ref", error: e, message: describeRunRefError(e, runRef, analysis.name) }))
            .map((runNode): ProvRunSummaryView => {
                const summary = buildRunSummary(model, runNode);
                switch (format) {
                    case "json":
                        return { format: "json", summary };
                    case "dot":
                        return { format: "dot", text: formatRunSummaryDot(summary) };
                    case "mermaid":
                        return { format: "mermaid", text: formatRunSummaryMermaid(summary) };
                    case "tree":
                        return { format: "tree", text: formatRunSummaryTree(summary) };
                    default: {
                        const exhaustive: never = format;
                        throw new Error(`unhandled run summary format: ${String(exhaustive)}`);
                    }
                }
            }),
    );
}
