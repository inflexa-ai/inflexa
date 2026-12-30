import { type Result, ok, err } from "neverthrow";
import { ProvDocument, type UnifiedOptions } from "@inflexa-ai/tsprov";
import { sha256 } from "@noble/hashes/sha2.js";
import type {
    ProvActor,
    ProvCallKey,
    ProvActModel,
    ProvModelId,
    ProvRunRef,
    ProvPlanApprovalRef,
    ProvRunOutcome,
    ProvStepRef,
    ProvStepOutcome,
    ProvSubject,
    ProvUsedInputRef,
    ProvFileRef,
    ProvFileKey,
    ProvReadRanges,
    ProvReadRef,
    ProvCommandRef,
    ProvReportBlockRef,
    ProvReportDerivationRef,
    ProvReportPreviewRef,
    ProvReportTitleRef,
    ProvReportVersionRef,
    ProvCallRef,
    ProvDownloadRef,
    ProvDownloadSource,
    ProvScriptRunRef,
    ProvSessionRef,
    ProvTemplateRender,
    Unmarked,
} from "./types.js";
import { canonicalText } from "./canonical.js";
import type { Attributes, IdAttributes, RecordAttributes } from "./keys.js";
import { shellText } from "./shell_text.js";

// The tsprov-facing layer: seeding, appending to, and serializing an analysis's PROV document.
// The `@inflexa-ai/tsprov` dependency is confined to this file — hosts drive core provenance
// through `applyProvEvent` and extension events through `appendLifecycleAction`, so a tsprov
// fault is contained to provenance.
//
// The document is built INCREMENTALLY (one append per recorded action) rather than projected in a
// batch: it lives in memory while an analysis is open and is reloaded from its serialized form on
// reopen. Records that recur across actions are deliberately NOT de-duplicated at append time —
// tsprov's `_idMap` tolerates duplicate identifiers and the caller collapses them with `unified()`
// at serialize time.

/** The namespace every inflexa-minted PROV identifier lives under. */
const NS_PREFIX = "inflexa";
const NS_URI = "https://inflexa.ai/prov#";

/**
 * The merge policy every persist/export `unified()` uses: LAST-write-wins. A durable recovery
 * replay re-emits byte-identical execution records (times are replay-stable clock reads), so
 * last==first and they dedupe; a budget-pause that later RESUMES to completion re-declares the
 * run/step activity with a genuinely newer terminal outcome, which must SUPERSEDE the earlier one.
 * `formalAttributeConflict: "last"` resolves the formal `prov:endTime`; `singleValued` extends the
 * same last-wins to the custom terminal attributes, which would otherwise union into a
 * contradictory multi-value. Kept in one place so the flush and any export path agree on the
 * survivor.
 */
export const PROV_UNIFY_OPTIONS: UnifiedOptions = {
    formalAttributeConflict: "last",
    singleValued: [`${NS_PREFIX}:status`, `${NS_PREFIX}:durationMs`],
};

/**
 * A short stable digest over an identity string — the derivation every QName suffix and relation
 * id runs through. Injectable because it is IDENTITY-load-bearing: every file/command/agent QName
 * embeds its output, so a producer with existing documents must keep its own function (a host with
 * historical documents injects its historical one) or its identifier space silently forks —
 * re-emission after a change would mint new QNames for the same files and `unified()` would keep
 * both.
 */
export type ProvDigest = (s: string) => string;

/** The default digest: a SHA-256 fold to base36, portable across JS runtimes. */
export function defaultProvDigest(s: string): string {
    // The `@noble/hashes` sha256 is pure JavaScript, thus this module stays free of
    // `node:crypto` and browser bundlers can resolve it. The first 8 digest bytes, read
    // big-endian, give the same fold as before.
    const bytes = sha256(new TextEncoder().encode(s));
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0).toString(36);
}

export type ProvDocumentModelOptions = {
    /** QName digest derivation — see {@link ProvDigest}. Defaults to {@link defaultProvDigest}. */
    readonly digest?: ProvDigest;
    /** Id minter for analysis-lifecycle action activities (one fresh id per genuine user action). */
    readonly mintActionId?: () => string;
    /** Clock for lifecycle-action occurrence times. Defaults to `() => new Date()`; inject a fixed clock for deterministic output. */
    readonly now?: () => Date;
};

/**
 * The in-package model shape: {@link ProvDocumentModel} plus the per-core-event statement builders
 * `applyProvEvent` dispatches. Off the supported surface — a direct-builder producer could drift
 * from the switch's statement choice and order, forking the signed bytes.
 */
export type ProvDocumentModelInternal = {
    analysisQName(analysisId: string): string;
    runQName(runId: string): string;
    stepQName(step: ProvStepRef): string;
    fileQName(file: ProvFileKey): string;
    commandQName(step: ProvStepRef, outputs: ProvFileKey[], callKey?: ProvCallKey): string;
    modelAgentQName(model: ProvModelId): string;
    reportVersionQName(versionId: string): string;
    freshDocument(subject: ProvSubject): ProvDocument;
    loadDocument(subject: ProvSubject, storedJson: string | null): Result<ProvDocument, { type: "prov_corrupt"; cause: unknown }>;
    appendLifecycleAction(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        activityType: string,
    ): { analysisQn: string; actionQn: string; time: string; agentQn: string };
    appendCreation(doc: ProvDocument, analysisId: string, actor: ProvActor): void;
    appendRunStarted(doc: ProvDocument, analysisId: string, actor: ProvActor, run: ProvRunRef): void;
    appendRunCompleted(doc: ProvDocument, analysisId: string, actor: ProvActor, outcome: ProvRunOutcome): void;
    appendPlanApproved(doc: ProvDocument, analysisId: string, actor: ProvActor, approval: ProvPlanApprovalRef): void;
    appendStepCompleted(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        outcome: ProvStepOutcome,
        models: readonly (ProvModelId | null)[],
        askedModels?: readonly ProvModelId[],
    ): void;
    appendStepReads(doc: ProvDocument, analysisId: string, actor: ProvActor, step: ProvStepRef, reads: string): void;
    appendCommandExecuted(doc: ProvDocument, analysisId: string, actor: ProvActor, step: ProvStepRef, command: ProvCommandRef, by: ProvActModel): void;
    appendFileWritten(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        file: ProvFileRef,
        generation: "command" | "step" | "call",
        by: ProvActModel,
        call?: ProvCallRef,
        step?: ProvStepRef,
    ): void;
    appendInputUsed(doc: ProvDocument, analysisId: string, actor: ProvActor, step: ProvStepRef, input: ProvUsedInputRef): void;
    appendFileRead(doc: ProvDocument, analysisId: string, actor: ProvActor, call: ProvCallRef, input: ProvUsedInputRef, by: ProvActModel): void;
    appendScriptRun(doc: ProvDocument, analysisId: string, actor: ProvActor, run: ProvScriptRunRef, by: ProvActModel): void;
    appendFilesDownloaded(doc: ProvDocument, analysisId: string, actor: ProvActor, download: ProvDownloadRef, by: ProvActModel): void;
    appendSessionCreated(doc: ProvDocument, analysisId: string, actor: ProvActor, session: ProvSessionRef, by: ProvActModel | undefined): void;
    appendReportBlockAdded(doc: ProvDocument, analysisId: string, actor: ProvActor, block: ProvReportBlockRef, by: ProvActModel): void;
    appendReportBlockChanged(doc: ProvDocument, analysisId: string, actor: ProvActor, block: ProvReportBlockRef, by: ProvActModel): void;
    appendReportBlockRemoved(doc: ProvDocument, analysisId: string, actor: ProvActor, block: ProvReportBlockRef, by: ProvActModel): void;
    appendReportBlockMoved(doc: ProvDocument, analysisId: string, actor: ProvActor, block: ProvReportBlockRef, by: ProvActModel): void;
    appendReportTitleSet(doc: ProvDocument, analysisId: string, actor: ProvActor, title: ProvReportTitleRef, by: ProvActModel): void;
    appendReportDerivationRun(doc: ProvDocument, analysisId: string, actor: ProvActor, derivation: ProvReportDerivationRef, by: ProvActModel): void;
    appendReportPreviewed(doc: ProvDocument, analysisId: string, actor: ProvActor, preview: ProvReportPreviewRef, by: ProvActModel): void;
    appendReportVersionRecorded(doc: ProvDocument, analysisId: string, actor: ProvActor, version: ProvReportVersionRef, by: ProvActModel): void;
};

/**
 * The document model a host holds — the QName derivations, document seed/load, and the
 * `appendLifecycleAction` extension primitive, all sharing one digest. Core statements are
 * produced only through `applyProvEvent`.
 */
export type ProvDocumentModel = Pick<
    ProvDocumentModelInternal,
    "analysisQName" | "runQName" | "stepQName" | "fileQName" | "commandQName" | "modelAgentQName" | "freshDocument" | "loadDocument" | "appendLifecycleAction"
>;

/** The host constructor: the full model, typed to the supported {@link ProvDocumentModel} surface. */
export function createProvDocumentModel(options: ProvDocumentModelOptions = {}): ProvDocumentModel {
    return buildDocumentModel(options);
}

/**
 * The attributes of a call activity that wrote a rendered template script: the template, its method, the release,
 * and the settings and the overrides as JSON text. A call that wrote no rendered script has none.
 */
function templateAttributes(render: ProvTemplateRender | undefined): Attributes {
    if (render === undefined) return {};
    return {
        "inflexa:template": render.template,
        "inflexa:templateLabel": render.label,
        "inflexa:templateSettings": JSON.stringify(render.settings),
        "inflexa:templateOverrides": JSON.stringify(render.overrides),
        "inflexa:method": render.method?.id,
        "inflexa:methodLabel": render.method?.label,
        "inflexa:snapshot": render.snapshot,
        "inflexa:environmentMatch": render.environmentMatch,
    };
}

/**
 * What a builder can do with a document. A {@link ProvDocument} is one. Its own methods take each key, and these take only the keys
 * of the table, thus a builder that needs a new key must first say there what the key holds.
 */
type Statements = Pick<ProvDocument, "getRecord"> & {
    entity(id: string, attributes?: RecordAttributes): unknown;
    activity(id: string, startTime?: string, endTime?: string, attributes?: RecordAttributes): unknown;
    agent(id: string, attributes: RecordAttributes): unknown;
    used(activity: string, entity: string, time?: string, id?: string, attributes?: Attributes): unknown;
    wasGeneratedBy(entity: string, activity: string, time?: string, id?: string): unknown;
    wasInformedBy(informed: string, informant: string, id: string): unknown;
    wasAssociatedWith(activity: string, agent: string, plan?: undefined, id?: string): unknown;
    wasAttributedTo(entity: string, agent: string, id?: string): unknown;
    actedOnBehalfOf(delegate: string, responsible: string, activity: undefined, id: string): unknown;
    wasDerivedFrom(generated: string, used: string, activity: undefined, generation: undefined, usage: undefined, id: string, attributes?: Attributes): unknown;
    specializationOf(specific: string, general: string): unknown;
};

/** The attributes of a file entity that its key gives. */
function keyAttributes(file: ProvFileKey): Attributes {
    const attributes: Attributes = { "inflexa:path": file.path, "inflexa:hash": file.hash };
    if (file.identity === undefined) return attributes;
    const { analysisId, runId, version } = file.identity;
    return { ...attributes, "inflexa:analysisId": analysisId, "inflexa:runId": runId, "inflexa:version": version };
}

/** The form of each text of a host that is not free. A digest is long, thus no personal id has its form after the scheme. */
export const FORMS = {
    "the key of a call": /^[0-9a-f]{64}$/,
    "the version of a file": /^(?:sha256:[0-9a-f]{64}|version:[^]+|unknown:[A-Za-z0-9._/-]+)$/,
    "the digest of a read": /^(?:[a-z0-9]+(?:-[a-z0-9]+)*:[0-9a-f]{64,128}|none)$/,
    "the ranges of a read": /^(?:bytes|pages)=(?:[0-9]+-[0-9]+(?:,[0-9]+-[0-9]+)*)?$/,
    "the reason of a read that nobody can identify": /^[a-z](?:[a-z_-]{0,62}[a-z])?$/,
    "the word of the reads of a step": /^[a-z](?:[a-z_-]{0,62}[a-z])?$/,
    "the version of a filter": /^[A-Za-z0-9._+-]{1,100}$/,
    "a program of a command": /^[^/\p{Cc}]{1,255}$/u,
    "a folder of a run": /^\/project\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/,
} as const;

const wrongForm = (name: keyof typeof FORMS): Error => new Error(`${name} does not have its form`);

/**
 * In a log a wrong text is permanent, and it can be the message of an error with the name of a person in it. Thus the kernel
 * refuses the event.
 */
export function formed<Text extends string | undefined>(name: keyof typeof FORMS, text: Text): Text {
    if (text !== undefined && !FORMS[name].test(text)) throw wrongForm(name);
    return text;
}

function rangesText({ unit, spans }: ProvReadRanges): string {
    const text = `${unit}=${spans.map(([first, last]) => `${String(first)}-${String(last)}`).join(",")}`;
    const isInOrder = spans.every(([first, last]) => first >= (unit === "pages" ? 1 : 0) && first <= last);
    if (!isInOrder) throw wrongForm("the ranges of a read");
    return formed("the ranges of a read", text);
}

/** The attributes of the `used` relation of a read. A file with no identity has none, as in each stored document. */
function readAttributes({
    identity,
    read,
}: ProvReadRef): IdAttributes<"inflexa:version" | "inflexa:ranges" | "inflexa:digest" | "inflexa:unidentified"> | undefined {
    if (identity === undefined) {
        if (read !== undefined) throw new Error("a read of a file with no identity has facts");
        return undefined;
    }
    const { version = identity.version, ranges, digest = "none", unidentified } = read ?? {};
    return {
        "inflexa:version": formed("the version of a file", version),
        "inflexa:ranges": ranges && rangesText(ranges),
        "inflexa:digest": formed("the digest of a read", digest),
        "inflexa:unidentified": formed("the reason of a read that nobody can identify", unidentified),
    };
}

/** The start time of a call. A call with no time gets none, and an end time is not known. */
function startOf({ startedAtMs }: { startedAtMs?: number }): string | undefined {
    return startedAtMs === undefined ? undefined : new Date(startedAtMs).toISOString();
}

/**
 * A field that comes before a `|` in the digest of a source. An empty field reads as an absent one, and a `|` moves the
 * border between two fields. Each one gives two sources one name, thus the kernel refuses the event.
 */
function sourceField(s: string): string {
    if (s === "" || s.includes("|")) throw new Error("a field of a download source is empty or holds a `|`");
    return s;
}

/**
 * Build the full model over one digest derivation — the in-package constructor `applyProvEvent`
 * and the kernel's own tests build against; hosts construct through
 * {@link createProvDocumentModel}. Every QName and relation-id derivation lives here so the file
 * QName a host returns as an artifact `externalId`, the QNames the builders append under, and the
 * relation ids that make re-emission dedupe can never drift apart.
 *
 * The execution builders use content-deterministic QNames (not random per-event ids) so a run
 * completing on a later boot's durable recovery re-emits identical records, and `unified()`
 * collapses the re-emission to one record set per QName. Runs and steps are PROV activities;
 * files are entities.
 *
 * The RELATIONS the builders emit carry deterministic identifiers too — a subtler requirement than
 * the element QNames. `unified()` collapses anonymous relations only when they are equal in every
 * attribute, so a re-emission that differs in one of them DUPLICATES instead of merging. Each id
 * is derived from the relation's FULL formal endpoint tuple — the run/step/file key, plus a hash of the AGENT QName for agent-bearing relations (whose agent
 * endpoint can differ when a recovery re-derives the actor, e.g. across a host upgrade). The
 * `time` argument is omitted from every identified relation: two same-id relations with differing
 * formal times throw on merge, and the occurrence times already live on the run/step activities.
 */
export function buildDocumentModel(options: ProvDocumentModelOptions = {}): ProvDocumentModelInternal {
    const digestOf = options.digest ?? defaultProvDigest;
    /** A text does not compile here, thus no name comes from one: a reader who guesses a text could find it in the name. */
    const digest = (...parts: readonly Unmarked[]): string => digestOf(parts.join("|"));
    // `globalThis.crypto.randomUUID` exists in browsers and in Node.js — no `node:crypto` import.
    const mintActionId = options.mintActionId ?? ((): string => globalThis.crypto.randomUUID());
    const now = options.now ?? ((): Date => new Date());

    /** The analysis's PROV subject-entity QName — the document's subject, related to by every action. */
    function analysisQName(analysisId: string): string {
        return `${NS_PREFIX}:analysis-${analysisId}`;
    }

    /** Declare (re-declare) the responsible agent on `doc`, returning its QName. Re-declaration is fine — `unified()` collapses it later. */
    function appendAgent(doc: Statements, actor: ProvActor): string {
        switch (actor.kind) {
            case "user": {
                // The replacement can give two ids one text, thus the digest of the id tells them apart. A safe id holds no
                // dot, thus it is never equal to the name of another id.
                const safe = actor.id.replace(/[^A-Za-z0-9_-]/g, "_");
                const qn = `${NS_PREFIX}:agent-user-${safe === actor.id ? safe : `${safe}.${digest(actor.id)}`}`;
                doc.agent(qn, { "prov:type": "prov:Person" });
                return qn;
            }
            case "anonymous": {
                const qn = `${NS_PREFIX}:agent-anonymous`;
                doc.agent(qn, { "prov:type": "prov:Person", "prov:label": "Anonymous user" });
                return qn;
            }
            case "system": {
                const qn = `${NS_PREFIX}:agent-system`;
                doc.agent(qn, {
                    "prov:type": "prov:SoftwareAgent",
                    "prov:label": actor.label,
                    "inflexa:version": actor.version,
                    "inflexa:commit": actor.commit,
                });
                return qn;
            }
            default: {
                const never: never = actor;
                throw new Error(`unhandled actor kind: ${String(never)}`);
            }
        }
    }

    /** A fresh provenance document for an analysis: the namespace plus the subject entity. */
    function freshDocument(subject: ProvSubject): ProvDocument {
        const doc = new ProvDocument();
        doc.addNamespace(NS_PREFIX, NS_URI);
        const statements: Statements = doc;
        statements.entity(analysisQName(subject.analysisId), {
            "prov:type": "inflexa:Analysis",
            "inflexa:name": subject.name,
            "inflexa:slug": subject.slug,
        });
        return doc;
    }

    /** Reconstruct an analysis's live document from its stored PROV-JSON, or seed a fresh one when nothing is stored yet. */
    function loadDocument(subject: ProvSubject, storedJson: string | null): Result<ProvDocument, { type: "prov_corrupt"; cause: unknown }> {
        if (!storedJson) return ok(freshDocument(subject));
        try {
            return ok(ProvDocument.deserialize(storedJson, "json"));
        } catch (cause) {
            return err({ type: "prov_corrupt" as const, cause });
        }
    }

    /**
     * The preamble every builder shares: declare (re-declare) the responsible agent and stamp the
     * occurrence time, returning the analysis subject QName alongside. It mints NO activity — the
     * caller owns its own node.
     */
    function recordPreamble(doc: Statements, analysisId: string, actor: ProvActor): { analysisQn: string; agentQn: string; time: string } {
        const analysisQn = analysisQName(analysisId);
        const time = now().toISOString();
        const agentQn = appendAgent(doc, actor);
        return { analysisQn, agentQn, time };
    }

    // The analysis-lifecycle builder mints a fresh action activity stamped at append time — one
    // distinct activity per genuinely distinct user action.
    // The execution builders (run / step / file) instead key off deterministic QNames so durable
    // workflow re-execution on recovery re-emits the same records and unified() dedups them.

    /**
     * The generic lifecycle-action primitive: mint a fresh action activity of `activityType`,
     * stamped at the model clock's current time and associated with the actor's agent. The named
     * lifecycle builders below compose it; it is exported so a host can record its OWN lifecycle
     * event kinds (attaching further edges to the returned QNames) with no kernel change.
     */
    function appendLifecycleAction(
        doc: Statements,
        analysisId: string,
        actor: ProvActor,
        activityType: string,
    ): { analysisQn: string; actionQn: string; time: string; agentQn: string } {
        const { analysisQn, agentQn, time } = recordPreamble(doc, analysisId, actor);
        const actionQn = `${NS_PREFIX}:action-${mintActionId()}`;
        doc.activity(actionQn, time, time, { "prov:type": activityType });
        doc.wasAssociatedWith(actionQn, agentQn);
        return { analysisQn, actionQn, time, agentQn };
    }

    /** Append the PROV records for an analysis creation: the subject was generated by and attributed to the actor. */
    function appendCreation(doc: Statements, analysisId: string, actor: ProvActor): void {
        const { analysisQn, actionQn, time, agentQn } = appendLifecycleAction(doc, analysisId, actor, "inflexa:CreateAnalysis");
        doc.wasGeneratedBy(analysisQn, actionQn, time);
        doc.wasAttributedTo(analysisQn, agentQn);
    }

    /** The run-activity QName — one activity per run regardless of how many events reference it. */
    function runQName(runId: string): string {
        return `${NS_PREFIX}:run-${runId}`;
    }

    /** The step-activity QName, keyed by `(runId, stepId)` so each step is a distinct activity a file generation can reference. */
    function stepQName(step: ProvStepRef): string {
        return `${NS_PREFIX}:step-${step.runId}-${step.stepId}`;
    }

    /**
     * The digest that suffixes the file entity's QName: of the identity and the path, or of `(path, content hash)`. Factored
     * out because a file's execution relations (`gen`/`attr`/`deriv` ids below) reuse this exact suffix, so the
     * two derivations stay in one place. The marker `id-` keeps the two apart: a digest has no hyphen. An INPUT read keys into
     * the same space as the output it reads — that shared key is what merges a `source: "artifact"` read onto its producing
     * file's entity under `unified()`.
     */
    function fileDigest(file: ProvFileKey): string {
        const { path, hash, identity } = file;
        if (identity === undefined) {
            if (hash === undefined) throw new Error("a file has no hash and no identity");
            return digest(path, hash);
        }
        return `id-${listDigest([identity.analysisId, path, formed("the version of a file", identity.version)])}`;
    }

    /** The digest of the RFC 8785 text of a list, with `null` for an absent member. */
    function listDigest(members: readonly (Unmarked | undefined)[]): string {
        const text = canonicalText(members.map((member) => member ?? null));
        if (text === null) throw new Error("a text of a name is not well-formed Unicode");
        return digest(text);
    }

    /**
     * The id of the generation of a file. It holds the activity, because two calls can write the same bytes to one path, and each
     * of them generated the file. In a stored document, with no identity and no key, a file has one generation.
     */
    function generationId(file: ProvFileKey, activityQn: string, callKey: ProvCallKey | undefined): string {
        const id = `${NS_PREFIX}:gen-${fileDigest(file)}`;
        return file.identity === undefined && callKey === undefined ? id : `${id}-${digest(activityQn)}`;
    }

    function keyDigest(callKey: ProvCallKey): string {
        return digest(formed("the key of a call", callKey));
    }

    /** A short stable hash of an agent QName, folded into an agent-bearing relation's id. */
    function agentDigest(agentQn: string): string {
        return digest(agentQn);
    }

    /** The model-agent QName, keyed by the vendor-qualified `{provider}/{model}` name — one agent per distinct name. */
    function modelAgentQName(model: ProvModelId): string {
        return `${NS_PREFIX}:agent-model-${digest(model)}`;
    }

    /**
     * Declare (re-declare) the model agent for `model` — the LLM that reasoned about a model-driven
     * activity — plus its delegation to the event's responsible agent, and return its QName. The
     * delegation reads `actedOnBehalfOf(model, responsible)`: the host is the agent the user
     * directed; the model acted on its behalf. Its id is keyed on both agent digests
     * (activity-independent), so re-declaration across activities and durable re-execution
     * collapses under `unified()`. The caller adds the association with its own activity.
     */
    function declareModelAgent(doc: Statements, model: ProvModelId, responsibleQn: string): string {
        const qn = modelAgentQName(model);
        doc.agent(qn, {
            // Both types deliberately: `prov:SoftwareAgent` places it in PROV's agent taxonomy,
            // `inflexa:Model` marks WHAT KIND of software agent (tsprov attributes are multi-valued).
            "prov:type": ["prov:SoftwareAgent", `${NS_PREFIX}:Model`],
            "prov:label": model,
            "inflexa:model": model,
        });
        doc.actedOnBehalfOf(qn, responsibleQn, undefined, `${NS_PREFIX}:delegation-${agentDigest(qn)}-${agentDigest(responsibleQn)}`);
        return qn;
    }

    /**
     * Declare the model agent and associate it with a model-driven EXECUTION activity. The
     * association id is `{assocIdBase}-{agentDigest(modelQn)}` — the SAME base the caller's actor
     * association uses, disambiguated by the agent digest. An execution activity keys on a
     * content-deterministic QName and re-emits on recovery, thus its association needs an
     * identifier to merge.
     */
    function appendModelAgent(doc: Statements, model: ProvModelId, responsibleQn: string, activityQn: string, assocIdBase: string): void {
        const qn = declareModelAgent(doc, model, responsibleQn);
        doc.wasAssociatedWith(activityQn, qn, undefined, `${assocIdBase}-${agentDigest(qn)}`);
    }

    /**
     * What an activity says of its models: the asked ones when another model answered, and that a model is not recorded.
     * A reply whose model nobody recorded can come from the asked model, thus it never shows that another one answered.
     */
    function modelAttributes(models: readonly (ProvModelId | null)[], asked: readonly ProvModelId[]): Attributes {
        const answered = models.filter((model) => model !== null);
        const isEachRecorded = answered.length === models.length;
        const hasOther =
            answered.some((model) => !asked.includes(model)) || (isEachRecorded && answered.length > 0 && asked.some((model) => !answered.includes(model)));
        return {
            "inflexa:askedModel": hasOther && asked.length > 0 ? [...new Set(asked)] : undefined,
            "inflexa:modelRecorded": isEachRecorded ? undefined : false,
        };
    }

    const actAttributes = ({ model, askedModel }: ProvActModel): Attributes => modelAttributes([model], askedModel === undefined ? [] : [askedModel]);

    /**
     * Declare the model agent and associate it with a lifecycle ACTION. The association is
     * anonymous, like the actor association `appendLifecycleAction` writes: an action takes a fresh
     * id per act, thus it is never re-emitted and an identifier would dedupe nothing.
     */
    function appendActionModelAgent(doc: Statements, model: ProvModelId, responsibleQn: string, actionQn: string): void {
        doc.wasAssociatedWith(actionQn, declareModelAgent(doc, model, responsibleQn));
    }

    /**
     * The file-entity QName, keyed by {@link fileDigest} so re-writing identical bytes to a
     * path dedups to one entity. Exported because a host can return this same QName as an
     * artifact's `externalId`, giving its local ledger row a stable cross-reference into the signed
     * document — so the derivation must live in one place.
     */
    function fileQName(file: ProvFileKey): string {
        return `${NS_PREFIX}:file-${fileDigest(file)}`;
    }

    /**
     * The digest that keys a command: of its `callKey`, or over the per-output file digests of the group,
     * SORTED and joined with `|`. It suffixes both the command-activity QName and every
     * command-relation id, so re-emission of the same group lands on the same identifiers.
     */
    function commandGroupDigest(outputs: ProvFileKey[], callKey?: ProvCallKey): string {
        return callKey === undefined ? digest(outputs.map(fileDigest).sort().join("|")) : keyDigest(callKey);
    }

    /**
     * The command-activity QName — `inflexa:cmd-{runId}-{stepId}-{commandGroupDigest}`.
     *
     * With no `callKey`, the group is keyed by its OUTPUT SET, deliberately NOT by the producer's object identity or
     * its observation timestamp. A durable workflow re-execution rebuilds the collector and mints
     * fresh producer objects with fresh timestamps, so neither is replay-stable; the surviving
     * output set IS, because the upstream collector is last-write-wins per output path. Rejected
     * keying on `(command, args)`: the same command line can run twice in one step with different
     * surviving outputs.
     */
    function commandQName(step: ProvStepRef, outputs: ProvFileKey[], callKey?: ProvCallKey): string {
        return `${NS_PREFIX}:cmd-${step.runId}-${step.stepId}-${commandGroupDigest(outputs, callKey)}`;
    }

    /**
     * The time to stamp into the `slot` of an execution activity: `now` the first time, but
     * `undefined` once that slot is already populated under this QName.
     *
     * {@link PROV_UNIFY_OPTIONS} keeps the LAST value when two same-QName activities set the same
     * formal time attribute to *different* values. A replay repeats the time of the payload, so the
     * two values agree. If a writer defect sends a different time, the omission makes the surviving
     * activity retain the first one.
     */
    function occurrenceTime(doc: Statements, activityQn: string, slot: "prov:startTime" | "prov:endTime", now: string): string | undefined {
        for (const rec of doc.getRecord(activityQn)) {
            if (rec.getAttribute(slot).length > 0) return undefined;
        }
        return now;
    }

    /**
     * Append the run-start records: a run activity opened with a start time, associated with the
     * actor's agent, and `used`-linked to the analysis entity. It deliberately does NOT
     * re-generate the analysis — `appendCreation` is the analysis's single generation, and a second
     * `wasGeneratedBy` would violate PROV generation-uniqueness.
     */
    function appendRunStarted(doc: Statements, analysisId: string, actor: ProvActor, run: ProvRunRef): void {
        const { analysisQn, agentQn } = recordPreamble(doc, analysisId, actor);
        const rQn = runQName(run.runId);
        // Formal start time is the ISO of the host-observed `startedAtMs`, NOT the append-time
        // wall clock — so the recorded boundary is the true workflow start even when the
        // flush-surviving observation is a later recovery boot. `occurrenceTime` stays as defense
        // in depth: the payload ms is replay-identical, so it no-ops here and only guards a
        // hypothetical upstream writer defect.
        const startTime = new Date(run.startedAtMs).toISOString();
        const { folders } = run;
        if (folders !== undefined && folders !== "unknown") for (const folder of folders) formed("a folder of a run", folder);
        doc.activity(rQn, occurrenceTime(doc, rQn, "prov:startTime", startTime), undefined, {
            "prov:type": "inflexa:Run",
            "inflexa:runId": run.runId,
            "inflexa:planSummary": run.planSummary || undefined,
            // An empty list is no attribute, thus a run that sees no folder says it with a word. A path starts with `/`.
            "inflexa:folder": folders?.length === 0 ? "none" : folders,
        });
        doc.wasAssociatedWith(rQn, agentQn, undefined, `${NS_PREFIX}:assoc-run-${run.runId}-${agentDigest(agentQn)}`);
        doc.used(rQn, analysisQn, undefined, `${NS_PREFIX}:used-run-${run.runId}`);
    }

    /**
     * Append the records of a plan approval: an action activity of the type `inflexa:ApprovePlan`,
     * associated anonymously with the actor, and the `wasInformedBy` edge from the run activity.
     *
     * The formal times come from the payload and never from the model clock, so
     * {@link appendLifecycleAction} is not used: the recorder applies the event when the bus delivers
     * it, which can follow the `run_started` of the same run, and the document must still place the
     * approval first. The attributes ride the one declaration, because a second declaration with
     * another time would put two formal times on one activity.
     *
     * The edge can precede the run activity in the document. `unified()` merges the run records by
     * QName, and its explicit id lets a repeated delivery merge.
     */
    function appendPlanApproved(doc: Statements, analysisId: string, actor: ProvActor, approval: ProvPlanApprovalRef): void {
        const { agentQn } = recordPreamble(doc, analysisId, actor);
        const actionQn = `${NS_PREFIX}:action-${mintActionId()}`;
        const approvedAt = new Date(approval.approvedAtMs).toISOString();
        doc.activity(actionQn, approvedAt, approvedAt, {
            "prov:type": "inflexa:ApprovePlan",
            "inflexa:threadId": approval.threadId,
            "inflexa:planId": approval.planId,
            "inflexa:runId": approval.runId,
        });
        doc.wasAssociatedWith(actionQn, agentQn);
        doc.wasInformedBy(runQName(approval.runId), actionQn, `${NS_PREFIX}:informed-approval-${approval.runId}`);
    }

    /**
     * Append the run-completion records: the SAME run-activity QName re-declared with an end time
     * and outcome attributes. `unified()` merges the start-time and end-time records into one
     * activity.
     *
     * `analysisId` and `actor` are genuinely unused here, by design: all execution builders take
     * the same `(doc, analysisId, actor, payload)` shape because a recorder dispatches them
     * uniformly, and completion is the one builder that appends no agent- or analysis-referencing
     * record — the run's `wasAssociatedWith` and `used` edges were written at run start.
     */
    function appendRunCompleted(doc: Statements, _analysisId: string, _actor: ProvActor, outcome: ProvRunOutcome): void {
        const rQn = runQName(outcome.runId);
        // End time / status / duration are written DIRECTLY, with NO first-wins `occurrenceTime`
        // guard: a budget-pause that later resumes to completion re-declares this activity with a
        // genuinely newer terminal outcome, and that outcome must SUPERSEDE the earlier one — the
        // flush `unified()` resolves the re-declaration last-write-wins ({@link PROV_UNIFY_OPTIONS}).
        const endTime = new Date(outcome.completedAtMs).toISOString();
        doc.activity(rQn, undefined, endTime, {
            "inflexa:status": outcome.status,
            "inflexa:durationMs": outcome.durationMs,
        });
    }

    /**
     * Append the step-completion records: a step activity closed with an end time and terminal
     * status, `wasInformedBy` its run activity, and associated with BOTH the actor's agent and the
     * agent of each model that worked in it (the step is model-driven; recording which model reasoned about it is the
     * point of the model agent). A step that ended before its first reply has no model. The step is an activity (not an
     * entity) so a file's `wasGeneratedBy` can validly reference it.
     */
    function appendStepCompleted(
        doc: Statements,
        analysisId: string,
        actor: ProvActor,
        outcome: ProvStepOutcome,
        models: readonly (ProvModelId | null)[],
        askedModels: readonly ProvModelId[] = [],
    ): void {
        const { agentQn } = recordPreamble(doc, analysisId, actor);
        const rQn = runQName(outcome.runId);
        const sQn = stepQName(outcome);
        // End time / status / duration written directly (no first-wins guard): a resumed step
        // supersedes its earlier canceled settlement, resolved last-write-wins at the flush.
        const endTime = new Date(outcome.completedAtMs).toISOString();
        doc.activity(sQn, undefined, endTime, {
            "prov:type": "inflexa:Step",
            "inflexa:runId": outcome.runId,
            "inflexa:stepId": outcome.stepId,
            "inflexa:status": outcome.status,
            "inflexa:durationMs": outcome.durationMs,
            ...modelAttributes(models, askedModels),
        });
        doc.wasInformedBy(sQn, rQn, `${NS_PREFIX}:informed-${outcome.runId}-${outcome.stepId}`);
        const assocIdBase = `${NS_PREFIX}:assoc-step-${outcome.runId}-${outcome.stepId}`;
        doc.wasAssociatedWith(sQn, agentQn, undefined, `${assocIdBase}-${agentDigest(agentQn)}`);
        for (const model of models) if (model !== null) appendModelAgent(doc, model, agentQn, sQn, assocIdBase);
    }

    /**
     * Append a command execution's records — the finer-grained lineage the step level cannot
     * express: a command activity, `wasInformedBy` its step, `wasAssociatedWith` the actor's agent
     * AND the model agent, a `used` edge per command-scoped input (including the script when it
     * resolves), and — the load-bearing move — `wasGeneratedBy(output, command)` per output. The
     * command is the GENERATION AUTHORITY for its outputs. With no `callKey`, it writes each `gen-{fileDigest}`
     * edge under the SAME id `appendFileWritten` would have used for the step-level edge, so a produced
     * file ends up with exactly ONE generation record — this activity's.
     */
    function appendCommandExecuted(doc: Statements, analysisId: string, actor: ProvActor, step: ProvStepRef, command: ProvCommandRef, by: ProvActModel): void {
        const { agentQn } = recordPreamble(doc, analysisId, actor);
        const sQn = stepQName(step);
        const groupDigest = commandGroupDigest(command.outputs, command.callKey);
        const cmdQn = commandQName(step, command.outputs, command.callKey);

        // The command's script: the ref carries only `scriptPath`, thus the path must match a file key we already hold — of the
        // group's own outputs or its inputs. A path matching NEITHER can seed no entity and no `used` edge — a guessed name
        // would corrupt the shared QName space. But dropping it silently erases that an attribution existed and was lost, so
        // the unresolvable path rides the activity as `inflexa:unresolvedScript`: deterministic from the payload,
        // metadata about the activity, not a node.
        const { scriptPath, programs } = command;
        // A host with no types can give one text here, and a loop over it reads each character as a program.
        if (programs !== undefined && programs !== "unknown") {
            const isList = Array.isArray(programs) && programs.every((program) => typeof program === "string");
            if (!isList) throw wrongForm("a program of a command");
            for (const program of programs) formed("a program of a command", program);
        }
        // The script is one path of one analysis, in each version of it, because `scriptPath` names no version. Two analyses can each have
        // a file with the path. Then the script is the one of this analysis, and with none of it nobody knows.
        const makers = new Set(
            [...command.outputs, ...command.inputs].flatMap(({ path, identity }) =>
                path === scriptPath && identity !== undefined ? [identity.analysisId] : [],
            ),
        );
        const [maker] = makers.size === 1 ? makers : [analysisId];
        const isScript = ({ path, identity }: ProvFileKey): boolean => path === scriptPath && (identity === undefined || identity.analysisId === maker);
        const writtenScript = command.outputs.find(isScript);
        const isScriptRead = command.inputs.some(isScript);

        // No formal start/end time — the only timestamp here is replay-unstable. The arguments are one
        // text and not a list, because an attribute holds a set of values: a repeated argument goes away.
        doc.activity(cmdQn, undefined, undefined, {
            "prov:type": "inflexa:Command",
            "inflexa:command": command.command,
            "inflexa:args": command.args !== undefined && command.args.length > 0 ? shellText(command.args) : undefined,
            "inflexa:exitCode": command.exitCode,
            "inflexa:durationMs": command.durationMs,
            "inflexa:program": programs?.length === 0 ? "none" : programs,
            "inflexa:unresolvedScript": writtenScript !== undefined || isScriptRead ? undefined : scriptPath,
            ...actAttributes(by),
        });
        doc.wasInformedBy(cmdQn, sQn, `${NS_PREFIX}:informed-cmd-${step.runId}-${step.stepId}-${groupDigest}`);
        const assocIdBase = `${NS_PREFIX}:assoc-cmd-${step.runId}-${step.stepId}-${groupDigest}`;
        doc.wasAssociatedWith(cmdQn, agentQn, undefined, `${assocIdBase}-${agentDigest(agentQn)}`);
        if (by.model !== null) appendModelAgent(doc, by.model, agentQn, cmdQn, assocIdBase);

        // Generation authority for each output — with no key, the SAME `gen-{fileDigest}` id the step-level edge
        // uses, so a file entity can never accrue two generation records (a host's
        // produced-vs-leaf partition is exclusive; this is the produced side).
        for (const output of command.outputs) {
            // In a log, this generation can be the only record that names the file.
            if (output.identity !== undefined) doc.entity(fileQName(output), keyAttributes(output));
            doc.wasGeneratedBy(fileQName(output), cmdQn, undefined, generationId(output, cmdQn, command.callKey));
        }

        const usedPrefix = `${NS_PREFIX}:used-cmd-${step.runId}-${step.stepId}-${groupDigest}`;
        for (const input of command.inputs) {
            const source = input.source === "own" ? undefined : input.source;
            appendKeyedRead(doc, cmdQn, { ...input, source }, usedPrefix, isScript(input) ? "script" : undefined);
        }
        // The command read the script that it wrote, but not when an input has the path: that is the file it read, and the output
        // is a later version. A stored document has the two edges, thus a file with no identity keeps them.
        if (writtenScript !== undefined && (writtenScript.identity === undefined || !isScriptRead)) {
            appendKeyedRead(doc, cmdQn, writtenScript, usedPrefix, "script");
        }
    }

    /**
     * The digest that keys the activity of a call, a script, or a download, and each of its relation ids — for a call the QName is
     * `inflexa:call-{callDigest}`. An invocation id is replay-stable but unique per agent loop
     * only, so the digest mixes in a scope disambiguator: the `(runId, stepId)` key when the write
     * is step-scoped, else the thread (empty when the host scoped none). A `callKey` replaces the three.
     */
    function callDigest(call: Pick<ProvCallRef, "callKey" | "invocationId" | "threadId">, step: ProvStepRef | undefined): string {
        if (call.callKey !== undefined) return keyDigest(call.callKey);
        return step !== undefined ? digest(step.runId, step.stepId, call.invocationId) : digest(call.threadId ?? "", call.invocationId);
    }

    /** Append the activity of a file-tool call, its step, and its two agents. Returns its QName. */
    function appendCall(
        doc: Statements,
        type: "inflexa:FileToolWrite" | "inflexa:FileToolRead",
        agentQn: string,
        by: ProvActModel,
        call: ProvCallRef,
        step?: ProvStepRef,
    ): string {
        const cDigest = callDigest(call, step);
        const cQn = `${NS_PREFIX}:call-${cDigest}`;
        doc.activity(cQn, startOf(call), undefined, {
            "prov:type": type,
            "inflexa:tool": call.tool,
            "inflexa:invocationId": call.invocationId,
            "inflexa:threadId": call.threadId,
            ...templateAttributes(call.template),
            ...actAttributes(by),
        });
        if (step !== undefined) doc.wasInformedBy(cQn, stepQName(step), `${NS_PREFIX}:informed-call-${cDigest}`);
        const assocIdBase = `${NS_PREFIX}:assoc-call-${cDigest}`;
        doc.wasAssociatedWith(cQn, agentQn, undefined, `${assocIdBase}-${agentDigest(agentQn)}`);
        if (by.model !== null) appendModelAgent(doc, by.model, agentQn, cQn, assocIdBase);
        return cQn;
    }

    /**
     * Append the file-write records: a file entity, attributed to the actor's agent, and
     * `wasDerivedFrom` the analysis entity — the coarse lineage edge. The generation edge depends
     * on the arm, and its id comes from {@link generationId}:
     *
     * - `"command"`: NO edge here — a produced file's generation comes exclusively from
     *   {@link appendCommandExecuted}.
     * - `"step"`: `wasGeneratedBy(file, step)` — a LEAF file (no producing command activity) whose
     *   best available attestation is "the step produced it somehow".
     * - `"call"`: a deterministic `inflexa:FileToolWrite` call activity (named by {@link callDigest}) that
     *   generates the file — declared before the entity (declaration-before-reference, like
     *   {@link appendCommandExecuted}), `wasInformedBy` its step when one scopes the write,
     *   associated with the actor's agent AND the model agent (this is the only arm that reads
     *   `model`), and carrying a start time only when the call has one.
     *   The relation ids key on the call digest, so a durable re-emission dedupes.
     */
    function appendFileWritten(
        doc: Statements,
        analysisId: string,
        actor: ProvActor,
        file: ProvFileRef,
        generation: "command" | "step" | "call",
        by: ProvActModel,
        call?: ProvCallRef,
        step?: ProvStepRef,
    ): void {
        const { analysisQn, agentQn } = recordPreamble(doc, analysisId, actor);
        const suffix = fileDigest(file);
        const fQn = fileQName(file);

        // The generating activity this event draws the `gen-{fileDigest}` edge to, or undefined
        // for the "command" arm (the command activity owns that edge). `applyProvEvent` rejects a
        // "step"/"call" event missing its ref; the throws here keep the builder total on its own.
        let generatorQn: string | undefined;
        if (generation === "call") {
            if (call === undefined) throw new Error('file_written with generation "call" requires a call ref');
            generatorQn = appendCall(doc, "inflexa:FileToolWrite", agentQn, by, call, step);
        } else if (generation === "step") {
            if (step === undefined) throw new Error('file_written with generation "step" requires a step ref');
            generatorQn = stepQName(step);
        }

        doc.entity(fQn, {
            "prov:type": "inflexa:File",
            ...keyAttributes(file),
            "inflexa:size": file.size,
            "inflexa:producer": file.producer,
        });
        if (generatorQn !== undefined) {
            doc.wasGeneratedBy(fQn, generatorQn, undefined, generationId(file, generatorQn, generation === "call" ? call?.callKey : undefined));
        }
        doc.wasAttributedTo(fQn, agentQn, `${NS_PREFIX}:attr-${suffix}-${agentDigest(agentQn)}`);
        doc.wasDerivedFrom(fQn, analysisQn, undefined, undefined, undefined, `${NS_PREFIX}:deriv-${suffix}`);
    }

    /**
     * Append the records of one script run: a deterministic `inflexa:ScriptRun` activity
     * (`inflexa:script-{scriptDigest}`), associated with the actor's agent and the model agent, with a
     * start time only when the run has one; the script entity, `used` by the activity; a `used` edge for each read of the
     * script; and for each file it wrote, the file entity and its generation edge. The digest is the one of a session call
     * ({@link callDigest}), thus a durable re-emission dedupes.
     */
    function appendScriptRun(doc: Statements, analysisId: string, actor: ProvActor, run: ProvScriptRunRef, by: ProvActModel): void {
        const { analysisQn, agentQn } = recordPreamble(doc, analysisId, actor);
        const sDigest = callDigest(run, undefined);
        const sQn = `${NS_PREFIX}:script-${sDigest}`;
        doc.activity(sQn, startOf(run), undefined, {
            "prov:type": "inflexa:ScriptRun",
            "inflexa:invocationId": run.invocationId,
            "inflexa:threadId": run.threadId,
            "inflexa:tool": run.tools.length > 0 ? [...run.tools] : undefined,
            "inflexa:ok": run.ok,
            ...actAttributes(by),
        });
        const assocIdBase = `${NS_PREFIX}:assoc-script-${sDigest}`;
        doc.wasAssociatedWith(sQn, agentQn, undefined, `${assocIdBase}-${agentDigest(agentQn)}`);
        if (by.model !== null) appendModelAgent(doc, by.model, agentQn, sQn, assocIdBase);

        const usedPrefix = `${NS_PREFIX}:used-script-${sDigest}`;
        let scriptQn: string | undefined;
        if (run.script !== undefined) {
            scriptQn = fileQName(run.script);
            const suffix = fileDigest(run.script);
            doc.entity(scriptQn, {
                "prov:type": "inflexa:File",
                ...keyAttributes(run.script),
                "inflexa:size": run.script.size,
                "inflexa:producer": "file_tool",
            });
            doc.wasAttributedTo(scriptQn, agentQn, `${NS_PREFIX}:attr-${suffix}-${agentDigest(agentQn)}`);
            doc.wasDerivedFrom(scriptQn, analysisQn, undefined, undefined, undefined, `${NS_PREFIX}:deriv-${suffix}`);
            appendUsed(doc, sQn, run.script, usedPrefix, "script");
        }
        for (const read of run.reads) appendKeyedRead(doc, sQn, read, usedPrefix, fileQName(read) === scriptQn ? "script" : undefined);
        for (const write of run.writes) {
            const fQn = fileQName(write);
            const suffix = fileDigest(write);
            doc.entity(fQn, {
                "prov:type": "inflexa:File",
                ...keyAttributes(write),
                "inflexa:size": write.size,
                "inflexa:producer": "script",
            });
            doc.wasGeneratedBy(fQn, sQn, undefined, generationId(write, sQn, run.callKey));
            doc.wasAttributedTo(fQn, agentQn, `${NS_PREFIX}:attr-${suffix}-${agentDigest(agentQn)}`);
            doc.wasDerivedFrom(fQn, analysisQn, undefined, undefined, undefined, `${NS_PREFIX}:deriv-${suffix}`);
        }
    }

    /**
     * Declare the entity of a source and the derivation of the file from it. A download and a read of the same file write
     * the same identifiers, thus the records of a document that holds the two merge.
     */
    function appendDownloadSource(doc: Statements, file: ProvFileKey, source: ProvDownloadSource): void {
        const derivationBase = `${NS_PREFIX}:deriv-source-${fileDigest(file)}`;
        const derivationId = (...sourceKey: readonly Unmarked[]): string => `${derivationBase}-${digest(...sourceKey)}`;
        if (source.kind === "repository") {
            const commitQn = `${NS_PREFIX}:commit-${digest(sourceField(source.host), sourceField(source.repository), source.commit)}`;
            doc.entity(commitQn, {
                "prov:type": "inflexa:RepositoryCommit",
                "prov:label": `${source.host}/${source.repository}@${source.commit}`,
                "inflexa:host": source.host,
                "inflexa:repository": source.repository,
                "inflexa:commit": source.commit,
            });
            doc.wasDerivedFrom(fileQName(file), commitQn, undefined, undefined, undefined, derivationId(commitQn, source.path), {
                "inflexa:repositoryPath": source.path,
            });
            return;
        }
        const accession = source.kind === "geo" ? sourceField(source.accession) : undefined;
        const dataset = source.kind === "dataset" ? sourceField(source.name) : undefined;
        const version = source.kind === "dataset" ? sourceField(source.version) : undefined;
        // A name that the address gives lets a reader who guesses the address find it, also when no attribute holds it. A stored
        // document has such names, and its files have no identity.
        const isStored = file.identity === undefined;
        const sourceQn = `${NS_PREFIX}:source-${isStored ? digest(`${accession ?? ""}|${dataset ?? ""}|${version ?? ""}|${source.url}`) : fileDigest(file)}`;
        doc.entity(sourceQn, {
            "prov:type": "inflexa:DownloadSource",
            "prov:label": source.url,
            "inflexa:url": source.url,
            "inflexa:accession": accession,
            "inflexa:dataset": dataset,
            "inflexa:version": version,
        });
        doc.wasDerivedFrom(fileQName(file), sourceQn, undefined, undefined, undefined, isStored ? derivationId(sourceQn) : derivationBase);
    }

    /**
     * Append the records of one download: a deterministic `inflexa:Download` activity
     * (`inflexa:download-{callDigest}`), associated with the actor's agent and the model agent, with a start time
     * only when the download has one, and `wasInformedBy` its step when a step asked; and for each file, the file entity, its
     * generation edge, and its derivation from its source. The activity has no edge to a source: a walk from one file must
     * not reach the source of another file of the same call. The digest is the one of a call, thus a durable re-emission dedupes.
     */
    function appendFilesDownloaded(doc: Statements, analysisId: string, actor: ProvActor, download: ProvDownloadRef, by: ProvActModel): void {
        const { analysisQn, agentQn } = recordPreamble(doc, analysisId, actor);
        const dDigest = callDigest(download, download.step);
        const dQn = `${NS_PREFIX}:download-${dDigest}`;
        doc.activity(dQn, startOf(download), undefined, {
            "prov:type": "inflexa:Download",
            "inflexa:invocationId": download.invocationId,
            "inflexa:threadId": download.threadId,
            ...actAttributes(by),
        });
        if (download.step !== undefined) doc.wasInformedBy(dQn, stepQName(download.step), `${NS_PREFIX}:informed-download-${dDigest}`);
        const assocIdBase = `${NS_PREFIX}:assoc-download-${dDigest}`;
        doc.wasAssociatedWith(dQn, agentQn, undefined, `${assocIdBase}-${agentDigest(agentQn)}`);
        if (by.model !== null) appendModelAgent(doc, by.model, agentQn, dQn, assocIdBase);
        for (const file of download.files) {
            const fQn = fileQName(file);
            const suffix = fileDigest(file);
            doc.entity(fQn, {
                "prov:type": "inflexa:File",
                ...keyAttributes(file),
                "inflexa:size": file.size,
                "inflexa:producer": "download",
            });
            doc.wasGeneratedBy(fQn, dQn, undefined, generationId(file, dQn, download.callKey));
            doc.wasAttributedTo(fQn, agentQn, `${NS_PREFIX}:attr-${suffix}-${agentDigest(agentQn)}`);
            appendDownloadSource(doc, file, file.source);
            doc.wasDerivedFrom(fQn, analysisQn, undefined, undefined, undefined, `${NS_PREFIX}:deriv-${suffix}`);
        }
    }

    /**
     * Append the input-read records: an entity for the file the step consumed, `used` by the
     * reading step activity. The entity is keyed in the SAME space as outputs (via
     * {@link fileQName}), which is the load-bearing choice — a `source: "artifact"` read of
     * `runs/{priorRun}/{step}/output/x.csv` resolves to the very QName that file's write generated,
     * so `unified()` merges the two and the cross-run derivation chain falls out with no extra
     * modeling. A `source: "input"` or cross-analysis read has no `wasGeneratedBy` in this document
     * — valid PROV (an entity may exist without a recorded generation).
     */
    function appendInputUsed(doc: Statements, analysisId: string, actor: ProvActor, step: ProvStepRef, input: ProvUsedInputRef): void {
        // Called for its agent-declaration side effect only (the `used` edge and the input entity
        // carry no agent) — so the responsible agent is present even if this input read is the
        // first execution record recorded.
        recordPreamble(doc, analysisId, actor);
        appendRead(doc, stepQName(step), input, `${NS_PREFIX}:used-input-${step.runId}-${step.stepId}`);
    }

    /**
     * Append the `used` edge of a read. With an identity, the id also has the facts of the read: one activity can read two
     * parts of one file, and the fold makes a set of each attribute of one relation, thus one id loses which digest belongs to
     * which part. The role is not in the id: it says what the file was for, and a read of it as data is the same read.
     */
    function appendUsed(doc: Statements, activityQn: string, input: ProvReadRef, usedPrefix: string, role?: "script"): void {
        const id = `${usedPrefix}-${fileDigest(input)}`;
        const facts = readAttributes(input);
        if (facts === undefined) doc.used(activityQn, fileQName(input), undefined, id);
        else doc.used(activityQn, fileQName(input), undefined, `${id}-${listDigest(Object.values(facts))}`, { ...facts, "prov:role": role });
    }

    /** Append the entity of a file that `activityQn` read, the `used` edge, and the source of its download. */
    function appendRead(doc: Statements, activityQn: string, input: ProvReadRef, usedPrefix: string, role?: "script"): void {
        const eQn = fileQName(input);
        if (input.identity !== undefined && input.analysisId !== undefined) throw new Error("a read of a file with an identity names a second analysis");
        doc.entity(eQn, {
            ...keyAttributes(input),
            "inflexa:source": input.source,
            "inflexa:fileId": input.fileId,
            "inflexa:analysisId": input.identity?.analysisId ?? input.analysisId,
        });
        appendUsed(doc, activityQn, input, usedPrefix, role);
        if (input.download !== undefined) appendDownloadSource(doc, input, input.download);
    }

    /**
     * Append a read of a command or of a script. A file with an identity is declared here, because in a log this read can be
     * the only record that names it. For each other file the edge alone stays, as in each stored document.
     */
    function appendKeyedRead(doc: Statements, activityQn: string, input: ProvReadRef, usedPrefix: string, role?: "script"): void {
        if (input.identity === undefined) appendUsed(doc, activityQn, input, usedPrefix);
        else appendRead(doc, activityQn, input, usedPrefix, role);
    }

    /** Append the records of a file that an agent read with a file tool outside a step: the call activity, and the read. */
    function appendFileRead(doc: Statements, analysisId: string, actor: ProvActor, call: ProvCallRef, input: ProvUsedInputRef, by: ProvActModel): void {
        const { agentQn } = recordPreamble(doc, analysisId, actor);
        const cQn = appendCall(doc, "inflexa:FileToolRead", agentQn, by, call);
        appendRead(doc, cQn, input, `${NS_PREFIX}:used-call-${callDigest(call, undefined)}`);
    }

    /**
     * Append whether the recorded reads of a step are complete, on the activity of the step. The fact has an event of its own:
     * a step without it says nothing about its reads.
     */
    function appendStepReads(doc: Statements, analysisId: string, actor: ProvActor, step: ProvStepRef, reads: string): void {
        recordPreamble(doc, analysisId, actor);
        doc.activity(stepQName(step), undefined, undefined, {
            "prov:type": "inflexa:Step",
            "inflexa:runId": step.runId,
            "inflexa:stepId": step.stepId,
            "inflexa:reads": formed("the word of the reads of a step", reads),
        });
    }

    // The session and report family: the session start plus the eight acts on a report document.
    // Each act keeps the LIFECYCLE shape — one freshly minted action activity per act, stamped at
    // the model clock — because a host emits these from a live bus, one time, never from a durable
    // replay. Thus a deterministic execution-style QName would buy nothing.

    /** What a mapped act mints, so its arm can hang the edges that only that act wants. */
    type ReportAction = { actionQn: string; agentQn: string; time: string };

    /** The report-entity QName, keyed by the digest of the thread id — one entity per report session. */
    function reportQName(threadId: string): string {
        return `${NS_PREFIX}:report-${digest(threadId)}`;
    }

    /** The report-version-entity QName, keyed by the digest of the version id — one entity per recorded version. */
    function reportVersionQName(versionId: string): string {
        return `${NS_PREFIX}:report-version-${digest(versionId)}`;
    }

    /**
     * Declare (re-declare) the report entity of a thread, and return its QName. Re-declaration is
     * harmless, because `unified()` collapses same-QName entities — and that is what makes the LAZY
     * MINT fall out of the ordinary path: an act whose session start never reached this document
     * declares the entity here, with no parent thread, because only the session start knows one.
     */
    function appendReportEntity(doc: Statements, threadId: string, parentThreadId?: string): string {
        const qn = reportQName(threadId);
        doc.entity(qn, {
            "prov:type": "inflexa:Report",
            "inflexa:threadId": threadId,
            "inflexa:parentThreadId": parentThreadId,
        });
        return qn;
    }

    /**
     * The preamble every report act shares: mint the typed action activity, stamp the data of the
     * act onto it, and record the model that drove it. A session that a person opens has no model.
     *
     * The attributes land in a SECOND declaration of the freshly minted activity, because
     * `appendLifecycleAction` owns the first one. They carry no formal time: both time slots are
     * stamped already, and a second stamp is a merge hazard for no gain.
     */
    function appendReportAction(
        doc: Statements,
        analysisId: string,
        actor: ProvActor,
        by: ProvActModel | undefined,
        activityType: string,
        attributes: Attributes,
    ): ReportAction {
        const { actionQn, agentQn, time } = appendLifecycleAction(doc, analysisId, actor, activityType);
        doc.activity(actionQn, undefined, undefined, by === undefined ? attributes : { ...attributes, ...actAttributes(by) });
        if (by !== undefined && by.model !== null) appendActionModelAgent(doc, by.model, agentQn, actionQn);
        return { actionQn, agentQn, time };
    }

    /**
     * Land one act on the report document it operated on: the action, the report entity of the
     * thread (minted here when it is unseen), and the `used` edge between them. Every act names its
     * thread as an attribute too, thus a reader that walks attributes and a reader that walks edges
     * both find it.
     */
    function appendReportAct(
        doc: Statements,
        analysisId: string,
        actor: ProvActor,
        by: ProvActModel,
        activityType: string,
        threadId: string,
        attributes: Attributes,
    ): ReportAction {
        const action = appendReportAction(doc, analysisId, actor, by, activityType, { "inflexa:threadId": threadId, ...attributes });
        doc.used(action.actionQn, appendReportEntity(doc, threadId), action.time);
        return action;
    }

    /**
     * Append the records of a started session: the typed action, and — for a report session — the
     * report entity that every later act operates on. A conversation is the session and nothing
     * else, thus only a report session earns an entity.
     *
     * The parent thread rides the action as well as the entity. The entity is where a reader walks
     * the session tree, but only a report session HAS an entity, thus the stamp on the action is
     * what keeps the parent of a conversation session.
     */
    function appendSessionCreated(doc: Statements, analysisId: string, actor: ProvActor, session: ProvSessionRef, by: ProvActModel | undefined): void {
        const { threadId, kind, parentThreadId } = session;
        const action = appendReportAction(doc, analysisId, actor, by, "inflexa:CreateSession", {
            "inflexa:threadId": threadId,
            "inflexa:sessionKind": kind,
            "inflexa:parentThreadId": parentThreadId,
        });
        if (kind !== "report") return;
        // The generation edge is anonymous and lands on a fresh action id, thus a second copy is not
        // equal to the first and `unified()` cannot collapse it. Write the pair only on the first
        // declaration of the entity, so a re-emitted session start adds no duplicate. Read the record count BEFORE the declaration below.
        const firstDeclaration = doc.getRecord(reportQName(threadId)).length === 0;
        const reportQn = appendReportEntity(doc, threadId, parentThreadId);
        if (!firstDeclaration) return;
        doc.wasGeneratedBy(reportQn, action.actionQn, action.time);
        doc.wasAttributedTo(reportQn, action.agentQn);
    }

    /** Append the records of one block act. The four acts share one payload, thus they differ only in the activity type they name. */
    function appendReportBlockAct(
        doc: Statements,
        analysisId: string,
        actor: ProvActor,
        block: ProvReportBlockRef,
        by: ProvActModel,
        activityType: string,
    ): void {
        appendReportAct(doc, analysisId, actor, by, activityType, block.threadId, {
            "inflexa:blockId": block.blockId,
            "inflexa:blockKind": block.blockKind,
        });
    }

    /** Append the records of an added block. */
    function appendReportBlockAdded(doc: Statements, analysisId: string, actor: ProvActor, block: ProvReportBlockRef, by: ProvActModel): void {
        appendReportBlockAct(doc, analysisId, actor, block, by, "inflexa:AddReportBlock");
    }

    /** Append the records of a changed block. */
    function appendReportBlockChanged(doc: Statements, analysisId: string, actor: ProvActor, block: ProvReportBlockRef, by: ProvActModel): void {
        appendReportBlockAct(doc, analysisId, actor, block, by, "inflexa:ChangeReportBlock");
    }

    /** Append the records of a removed block. */
    function appendReportBlockRemoved(doc: Statements, analysisId: string, actor: ProvActor, block: ProvReportBlockRef, by: ProvActModel): void {
        appendReportBlockAct(doc, analysisId, actor, block, by, "inflexa:RemoveReportBlock");
    }

    /** Append the records of a moved block. */
    function appendReportBlockMoved(doc: Statements, analysisId: string, actor: ProvActor, block: ProvReportBlockRef, by: ProvActModel): void {
        appendReportBlockAct(doc, analysisId, actor, block, by, "inflexa:MoveReportBlock");
    }

    /** Append the records of a title set on a report document. */
    function appendReportTitleSet(doc: Statements, analysisId: string, actor: ProvActor, title: ProvReportTitleRef, by: ProvActModel): void {
        appendReportAct(doc, analysisId, actor, by, "inflexa:SetReportTitle", title.threadId, { "inflexa:title": title.title });
    }

    /** Append the records of a derivation a report session ran: the output, the script, and the sources it read. */
    function appendReportDerivationRun(doc: Statements, analysisId: string, actor: ProvActor, derivation: ProvReportDerivationRef, by: ProvActModel): void {
        appendReportAct(doc, analysisId, actor, by, "inflexa:RunReportDerivation", derivation.threadId, {
            "inflexa:outputPath": derivation.outputPath,
            "inflexa:outputHash": derivation.outputHash,
            "inflexa:scriptHash": derivation.scriptHash,
            // Each source rides as one `path|hash` value of a repeated attribute. Parallel path and
            // hash attributes would read the same but lose WHICH hash belongs to which path, and a
            // verifier wants that pairing to mount the evidence again.
            "inflexa:source": derivation.sources.length > 0 ? derivation.sources.map((s) => `${s.path}|${s.hash}`) : undefined,
        });
    }

    /** Append the records of a preview: the draft document that it shows. */
    function appendReportPreviewed(doc: Statements, analysisId: string, actor: ProvActor, preview: ProvReportPreviewRef, by: ProvActModel): void {
        appendReportAct(doc, analysisId, actor, by, "inflexa:PreviewReport", preview.threadId, {
            "inflexa:documentHash": preview.documentHash,
        });
    }

    /** Append the records of a recorded version: the act, the version entity, and its specialization of the report. */
    function appendReportVersionRecorded(doc: Statements, analysisId: string, actor: ProvActor, version: ProvReportVersionRef, by: ProvActModel): void {
        const action = appendReportAct(doc, analysisId, actor, by, "inflexa:RecordReportVersion", version.threadId, {
            "inflexa:versionId": version.versionId,
            "inflexa:replaced": version.replaced,
        });
        const versionQn = reportVersionQName(version.versionId);
        // The generation edge is anonymous and lands on a fresh action id, thus a second copy is not
        // equal to the first and `unified()` cannot collapse it. The first-declaration guard
        // is the dedup. Read the record count BEFORE the declaration below.
        const firstDeclaration = doc.getRecord(versionQn).length === 0;
        doc.entity(versionQn, {
            "prov:type": "inflexa:ReportVersion",
            "inflexa:versionId": version.versionId,
            "inflexa:threadId": version.threadId,
        });
        if (!firstDeclaration) return;
        doc.wasGeneratedBy(versionQn, action.actionQn, action.time);
        doc.wasAttributedTo(versionQn, action.agentQn);
        // A version IS the report, fixed at one point in time, which is PROV's own reading of
        // `specializationOf`. `wasAttributedTo` cannot say it, because attribution takes an AGENT
        // and the report is an entity. `hadMember` would say the version is one PART of the report,
        // which is false.
        doc.specializationOf(versionQn, reportQName(version.threadId));
    }

    return {
        analysisQName,
        runQName,
        stepQName,
        fileQName,
        commandQName,
        modelAgentQName,
        reportVersionQName,
        freshDocument,
        loadDocument,
        appendLifecycleAction,
        appendCreation,
        appendRunStarted,
        appendRunCompleted,
        appendPlanApproved,
        appendStepCompleted,
        appendCommandExecuted,
        appendFileWritten,
        appendInputUsed,
        appendFileRead,
        appendStepReads,
        appendScriptRun,
        appendFilesDownloaded,
        appendSessionCreated,
        appendReportBlockAdded,
        appendReportBlockChanged,
        appendReportBlockRemoved,
        appendReportBlockMoved,
        appendReportTitleSet,
        appendReportDerivationRun,
        appendReportPreviewed,
        appendReportVersionRecorded,
    };
}
