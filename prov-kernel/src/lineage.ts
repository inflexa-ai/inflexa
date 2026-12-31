import { err, ok, type Result } from "neverthrow";
import {
    AttrValue,
    Literal,
    PROV_LABEL,
    PROV_ROLE,
    ProvActivity,
    ProvAgent,
    ProvAssociation,
    ProvAttribution,
    ProvCommunication,
    ProvDerivation,
    ProvDocument,
    ProvEntity,
    ProvGeneration,
    ProvInvalidation,
    ProvUsage,
    type ProvRecord,
    type QualifiedName,
} from "@inflexa-ai/tsprov";
import { PROV_UNIFY_OPTIONS } from "./document.js";
import { z } from "zod";

import type { ProvFileKey, ProvTemplateRender } from "./types.js";

// The read side of the dialect: one interpretation of a stored PROV-JSON document, shared by every
// consumer. `deriveLineageModel` turns the exact stored bytes into a typed, presentation-free
// node/edge model. `computeLineage` walks the generation/usage edges with the canonical traversal
// semantics and reports its own depth truncation. `computeReachable` is the unbounded reachability
// closure over a chosen edge-kind set, for subgraph and highlight consumers. `findFileEntity` is
// the identity lookup that cross-links an external artifact record to its entity. A
// consumer that interprets the bytes itself can drift, and two drifted readers show two different
// lineages for one signed document — thus the interpretation is format and lives in the kernel.

/** Why a document did not derive: the bytes do not parse or unify as a dialect document. */
export type ProvReadError = { type: "prov_corrupt"; cause: unknown };

/**
 * The keys of the texts that the host left out of the log, for example `inflexa:command`. Without them, a node with no text says
 * that none was there. The text of such a key can also be there, when the host changed its filter between two entries.
 */
type LeftOut = { leftOut?: string[] };

/** The dialect entity node kinds — the five declared entity types, with a QName-prefix fallback. */
export type LineageAnalysisNode = { kind: "analysis"; qn: string; label: string; name?: string; slug?: string } & LeftOut;
export type LineageInputNode = { kind: "input"; qn: string; label: string; path?: string; isDir?: boolean };
/** The document a report session builds — the entity every act of that session reads. */
export type LineageReportNode = { kind: "report"; qn: string; label: string; threadId?: string; parentThreadId?: string };
/** One recorded version of a report — the report, fixed at one point in time. */
export type LineageReportVersionNode = { kind: "report_version"; qn: string; label: string; versionId?: string; threadId?: string };
export type LineageFileNode = {
    kind: "file";
    qn: string;
    label: string;
    path?: string;
    hash?: string;
    size?: number;
    /** How the bytes came to exist (`command` or `file_tool`) — present on a written file. */
    producer?: string;
    /** The read classification (`data`/`upstream`/`prior`/`step`) — present on a read input. */
    source?: string;
    fileId?: string;
    /** Present on a file that its identity names. */
    identity?: { analysisId?: string; runId?: string; version?: string };
} & LeftOut;

export type LineageActivityKind = "run" | "step" | "command" | "file_tool" | "script" | "action";

export type LineageActivityNode = {
    kind: "activity";
    qn: string;
    activity: LineageActivityKind;
    label: string;
    /** The `inflexa:*` action type localpart, for the `action` kind. */
    actionType?: string;
    startTime?: string;
    endTime?: string;
    status?: string;
    durationMs?: number;
    runId?: string;
    stepId?: string;
    command?: string;
    args?: string;
    exitCode?: number;
    tool?: string;
    /** The tool-call id of a file-tool call action — present on a `file_tool` activity written as a call. */
    invocationId?: string;
    unresolvedScript?: string;
    /**
     * The name of each program that ran for the command, sorted. Empty when none ran, `unknown` when the host did not see them, and
     * absent when the recorder did not ask.
     */
    programs?: string[] | "unknown";
    /** Each model that the requests asked for, sorted, when another model answered. */
    askedModels?: string[];
    /** Nobody recorded the model of the activity, or of one reply of a step. */
    modelRecorded?: false;
    planSummary?: string;
    /**
     * The render of a template, from any template source — present on the call activity that wrote a rendered script. It has no label
     * when the host left the label out.
     */
    template?: Omit<ProvTemplateRender, "label"> & { label?: string };
} & LeftOut;

export type LineageAgentKind = "system" | "user" | "model";

export type LineageAgentNode = {
    kind: "agent";
    qn: string;
    agent: LineageAgentKind;
    label: string;
    email?: string;
    version?: string;
    commit?: string;
    model?: string;
};

export type LineageNode =
    | LineageAnalysisNode
    | LineageInputNode
    | LineageFileNode
    | LineageReportNode
    | LineageReportVersionNode
    | LineageActivityNode
    | LineageAgentNode;

export type LineageEdgeKind = "used" | "generated" | "informed" | "derived" | "attributed" | "associated" | "invalidated";

/**
 * One relation as an edge, in the PROV assertion orientation (formal argument 0 to formal argument
 * 1): a `generated` edge points entity to activity, a `used` edge activity to entity. The id is the
 * relation's deterministic dialect id; an anonymous lifecycle relation gets the value-derived
 * fallback `{kind}:{from}->{to}`. `role` says what a read file was for: `script` when the activity ran it. A script with no
 * identity has none, thus an edge with no role does not say that the file was data.
 */
export type LineageEdge = { id: string; kind: LineageEdgeKind; from: string; to: string; role?: string };

export type LineageModel = { nodes: LineageNode[]; edges: LineageEdge[] };

/** Each value of an `inflexa:*` attribute, unwrapped from its literal. */
function attrs(record: ProvRecord, name: string): unknown[] {
    return record.getAttribute(`inflexa:${name}`).map((value) => (value instanceof Literal ? value.value : value));
}

const attr = (record: ProvRecord, name: string): unknown => attrs(record, name)[0];

function attrString(record: ProvRecord, name: string): string | undefined {
    const v = attr(record, name);
    return typeof v === "string" ? v : undefined;
}

/** Each text of an attribute, sorted, because a document gives them in no certain order. */
function attrStrings(record: ProvRecord, name: string): string[] {
    return attrs(record, name)
        .filter((value) => typeof value === "string")
        .sort();
}

function attrNumber(record: ProvRecord, name: string): number | undefined {
    const v = attr(record, name);
    return typeof v === "number" ? v : undefined;
}

function attrBoolean(record: ProvRecord, name: string): boolean | undefined {
    const v = attr(record, name);
    return typeof v === "boolean" ? v : undefined;
}

/** The asserted `inflexa:*` type localparts of a record, for example `File` or `Run`. */
function dialectTypes(record: ProvRecord): string[] {
    return record
        .getAssertedTypes()
        .map((t) => String(t))
        .filter((t) => t.startsWith("inflexa:"))
        .map((t) => t.slice("inflexa:".length));
}

/** A value as its text, for example a formal time as its ISO string, because dialect times are always UTC. */
function valueText(value: AttrValue | undefined): string | undefined {
    if (value === undefined) return undefined;
    // The text of a `Literal` is its PROV-N form, with the quotes and the language.
    return value instanceof Literal ? value.value : String(value);
}

function provText(record: ProvRecord, name: QualifiedName): string | undefined {
    return valueText(record.getAttribute(name)[0]);
}

/** The QName's localpart, for example `file-18bvqsvo19q9p` from `inflexa:file-…`. */
function localpart(qn: string): string {
    const colon = qn.indexOf(":");
    return colon === -1 ? qn : qn.slice(colon + 1);
}

function entityKindOf(types: string[], qn: string): "analysis" | "input" | "file" | "report" | "report_version" {
    if (types.includes("Analysis")) return "analysis";
    if (types.includes("Input")) return "input";
    if (types.includes("File")) return "file";
    if (types.includes("ReportVersion")) return "report_version";
    if (types.includes("Report")) return "report";
    // A read input carries no prov:type (SPEC.md) — fall back to the QName prefix.
    const local = localpart(qn);
    if (local.startsWith("analysis-")) return "analysis";
    if (local.startsWith("input-")) return "input";
    // `report-version-` first: `report-` is a prefix of it, thus the wider test would swallow it.
    if (local.startsWith("report-version-")) return "report_version";
    if (local.startsWith("report-")) return "report";
    return "file";
}

// Each builder assigns an optional member only when the record holds one: a node's key set is
// part of the read model's shape, so an unset member stays absent rather than present as `undefined`.
function toEntityNode(record: ProvEntity): LineageNode {
    const qn = String(record.identifier);
    const kind = entityKindOf(dialectTypes(record), qn);
    const path = attrString(record, "path");
    const leftOut = attrStrings(record, "leftOut");
    if (kind === "analysis") {
        const name = attrString(record, "name");
        const slug = attrString(record, "slug");
        const node: LineageAnalysisNode = { kind, qn, label: name ?? localpart(qn) };
        if (name !== undefined) node.name = name;
        if (slug !== undefined) node.slug = slug;
        if (leftOut.length > 0) node.leftOut = leftOut;
        return node;
    }
    if (kind === "input") {
        const isDir = attrBoolean(record, "isDir");
        const node: LineageInputNode = { kind, qn, label: path ?? localpart(qn) };
        if (path !== undefined) node.path = path;
        if (isDir !== undefined) node.isDir = isDir;
        return node;
    }
    const threadId = attrString(record, "threadId");
    if (kind === "report") {
        const parentThreadId = attrString(record, "parentThreadId");
        const node: LineageReportNode = { kind, qn, label: threadId ?? localpart(qn) };
        if (threadId !== undefined) node.threadId = threadId;
        if (parentThreadId !== undefined) node.parentThreadId = parentThreadId;
        return node;
    }
    if (kind === "report_version") {
        const versionId = attrString(record, "versionId");
        const node: LineageReportVersionNode = { kind, qn, label: versionId ?? localpart(qn) };
        if (versionId !== undefined) node.versionId = versionId;
        if (threadId !== undefined) node.threadId = threadId;
        return node;
    }
    const hash = attrString(record, "hash");
    const size = attrNumber(record, "size");
    const producer = attrString(record, "producer");
    const source = attrString(record, "source");
    const fileId = attrString(record, "fileId");
    const node: LineageFileNode = { kind, qn, label: path ?? provText(record, PROV_LABEL) ?? localpart(qn) };
    if (path !== undefined) node.path = path;
    if (hash !== undefined) node.hash = hash;
    if (size !== undefined) node.size = size;
    if (producer !== undefined) node.producer = producer;
    if (source !== undefined) node.source = source;
    if (fileId !== undefined) node.fileId = fileId;
    if (localpart(qn).startsWith("file-id-")) {
        node.identity = {};
        for (const member of ["analysisId", "runId", "version"] as const) {
            const text = attrString(record, member);
            if (text !== undefined) node.identity[member] = text;
        }
    }
    if (leftOut.length > 0) node.leftOut = leftOut;
    return node;
}

function activityKindOf(types: string[], qn: string): { activity: LineageActivityKind; actionType?: string } {
    if (types.includes("Run")) return { activity: "run" };
    if (types.includes("Step")) return { activity: "step" };
    if (types.includes("Command")) return { activity: "command" };
    if (types.includes("FileToolWrite")) return { activity: "file_tool" };
    if (types.includes("ScriptRun")) return { activity: "script" };
    const local = localpart(qn);
    if (local.startsWith("action-")) return { activity: "action", actionType: types[0] };
    if (local.startsWith("run-")) return { activity: "run" };
    if (local.startsWith("step-")) return { activity: "step" };
    if (local.startsWith("cmd-")) return { activity: "command" };
    if (local.startsWith("call-")) return { activity: "file_tool" };
    if (local.startsWith("script-")) return { activity: "script" };
    // A lifecycle action is the only remaining dialect activity kind.
    return { activity: "action", actionType: types[0] };
}

/** The words `none` and `unknown` are a status only when they are the only value, because a program can have such a name. */
function programsOf(record: ProvRecord): LineageActivityNode["programs"] {
    const names = attrStrings(record, "program");
    if (names.length === 0) return undefined;
    if (names.length > 1) return names;
    return names[0] === "none" ? [] : names[0] === "unknown" ? "unknown" : names;
}

function toActivityNode(record: ProvActivity): LineageActivityNode {
    const qn = String(record.identifier);
    const { activity, actionType } = activityKindOf(dialectTypes(record), qn);
    const command = attrString(record, "command");
    const tool = attrString(record, "tool");
    const runId = attrString(record, "runId");
    const stepId = attrString(record, "stepId");
    const label =
        activity === "command"
            ? (command ?? localpart(qn))
            : activity === "file_tool"
              ? (tool ?? localpart(qn))
              : activity === "run"
                ? (runId ?? localpart(qn))
                : activity === "step"
                  ? (stepId ?? localpart(qn))
                  : (actionType ?? localpart(qn));
    const startTime = valueText(record.getStartTime());
    const endTime = valueText(record.getEndTime());
    const status = attrString(record, "status");
    const durationMs = attrNumber(record, "durationMs");
    const args = attrString(record, "args");
    const exitCode = attrNumber(record, "exitCode");
    const invocationId = attrString(record, "invocationId");
    const unresolvedScript = attrString(record, "unresolvedScript");
    const programs = programsOf(record);
    const askedModels = attrStrings(record, "askedModel");
    const leftOut = attrStrings(record, "leftOut");
    const planSummary = attrString(record, "planSummary");
    const template = templateOf(record);
    const node: LineageActivityNode = { kind: "activity", qn, activity, label };
    if (actionType !== undefined) node.actionType = actionType;
    if (startTime !== undefined) node.startTime = startTime;
    if (endTime !== undefined) node.endTime = endTime;
    if (status !== undefined) node.status = status;
    if (durationMs !== undefined) node.durationMs = durationMs;
    if (runId !== undefined) node.runId = runId;
    if (stepId !== undefined) node.stepId = stepId;
    if (command !== undefined) node.command = command;
    if (args !== undefined) node.args = args;
    if (exitCode !== undefined) node.exitCode = exitCode;
    if (tool !== undefined) node.tool = tool;
    if (invocationId !== undefined) node.invocationId = invocationId;
    if (unresolvedScript !== undefined) node.unresolvedScript = unresolvedScript;
    if (programs !== undefined) node.programs = programs;
    if (askedModels.length > 0) node.askedModels = askedModels;
    if (attrs(record, "modelRecorded").includes(false)) node.modelRecorded = false;
    if (planSummary !== undefined) node.planSummary = planSummary;
    if (template !== undefined) node.template = template;
    if (leftOut.length > 0) node.leftOut = leftOut;
    return node;
}

const TemplateSettingsSchema = z.array(
    z.object({
        name: z.string(),
        value: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional(),
        source: z.string(),
        lines: z.array(z.number()).optional(),
    }),
);
const TemplateOverridesSchema = z.array(z.object({ slot: z.string(), reason: z.string() }));

/** A JSON attribute that `schema` admits, else `undefined`: a document of an older or a foreign writer degrades to no value. */
function attrJson<T>(record: ProvRecord, name: string, schema: z.ZodType<T>): T | undefined {
    const text = attrString(record, name);
    if (text === undefined) return undefined;
    try {
        return schema.safeParse(JSON.parse(text)).data;
    } catch {
        return undefined;
    }
}

/** The render facts of a call activity that wrote a rendered script, or `undefined` for each other activity. */
function templateOf(record: ProvRecord): LineageActivityNode["template"] {
    const template = attrString(record, "template");
    if (template === undefined) return undefined;
    const render: LineageActivityNode["template"] = {
        template,
        settings: attrJson(record, "templateSettings", TemplateSettingsSchema) ?? [],
        overrides: attrJson(record, "templateOverrides", TemplateOverridesSchema) ?? [],
    };
    const label = attrString(record, "templateLabel");
    if (label !== undefined) render.label = label;
    const methodId = attrString(record, "method");
    const methodLabel = attrString(record, "methodLabel");
    if (methodId !== undefined && methodLabel !== undefined) render.method = { id: methodId, label: methodLabel };
    const snapshot = attrString(record, "snapshot");
    if (snapshot !== undefined) render.snapshot = snapshot;
    const environmentMatch = attrString(record, "environmentMatch");
    if (environmentMatch !== undefined) render.environmentMatch = environmentMatch;
    return render;
}

function agentKindOf(record: ProvAgent): LineageAgentKind {
    const types = record.getAssertedTypes().map((t) => String(t));
    if (types.includes("inflexa:Model")) return "model";
    if (types.includes("prov:Person")) return "user";
    return "system";
}

function toAgentNode(record: ProvAgent): LineageAgentNode {
    const qn = String(record.identifier);
    const email = attrString(record, "email");
    const version = attrString(record, "version");
    const commit = attrString(record, "commit");
    const model = attrString(record, "model");
    const node: LineageAgentNode = { kind: "agent", qn, agent: agentKindOf(record), label: provText(record, PROV_LABEL) ?? email ?? localpart(qn) };
    if (email !== undefined) node.email = email;
    if (version !== undefined) node.version = version;
    if (commit !== undefined) node.commit = commit;
    if (model !== undefined) node.model = model;
    return node;
}

type EndpointRole = "entity" | "activity" | "agent";

type EdgeSpec = { kind: LineageEdgeKind; fromRole: EndpointRole; toRole: EndpointRole };

/**
 * The seven relation kinds the model carries, each in the PROV formal argument order (argument 0 is
 * `from`, argument 1 is `to`). Any other statement kind — delegation, or a kind a future dialect
 * adds — returns null and is skipped.
 */
function edgeSpecOf(record: ProvRecord): EdgeSpec | null {
    if (record instanceof ProvUsage) return { kind: "used", fromRole: "activity", toRole: "entity" };
    if (record instanceof ProvGeneration) return { kind: "generated", fromRole: "entity", toRole: "activity" };
    if (record instanceof ProvCommunication) return { kind: "informed", fromRole: "activity", toRole: "activity" };
    if (record instanceof ProvDerivation) return { kind: "derived", fromRole: "entity", toRole: "entity" };
    if (record instanceof ProvAttribution) return { kind: "attributed", fromRole: "entity", toRole: "agent" };
    if (record instanceof ProvAssociation) return { kind: "associated", fromRole: "activity", toRole: "agent" };
    if (record instanceof ProvInvalidation) return { kind: "invalidated", fromRole: "entity", toRole: "activity" };
    return null;
}

/** A minimal node for a relation endpoint the document references but never declares. */
function synthesizeNode(role: EndpointRole, qn: string): LineageNode {
    if (role === "entity") return { kind: entityKindOf([], qn), qn, label: localpart(qn) };
    if (role === "activity") return { kind: "activity", qn, activity: activityKindOf([], qn).activity, label: localpart(qn) };
    return { kind: "agent", qn, agent: "system", label: localpart(qn) };
}

function modelOf(doc: ProvDocument): LineageModel {
    const nodes = new Map<string, LineageNode>();
    const records = doc.getRecords();
    for (const record of records) {
        if (record instanceof ProvEntity) nodes.set(String(record.identifier), toEntityNode(record));
        else if (record instanceof ProvAgent) nodes.set(String(record.identifier), toAgentNode(record));
        else if (record instanceof ProvActivity) nodes.set(String(record.identifier), toActivityNode(record));
    }

    const edges = new Map<string, LineageEdge>();
    const endpointRoles = new Map<string, EndpointRole>();
    for (const record of records) {
        const spec = edgeSpecOf(record);
        if (spec === null) continue;
        const from = record.args[0];
        const to = record.args[1];
        if (from === undefined || to === undefined) continue;
        const fromQn = String(from);
        const toQn = String(to);
        const ends = `${spec.kind}:${fromQn}->${toQn}`;
        const id = record.identifier ? String(record.identifier) : ends;
        // The kernel 0.12.0 gave the derivation of a downloaded file an id without the source, thus a document that a later
        // kernel continues can say one derivation under two ids.
        const edge: LineageEdge = { id, kind: spec.kind, from: fromQn, to: toQn };
        const role = provText(record, PROV_ROLE);
        if (role !== undefined) edge.role = role;
        edges.set(spec.kind === "derived" ? ends : id, edge);
        endpointRoles.set(fromQn, spec.fromRole);
        endpointRoles.set(toQn, spec.toRole);
    }

    // A relation can reference an element the document never declares (for example a resolved
    // script's file entity) — synthesize a minimal node so no edge dangles.
    for (const [qn, role] of endpointRoles) {
        if (!nodes.has(qn)) nodes.set(qn, synthesizeNode(role, qn));
    }

    // A command carries no runId/stepId attributes of its own — inherit them from the activity
    // that informed it (its step), read off the `informed` edge.
    for (const edge of edges.values()) {
        if (edge.kind !== "informed") continue;
        const informed = nodes.get(edge.from);
        const informant = nodes.get(edge.to);
        if (informed?.kind !== "activity" || informant?.kind !== "activity") continue;
        if (informed.runId !== undefined || informed.stepId !== undefined) continue;
        if (informant.runId !== undefined) informed.runId = informant.runId;
        if (informant.stepId !== undefined) informed.stepId = informant.stepId;
    }

    return { nodes: [...nodes.values()], edges: [...edges.values()] };
}

/**
 * Derive the lineage model from the exact stored PROV-JSON bytes — the same bytes the signature
 * covers. The document unifies under {@link PROV_UNIFY_OPTIONS} first, thus the model reads the
 * last-write-wins survivor of each record. Bytes that do not parse or unify return `prov_corrupt`.
 */
export function deriveLineageModel(provJson: string): Result<LineageModel, ProvReadError> {
    try {
        return ok(modelOf(ProvDocument.deserialize(provJson, "json").unified(PROV_UNIFY_OPTIONS)));
    } catch (cause) {
        return err({ type: "prov_corrupt", cause });
    }
}

/** The lineage walk's result: the reached sub-model plus the QNames the depth bound cut. */
export type LineageWalk = LineageModel & { truncated: string[] };

/** An edge of a file's lineage: its generation, a usage, or its derivation from the source of its download. */
function isLineageEdge(edge: LineageEdge): boolean {
    if (edge.kind === "generated" || edge.kind === "used") return true;
    const target = localpart(edge.to);
    return edge.kind === "derived" && (target.startsWith("source-") || target.startsWith("commit-"));
}

const ALL_EDGE_KINDS: readonly LineageEdgeKind[] = ["used", "generated", "informed", "derived", "attributed", "associated", "invalidated"];

type Traversal = { best: Map<string, number>; reached: Map<string, LineageEdge>; truncated: string[] };

/**
 * The shared walk core: breadth-first over the directed adjacency of the selected edges, keyed
 * by the best remaining edge budget per node — a node reached again with a larger budget
 * re-expands, so the bound is the minimum distance over all roots.
 */
function traverse(
    model: LineageModel,
    roots: readonly string[],
    direction: "forward" | "backward",
    traverses: (edge: LineageEdge) => boolean,
    budgetOf: (root: LineageNode) => number,
): Traversal {
    const nodeByQn = new Map(model.nodes.map((n) => [n.qn, n]));
    const adjacency = new Map<string, { edge: LineageEdge; to: string }[]>();
    for (const edge of model.edges) {
        if (!traverses(edge)) continue;
        const [from, to] = direction === "backward" ? [edge.from, edge.to] : [edge.to, edge.from];
        const bucket = adjacency.get(from);
        if (bucket) bucket.push({ edge, to });
        else adjacency.set(from, [{ edge, to }]);
    }

    const best = new Map<string, number>();
    const queue: { qn: string; remaining: number }[] = [];
    for (const qn of roots) {
        const root = nodeByQn.get(qn);
        if (root === undefined) continue;
        const remaining = budgetOf(root);
        if ((best.get(qn) ?? -1) < remaining) {
            best.set(qn, remaining);
            queue.push({ qn, remaining });
        }
    }
    const reached = new Map<string, LineageEdge>();
    for (let i = 0; i < queue.length; i++) {
        const { qn, remaining } = queue[i];
        if (remaining !== best.get(qn) || remaining <= 0) continue;
        for (const { edge, to } of adjacency.get(qn) ?? []) {
            reached.set(edge.id, edge);
            const next = remaining - 1;
            if ((best.get(to) ?? -1) < next) {
                best.set(to, next);
                queue.push({ qn: to, remaining: next });
            }
        }
    }

    // An edge is recorded only by expanding its traversal-direction source, so a node whose final
    // budget is exactly 0 with any qualifying edge at all has those edges unexpanded — the walk
    // knows its own truncation, no wider re-walk needed. A node at the bound with an empty
    // adjacency stays unmarked: its emptiness is genuine.
    const truncated: string[] = [];
    for (const [qn, remaining] of best) {
        if (remaining === 0 && (adjacency.get(qn)?.length ?? 0) > 0) truncated.push(qn);
    }
    return { best, reached, truncated };
}

/**
 * Walk the lineage of `roots` and return the reached sub-model. The walk traverses ONLY the
 * `generated` and `used` edges, and the `derived` edge of a downloaded file to its source: the coarse
 * `derived` edge to the analysis and the `informed` spine would pollute a file's lineage, so they stay out. Backward follows the asserted edges (a file to
 * its generator, an activity to what it read); forward reverses them (a file to its readers, an
 * activity to its outputs).
 *
 * `depth` counts file-level hops. One file hop (file to activity to file) is two edges, thus the
 * edge budget is `2n` from a file root and `2n - 1` from an activity root — a truncation always
 * lands on a file node, never between an activity and its files. An unset `depth` walks the whole
 * reachable component. A root the model does not contain adds nothing.
 *
 * `truncated` holds each in-scope node the depth bound cut: a node with at least one qualifying
 * edge the walk did not expand. A node at the bound with nothing beyond it is not truncated.
 */
export function computeLineage(model: LineageModel, roots: readonly string[], opts: { direction: "forward" | "backward"; depth?: number }): LineageWalk {
    const { best, reached, truncated } = traverse(model, roots, opts.direction, isLineageEdge, (root) =>
        opts.depth === undefined ? Number.POSITIVE_INFINITY : root.kind === "activity" ? 2 * opts.depth - 1 : 2 * opts.depth,
    );
    return { nodes: model.nodes.filter((n) => best.has(n.qn)), edges: model.edges.filter((e) => reached.has(e.id)), truncated };
}

/**
 * Compute the reachability closure of `roots` and return the reached sub-model — reachability, not
 * lineage: no depth, and every edge kind traverses unless `edgeKinds` narrows the set. Backward
 * follows the asserted edges, forward reverses them, and `"both"` is the union of the two
 * directional closures from the same roots (an upstream-plus-downstream cone, NOT undirected
 * connectivity — a sibling consumer of a shared input stays out). A root the model does not
 * contain adds nothing.
 */
export function computeReachable(
    model: LineageModel,
    roots: readonly string[],
    opts: { direction: "forward" | "backward" | "both"; edgeKinds?: readonly LineageEdgeKind[] },
): LineageModel {
    const kinds: ReadonlySet<LineageEdgeKind> = new Set(opts.edgeKinds ?? ALL_EDGE_KINDS);
    const directions = opts.direction === "both" ? (["backward", "forward"] as const) : ([opts.direction] as const);
    const visited = new Set<string>();
    const reached = new Set<string>();
    for (const direction of directions) {
        const walk = traverse(
            model,
            roots,
            direction,
            (edge) => kinds.has(edge.kind),
            () => Number.POSITIVE_INFINITY,
        );
        for (const qn of walk.best.keys()) visited.add(qn);
        for (const id of walk.reached.keys()) reached.add(id);
    }
    return { nodes: model.nodes.filter((n) => visited.has(n.qn)), edges: model.edges.filter((e) => reached.has(e.id)) };
}

/**
 * Find the file entity of a key — the identity that cross-links an external artifact record to its entity in the model
 * (entity QNames are document-internal). A key with an identity finds the file by the members of its name. Each other key
 * finds the first file with its path and its content hash: two analyses can each have such a file, and only an identity tells
 * them apart.
 */
export function findFileEntity(model: LineageModel, key: ProvFileKey): LineageFileNode | undefined {
    const { path, hash, identity } = key;
    const isMatch = (n: LineageFileNode): boolean => {
        if (n.path !== path) return false;
        if (identity === undefined) return n.hash === hash;
        return n.identity !== undefined && n.identity.analysisId === identity.analysisId && n.identity.version === identity.version;
    };
    return model.nodes.find((n: LineageNode): n is LineageFileNode => n.kind === "file" && isMatch(n));
}
