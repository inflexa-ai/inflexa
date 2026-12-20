import { type Result, ok, err } from "neverthrow";
import { z } from "zod";
import { ProvActivity, ProvDocument, ProvEntity, type UnifiedOptions } from "@inflexa-ai/tsprov";
import { sha256 } from "@noble/hashes/sha2.js";
import type {
    ProvActor,
    ProvInputRef,
    ProvModelId,
    ProvReadError,
    ProvRunRef,
    ProvPlanApprovalRef,
    ProvRunOutcome,
    ProvStepRef,
    ProvStepOutcome,
    ProvSubject,
    ProvUsedInputRef,
    ProvFileRef,
    ProvFileKey,
    ProvCommandRef,
    ProvReportBlockRef,
    ProvReportDerivationRef,
    ProvReportPreviewRef,
    ProvReportTitleRef,
    ProvReportVersionRef,
    ProvCallRef,
    ProvRepositoryCloneRef,
    ProvScriptRunRef,
    ProvSessionRef,
    ProvTemplateRender,
} from "./types.js";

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
 * The minimal cross-chunk state needed to apply one event into an isolated delta document
 * while preserving every document-read guard of monolithic recording: subject emission,
 * first-wins `prov:startTime` on runs, and first-declaration guards on report and version
 * entities.
 */
export type ProvSeenState = {
    hasSubject: boolean;
    readonly runStartTimes: Set<string>;
    readonly reports: Set<string>;
    readonly reportVersions: Set<string>;
    readonly planApprovals: Set<string>;
};

/**
 * In-package delta tracker passed during single-event delta recording so `ProvSeenState`
 * is read during building and mutated only after serialization succeeds.
 */
export type ProvSeenTracker = {
    readonly state: ProvSeenState;
    readonly delta: {
        runStart?: string;
        report?: string;
        reportVersion?: string;
        planApproval?: string;
    };
};

const jsonObjectSchema = z.record(z.string(), z.json());
const provPrefixSectionSchema = z.record(z.string(), z.string());
const provRecordSectionSchema = z.record(z.string(), z.union([jsonObjectSchema, z.array(jsonObjectSchema).min(1)]));

/**
 * Validate PROV-JSON container structure before handing text to tsprov's deserializer, which uses
 * `Object.keys` / `Object.entries` directly and would otherwise silently coerce malformed sections
 * such as `{"entity": 42}` into `{}`.
 */
function validateProvJsonContainer(value: unknown, allowBundles: boolean): Result<Record<string, unknown>, ProvReadError> {
    const parsedObj = jsonObjectSchema.safeParse(value);
    if (!parsedObj.success) {
        return err({ type: "prov_corrupt", cause: new Error("PROV-JSON container must be a JSON object") });
    }
    for (const [key, section] of Object.entries(parsedObj.data)) {
        if (key === "prefix") {
            if (!provPrefixSectionSchema.safeParse(section).success) {
                return err({ type: "prov_corrupt", cause: new Error('PROV-JSON "prefix" section must map prefix names to string URIs') });
            }
            continue;
        }
        if (key === "bundle") {
            const parsedBundle = jsonObjectSchema.safeParse(section);
            if (!allowBundles || !parsedBundle.success) {
                return err({ type: "prov_corrupt", cause: new Error('PROV-JSON "bundle" section must be a top-level JSON object') });
            }
            for (const nested of Object.values(parsedBundle.data)) {
                const validNested = validateProvJsonContainer(nested, false);
                if (validNested.isErr()) return validNested;
            }
            continue;
        }
        if (!provRecordSectionSchema.safeParse(section).success) {
            return err({ type: "prov_corrupt", cause: new Error(`PROV-JSON section "${key}" must contain only JSON object records`) });
        }
    }
    return ok(parsedObj.data);
}

const ANON_ID_RE = /^_:id(\d+)$/;

/**
 * Count how many anonymous `_:idN` record entries exist across top-level sections of a validated
 * PROV-JSON object. Chunks with <= 1 anonymous entry never suffer cross-section blank-node
 * renumbering on deserialize, so they take the single-pass `ProvDocument.deserialize` fast path.
 */
function countAnonEntries(container: Record<string, unknown>): number {
    let count = 0;
    for (const [key, section] of Object.entries(container)) {
        if (key === "prefix" || key === "bundle") continue;
        const parsedSec = jsonObjectSchema.safeParse(section);
        if (!parsedSec.success) continue;
        for (const recId of Object.keys(parsedSec.data)) {
            if (ANON_ID_RE.test(recId)) {
                count += 1;
                if (count > 1) return count;
            }
        }
    }
    return count;
}

/**
 * Decode a validated PROV-JSON chunk while preserving:
 * 1. Top-level section first-appearance order,
 * 2. Per-section entry order, and
 * 3. Ascending global `_:idN` order across sections.
 *
 * `tsprov`'s JSON deserializer decodes one section at a time, which groups anonymous blank nodes
 * by section and causes `AnonymousIDGenerator` to renumber `_:idN` on subsequent merges across
 * batch boundaries. Replaying records in their original interleaved order guarantees exact
 * byte-for-byte identity across arbitrary multi-level batch splits.
 */
function decodeOrderedProvJsonContainer(container: Record<string, unknown>): ProvDocument {
    const prefix = container.prefix;
    const bundle = container.bundle;
    type OrderedSectionQueue = {
        readonly sec: string;
        readonly secIdx: number;
        emittedAny: boolean;
        readonly items: { readonly id: string; readonly val: unknown; readonly anonNum: number | null }[];
        pos: number;
        nextAnonIdx: number;
    };
    const queues: OrderedSectionQueue[] = [];

    let secIdx = 0;
    for (const [sec, section] of Object.entries(container)) {
        if (sec === "prefix" || sec === "bundle") continue;
        const parsedSec = jsonObjectSchema.safeParse(section);
        if (!parsedSec.success) continue;
        const items = Object.entries(parsedSec.data).map(([id, val]) => {
            const match = ANON_ID_RE.exec(id);
            return { id, val, anonNum: match !== null ? Number(match[1]) : null };
        });
        let nextAnonIdx = items.length;
        for (let i = 0; i < items.length; i++) {
            if (items[i].anonNum !== null) {
                nextAnonIdx = i;
                break;
            }
        }
        queues.push({ sec, secIdx: secIdx++, emittedAny: false, items, pos: 0, nextAnonIdx });
    }

    const doc = new ProvDocument();
    if (prefix !== undefined || bundle !== undefined) {
        const header: Record<string, unknown> = {};
        if (prefix !== undefined) header.prefix = prefix;
        if (bundle !== undefined) header.bundle = bundle;
        doc.update(ProvDocument.deserialize(JSON.stringify(header), "json"));
    }

    const advanceNextAnon = (q: OrderedSectionQueue): void => {
        let i = q.pos;
        while (i < q.items.length && q.items[i].anonNum === null) {
            i += 1;
        }
        q.nextAnonIdx = i;
    };

    for (;;) {
        let minAnon = Infinity;
        let owner: OrderedSectionQueue | undefined;
        for (const q of queues) {
            if (q.nextAnonIdx < q.items.length) {
                const n = q.items[q.nextAnonIdx].anonNum;
                if (n !== null && n < minAnon) {
                    minAnon = n;
                    owner = q;
                }
            }
        }
        if (owner === undefined) {
            // No anonymous entries remain: flush all remaining named entries in section order in one deserialize pass.
            const tail: Record<string, unknown> = {};
            if (prefix !== undefined) tail.prefix = prefix;
            let hasTail = false;
            for (const q of queues) {
                if (q.pos >= q.items.length) continue;
                const group: Record<string, unknown> = {};
                while (q.pos < q.items.length) {
                    const item = q.items[q.pos++];
                    group[item.id] = item.val;
                }
                tail[q.sec] = group;
                hasTail = true;
            }
            if (hasTail) {
                doc.update(ProvDocument.deserialize(JSON.stringify(tail), "json"));
            }
            break;
        }

        let picked = owner;
        for (const q of queues) {
            if (q.secIdx >= owner.secIdx) break;
            if (!q.emittedAny && q.pos < q.items.length) {
                const headAnon = q.items[q.pos].anonNum;
                if (headAnon === null || headAnon <= minAnon) {
                    picked = q;
                    break;
                }
            }
        }

        // Batch contiguous named records into one deserialize pass: for an earlier un-emitted
        // section, emit all named items before its next anonymous record; for the owner (or a
        // tie on `minAnon`), emit the contiguous named prefix together with that anonymous item.
        const end = picked !== owner && picked.items[picked.pos].anonNum === null ? picked.nextAnonIdx : picked.nextAnonIdx + 1;
        const group: Record<string, unknown> = {};
        while (picked.pos < end) {
            const item = picked.items[picked.pos++];
            group[item.id] = item.val;
        }
        picked.emittedAny = true;
        if (end > picked.nextAnonIdx) {
            advanceNextAnon(picked);
        }
        const batch: Record<string, unknown> = {};
        if (prefix !== undefined) batch.prefix = prefix;
        batch[picked.sec] = group;
        doc.update(ProvDocument.deserialize(JSON.stringify(batch), "json"));
    }

    return doc;
}

/**
 * Parse one serialized PROV-JSON chunk, validating its container structure and preserving
 * anonymous blank-node ordering across merges when multiple anonymous records are present.
 */
export function parseProvJsonChunk(chunk: string, preserveAnonOrder = false): Result<ProvDocument, ProvReadError> {
    try {
        const parsed: unknown = JSON.parse(chunk);
        const validated = validateProvJsonContainer(parsed, true);
        if (validated.isErr()) return err(validated.error);
        if (preserveAnonOrder && countAnonEntries(validated.value) > 1) {
            return ok(decodeOrderedProvJsonContainer(validated.value));
        }
        return ok(ProvDocument.deserialize(chunk, "json"));
    } catch (cause) {
        return err({ type: "prov_corrupt", cause });
    }
}

/**
 * Seed a {@link ProvSeenState} from an ordered list of existing PROV-JSON chunks (chain links,
 * an unsigned legacy document, and/or pending spool deltas). Fails closed with `prov_corrupt`
 * if any chunk is unreadable.
 */
export function seedProvSeenState(analysisId: string, chunks: readonly string[]): Result<ProvSeenState, ProvReadError> {
    const state: ProvSeenState = {
        hasSubject: false,
        runStartTimes: new Set(),
        reports: new Set(),
        reportVersions: new Set(),
        planApprovals: new Set(),
    };
    const subjectQn = `${NS_PREFIX}:analysis-${analysisId}`;
    const approvalEdgePrefix = `${NS_PREFIX}:informed-approval-`;
    for (const chunk of chunks) {
        const parsed = parseProvJsonChunk(chunk);
        if (parsed.isErr()) return err(parsed.error);
        for (const rec of parsed.value.getRecords()) {
            if (!rec.identifier) continue;
            const qn = String(rec.identifier);
            if (rec instanceof ProvEntity) {
                if (qn === subjectQn) {
                    state.hasSubject = true;
                } else if (qn.startsWith(`${NS_PREFIX}:report-version-`)) {
                    state.reportVersions.add(qn);
                } else if (qn.startsWith(`${NS_PREFIX}:report-`)) {
                    state.reports.add(qn);
                }
            } else if (rec instanceof ProvActivity) {
                if (qn.startsWith(`${NS_PREFIX}:run-`) && rec.getAttribute("prov:startTime").length > 0) {
                    state.runStartTimes.add(qn);
                }
            } else if (qn.startsWith(approvalEdgePrefix)) {
                state.planApprovals.add(qn.slice(approvalEdgePrefix.length));
            }
        }
    }
    return ok(state);
}

/**
 * Merge ordered PROV-JSON chunks under {@link PROV_UNIFY_OPTIONS} into one serialized PROV-JSON
 * document. For a single chunk, validates parseability and preserves its exact bytes unchanged
 * (preserving pre-kernel document continuity).
 */
export function mergeProvChunks(chunks: readonly string[]): Result<string, ProvReadError> {
    if (chunks.length === 0) {
        return err({ type: "prov_corrupt", cause: new Error("mergeProvChunks requires at least one chunk") });
    }
    const first = chunks[0];
    if (chunks.length === 1) {
        return parseProvJsonChunk(first).map(() => first);
    }
    const merged = new ProvDocument();
    for (const chunk of chunks) {
        const parsed = parseProvJsonChunk(chunk, true);
        if (parsed.isErr()) return err(parsed.error);
        try {
            merged.update(parsed.value);
        } catch (cause) {
            return err({ type: "prov_corrupt", cause });
        }
    }
    try {
        return ok(merged.unified(PROV_UNIFY_OPTIONS).serialize("json"));
    } catch (cause) {
        return err({ type: "prov_corrupt", cause });
    }
}

/**
 * The in-package model shape: {@link ProvDocumentModel} plus the per-core-event statement builders
 * `applyProvEvent` dispatches. Off the supported surface — a direct-builder producer could drift
 * from the switch's statement choice and order, forking the signed bytes.
 */
export type ProvDocumentModelInternal = {
    analysisQName(analysisId: string): string;
    inputQName(input: ProvInputRef): string;
    runQName(runId: string): string;
    stepQName(step: ProvStepRef): string;
    fileQName(file: ProvFileKey): string;
    commandQName(step: ProvStepRef, outputs: ProvFileKey[]): string;
    modelAgentQName(model: ProvModelId): string;
    emptyDocument(): ProvDocument;
    freshDocument(subject: ProvSubject): ProvDocument;
    loadDocument(subject: ProvSubject, storedJson: string | null): Result<ProvDocument, { type: "prov_corrupt"; cause: unknown }>;
    appendLifecycleAction(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        activityType: string,
    ): { analysisQn: string; actionQn: string; time: string; agentQn: string };
    appendCreation(doc: ProvDocument, analysisId: string, actor: ProvActor): void;
    appendInputAdded(doc: ProvDocument, analysisId: string, actor: ProvActor, input: ProvInputRef, derivedFromAnalysisId: string | null): void;
    appendInputRemoved(doc: ProvDocument, analysisId: string, actor: ProvActor, input: ProvInputRef): void;
    appendRunStarted(doc: ProvDocument, analysisId: string, actor: ProvActor, run: ProvRunRef, seen?: ProvSeenTracker): void;
    appendRunCompleted(doc: ProvDocument, analysisId: string, actor: ProvActor, outcome: ProvRunOutcome): void;
    appendPlanApproved(doc: ProvDocument, analysisId: string, actor: ProvActor, approval: ProvPlanApprovalRef, seen?: ProvSeenTracker): void;
    appendStepCompleted(doc: ProvDocument, analysisId: string, actor: ProvActor, outcome: ProvStepOutcome, model: ProvModelId): void;
    appendCommandExecuted(doc: ProvDocument, analysisId: string, actor: ProvActor, step: ProvStepRef, command: ProvCommandRef, model: ProvModelId): void;
    appendFileWritten(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        file: ProvFileRef,
        generation: "command" | "step" | "call",
        model: ProvModelId,
        call?: ProvCallRef,
        step?: ProvStepRef,
    ): void;
    appendInputUsed(doc: ProvDocument, analysisId: string, actor: ProvActor, step: ProvStepRef, input: ProvUsedInputRef): void;
    appendScriptRun(doc: ProvDocument, analysisId: string, actor: ProvActor, run: ProvScriptRunRef, model: ProvModelId): void;
    appendRepositoryCloned(doc: ProvDocument, analysisId: string, actor: ProvActor, clone: ProvRepositoryCloneRef, model: ProvModelId): void;
    appendSessionCreated(doc: ProvDocument, analysisId: string, actor: ProvActor, session: ProvSessionRef, model: ProvModelId, seen?: ProvSeenTracker): void;
    appendReportBlockAdded(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        block: ProvReportBlockRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void;
    appendReportBlockChanged(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        block: ProvReportBlockRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void;
    appendReportBlockRemoved(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        block: ProvReportBlockRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void;
    appendReportBlockMoved(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        block: ProvReportBlockRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void;
    appendReportTitleSet(doc: ProvDocument, analysisId: string, actor: ProvActor, title: ProvReportTitleRef, model: ProvModelId, seen?: ProvSeenTracker): void;
    appendReportDerivationRun(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        derivation: ProvReportDerivationRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void;
    appendReportPreviewed(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        preview: ProvReportPreviewRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void;
    appendReportVersionRecorded(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        version: ProvReportVersionRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void;
};

/**
 * The document model a host holds — the QName derivations, document seed/load, and the
 * `appendLifecycleAction` extension primitive, all sharing one digest. Core statements are
 * produced only through `applyProvEvent`.
 */
export type ProvDocumentModel = Pick<
    ProvDocumentModelInternal,
    | "analysisQName"
    | "inputQName"
    | "runQName"
    | "stepQName"
    | "fileQName"
    | "commandQName"
    | "modelAgentQName"
    | "freshDocument"
    | "loadDocument"
    | "appendLifecycleAction"
>;

/** The host constructor: the full model, typed to the supported {@link ProvDocumentModel} surface. */
export function createProvDocumentModel(options: ProvDocumentModelOptions = {}): ProvDocumentModel {
    return buildDocumentModel(options);
}

/**
 * The attributes of a call activity that wrote a rendered template script: the template, its method, the release,
 * and the settings and the overrides as JSON text. A call that wrote no rendered script has none.
 */
function templateAttributes(render: ProvTemplateRender | undefined): Record<string, string> {
    if (render === undefined) return {};
    const attributes: Record<string, string> = {
        "inflexa:template": render.template,
        "inflexa:templateLabel": render.label,
        "inflexa:templateSettings": JSON.stringify(render.settings),
        "inflexa:templateOverrides": JSON.stringify(render.overrides),
    };
    if (render.method !== undefined) {
        attributes["inflexa:method"] = render.method.id;
        attributes["inflexa:methodLabel"] = render.method.label;
    }
    if (render.snapshot !== undefined) attributes["inflexa:snapshot"] = render.snapshot;
    if (render.environmentMatch !== undefined) attributes["inflexa:environmentMatch"] = render.environmentMatch;
    return attributes;
}

/** Replace every character a PROV qualified-name localpart disallows, so any string can seed an identifier. */
function qnameSafe(s: string): string {
    return s.replace(/[^A-Za-z0-9_-]/g, "_");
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
 * the element QNames. `unified()` dedups by identifier ONLY: an anonymous relation never enters
 * tsprov's `_idMap`, so a re-emitted anonymous relation DUPLICATES instead of merging, even when
 * byte-identical. Each id is derived from the relation's FULL formal endpoint tuple — the
 * run/step/file key, plus a hash of the AGENT QName for agent-bearing relations (whose agent
 * endpoint can differ when a recovery re-derives the actor, e.g. across a host upgrade). The
 * `time` argument is omitted from every identified relation: two same-id relations with differing
 * formal times throw on merge, and the occurrence times already live on the run/step activities.
 */
export function buildDocumentModel(options: ProvDocumentModelOptions = {}): ProvDocumentModelInternal {
    const digest = options.digest ?? defaultProvDigest;
    // `globalThis.crypto.randomUUID` exists in browsers and in Node.js — no `node:crypto` import.
    const mintActionId = options.mintActionId ?? ((): string => globalThis.crypto.randomUUID());
    const now = options.now ?? ((): Date => new Date());

    /** The analysis's PROV subject-entity QName — the document's subject, related to by every action. */
    function analysisQName(analysisId: string): string {
        return `${NS_PREFIX}:analysis-${analysisId}`;
    }

    /** A stable input-entity QName keyed by (source anchor, path), so an add and its later removal touch the same entity. */
    function inputQName(input: ProvInputRef): string {
        return `${NS_PREFIX}:input-${digest(`${input.anchorId ?? ""}|${input.path}`)}`;
    }

    /** Declare (re-declare) the responsible agent on `doc`, returning its QName. Re-declaration is fine — `unified()` collapses it later. */
    function appendAgent(doc: ProvDocument, actor: ProvActor): string {
        switch (actor.kind) {
            case "user": {
                const qn = `${NS_PREFIX}:agent-user-${qnameSafe(actor.id)}`;
                doc.agent(qn, {
                    "prov:type": "prov:Person",
                    "inflexa:email": actor.email,
                });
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

    /** Declare (re-declare) an input entity on `doc`, returning its QName. */
    function appendInput(doc: ProvDocument, input: ProvInputRef): string {
        const qn = inputQName(input);
        doc.entity(qn, { "prov:type": "inflexa:Input", "inflexa:path": input.path, "inflexa:isDir": input.isDir });
        return qn;
    }

    /** An empty namespace-seeded delta document (without re-declaring the analysis subject entity). */
    function emptyDocument(): ProvDocument {
        const doc = new ProvDocument();
        doc.addNamespace(NS_PREFIX, NS_URI);
        return doc;
    }

    /** A fresh provenance document for an analysis: the namespace plus the subject entity. */
    function freshDocument(subject: ProvSubject): ProvDocument {
        const doc = emptyDocument();
        doc.entity(analysisQName(subject.analysisId), {
            "prov:type": "inflexa:Analysis",
            "inflexa:name": subject.name,
            "inflexa:slug": subject.slug,
        });
        return doc;
    }

    /** Reconstruct an analysis's live document from its stored PROV-JSON, or seed a fresh one when nothing is stored yet. */
    function loadDocument(subject: ProvSubject, storedJson: string | null): Result<ProvDocument, { type: "prov_corrupt"; cause: unknown }> {
        if (!storedJson) return ok(freshDocument(subject));
        return parseProvJsonChunk(storedJson);
    }

    /**
     * The preamble every builder shares: declare (re-declare) the responsible agent and stamp the
     * occurrence time, returning the analysis subject QName alongside. It mints NO activity — the
     * caller owns its own node.
     */
    function recordPreamble(doc: ProvDocument, analysisId: string, actor: ProvActor): { analysisQn: string; agentQn: string; time: string } {
        const analysisQn = analysisQName(analysisId);
        const time = now().toISOString();
        const agentQn = appendAgent(doc, actor);
        return { analysisQn, agentQn, time };
    }

    // The analysis-lifecycle builders (create / add-input / remove-input) each mint a fresh action
    // activity stamped at append time — one distinct activity per genuinely distinct user action.
    // The execution builders (run / step / file) instead key off deterministic QNames so durable
    // workflow re-execution on recovery re-emits the same records and unified() dedups them.

    /**
     * The generic lifecycle-action primitive: mint a fresh action activity of `activityType`,
     * stamped at the model clock's current time and associated with the actor's agent. The named
     * lifecycle builders below compose it; it is exported so a host can record its OWN lifecycle
     * event kinds (attaching further edges to the returned QNames) with no kernel change.
     */
    function appendLifecycleAction(
        doc: ProvDocument,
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
    function appendCreation(doc: ProvDocument, analysisId: string, actor: ProvActor): void {
        const { analysisQn, actionQn, time, agentQn } = appendLifecycleAction(doc, analysisId, actor, "inflexa:CreateAnalysis");
        doc.wasGeneratedBy(analysisQn, actionQn, time);
        doc.wasAttributedTo(analysisQn, agentQn);
    }

    /** Append the PROV records for an input addition: the action used the input, and the analysis derives from it. */
    function appendInputAdded(doc: ProvDocument, analysisId: string, actor: ProvActor, input: ProvInputRef, derivedFromAnalysisId: string | null): void {
        const { analysisQn, actionQn, time, agentQn } = appendLifecycleAction(doc, analysisId, actor, "inflexa:AddInput");
        const inputQn = appendInput(doc, input);
        doc.used(actionQn, inputQn, time);
        doc.wasAttributedTo(inputQn, agentQn);
        doc.wasDerivedFrom(analysisQn, inputQn);
        if (derivedFromAnalysisId) doc.wasDerivedFrom(inputQn, analysisQName(derivedFromAnalysisId));
    }

    /** Append the PROV records for an input removal: the input was invalidated by the action. */
    function appendInputRemoved(doc: ProvDocument, analysisId: string, actor: ProvActor, input: ProvInputRef): void {
        const { actionQn, time } = appendLifecycleAction(doc, analysisId, actor, "inflexa:RemoveInput");
        const inputQn = appendInput(doc, input);
        doc.wasInvalidatedBy(inputQn, actionQn, time);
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
     * The `(path, content hash)` digest that suffixes the file entity's QName. Factored out because
     * a file's execution relations (`gen`/`attr`/`deriv` ids below) reuse this exact suffix, so the
     * two derivations stay in one place. Typed on the structural `(path, hash)` pick so an INPUT
     * read keys into the same space as the output it reads — that shared key is what merges a
     * `source: "artifact"` read onto its producing file's entity under `unified()`.
     */
    function fileDigest(file: ProvFileKey): string {
        return digest(`${file.path}|${file.hash}`);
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
    function declareModelAgent(doc: ProvDocument, model: ProvModelId, responsibleQn: string): string {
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
    function appendModelAgent(doc: ProvDocument, model: ProvModelId, responsibleQn: string, activityQn: string, assocIdBase: string): void {
        const qn = declareModelAgent(doc, model, responsibleQn);
        doc.wasAssociatedWith(activityQn, qn, undefined, `${assocIdBase}-${agentDigest(qn)}`);
    }

    /**
     * Declare the model agent and associate it with a lifecycle ACTION. The association is
     * anonymous, like the actor association `appendLifecycleAction` writes: an action takes a fresh
     * id per act, thus it is never re-emitted and an identifier would dedupe nothing.
     */
    function appendActionModelAgent(doc: ProvDocument, model: ProvModelId, responsibleQn: string, actionQn: string): void {
        doc.wasAssociatedWith(actionQn, declareModelAgent(doc, model, responsibleQn));
    }

    /**
     * The file-entity QName, keyed by `(path, content hash)` so re-writing identical bytes to a
     * path dedups to one entity. Exported because a host can return this same QName as an
     * artifact's `externalId`, giving its local ledger row a stable cross-reference into the signed
     * document — so the derivation must live in one place.
     */
    function fileQName(file: ProvFileKey): string {
        return `${NS_PREFIX}:file-${fileDigest(file)}`;
    }

    /**
     * The digest that keys a command group — a digest over the group's per-output `(path, hash)`
     * digests, SORTED and joined with `|`. It suffixes both the command-activity QName and every
     * command-relation id, so re-emission of the same group lands on the same identifiers.
     */
    function commandGroupDigest(outputs: ProvFileKey[]): string {
        return digest(outputs.map(fileDigest).sort().join("|"));
    }

    /**
     * The command-activity QName — `inflexa:cmd-{runId}-{stepId}-{digest(sorted output (path,hash) pairs)}`.
     *
     * The group is keyed by its OUTPUT SET, deliberately NOT by the producer's object identity or
     * its observation timestamp. A durable workflow re-execution rebuilds the collector and mints
     * fresh producer objects with fresh timestamps, so neither is replay-stable; the surviving
     * output set IS, because the upstream collector is last-write-wins per output path. Rejected
     * keying on `(command, args)`: the same command line can run twice in one step with different
     * surviving outputs.
     */
    function commandQName(step: ProvStepRef, outputs: ProvFileKey[]): string {
        return `${NS_PREFIX}:cmd-${step.runId}-${step.stepId}-${commandGroupDigest(outputs)}`;
    }

    /**
     * The occurrence time to stamp into an execution activity's `startTime`/`endTime` slot: the
     * wall clock the first time, but `undefined` once that slot is already populated under this
     * QName.
     *
     * tsprov's `unified()` THROWS when it merges two same-QName activities that set the same
     * single-valued formal time attribute to *different* values. A durable runtime re-executes the
     * workflow body on recovery, so each execution builder can be invoked twice for one logical
     * event with a *fresh* observer clock; a naive re-stamp would therefore crash the flush's
     * `unified()`. Omitting the already-recorded time keeps re-emission's record mergeable (the
     * surviving activity retains the first-recorded time).
     */
    function occurrenceTime(doc: ProvDocument, activityQn: string, slot: "prov:startTime" | "prov:endTime", now: string): string | undefined {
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
    function appendRunStarted(doc: ProvDocument, analysisId: string, actor: ProvActor, run: ProvRunRef, seen?: ProvSeenTracker): void {
        const { analysisQn, agentQn } = recordPreamble(doc, analysisId, actor);
        const rQn = runQName(run.runId);
        // Formal start time is the ISO of the host-observed `startedAtMs`, NOT the append-time
        // wall clock — so the recorded boundary is the true workflow start even when the
        // flush-surviving observation is a later recovery boot. `occurrenceTime` (and `seen` in
        // delta mode) stays as defense in depth: the payload ms is replay-identical, so it no-ops
        // here and only guards a hypothetical upstream writer defect.
        const startTime = new Date(run.startedAtMs).toISOString();
        const resolvedStart = seen?.state.runStartTimes.has(rQn) ? undefined : occurrenceTime(doc, rQn, "prov:startTime", startTime);
        if (resolvedStart !== undefined && seen !== undefined) {
            seen.delta.runStart = rQn;
        }
        doc.activity(rQn, resolvedStart, undefined, {
            "prov:type": "inflexa:Run",
            "inflexa:runId": run.runId,
            "inflexa:planSummary": run.planSummary || undefined,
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
    function appendPlanApproved(doc: ProvDocument, analysisId: string, actor: ProvActor, approval: ProvPlanApprovalRef, seen?: ProvSeenTracker): void {
        const edgeId = `${NS_PREFIX}:informed-approval-${approval.runId}`;
        if (seen?.state.planApprovals.has(approval.runId) || doc.getRecord(edgeId).length > 0) {
            return;
        }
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
        doc.wasInformedBy(runQName(approval.runId), actionQn, edgeId);
        if (seen !== undefined) {
            seen.delta.planApproval = approval.runId;
        }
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
    function appendRunCompleted(doc: ProvDocument, _analysisId: string, _actor: ProvActor, outcome: ProvRunOutcome): void {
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
     * model agent (the step is model-driven; recording which model reasoned about it is the point
     * of the model agent). The step is an activity (not an entity) so a file's `wasGeneratedBy`
     * can validly reference it.
     */
    function appendStepCompleted(doc: ProvDocument, analysisId: string, actor: ProvActor, outcome: ProvStepOutcome, model: ProvModelId): void {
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
        });
        doc.wasInformedBy(sQn, rQn, `${NS_PREFIX}:informed-${outcome.runId}-${outcome.stepId}`);
        const assocIdBase = `${NS_PREFIX}:assoc-step-${outcome.runId}-${outcome.stepId}`;
        doc.wasAssociatedWith(sQn, agentQn, undefined, `${assocIdBase}-${agentDigest(agentQn)}`);
        appendModelAgent(doc, model, agentQn, sQn, assocIdBase);
    }

    /**
     * Append a command execution's records — the finer-grained lineage the step level cannot
     * express: a command activity, `wasInformedBy` its step, `wasAssociatedWith` the actor's agent
     * AND the model agent, a `used` edge per command-scoped input (including the script when it
     * resolves), and — the load-bearing move — `wasGeneratedBy(output, command)` per output. The
     * command is the GENERATION AUTHORITY for its outputs: it writes each `gen-{fileDigest}` edge
     * under the SAME id `appendFileWritten` would have used for the step-level edge, so a produced
     * file ends up with exactly ONE generation record — this activity's.
     */
    function appendCommandExecuted(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        step: ProvStepRef,
        command: ProvCommandRef,
        model: ProvModelId,
    ): void {
        const { agentQn } = recordPreamble(doc, analysisId, actor);
        const sQn = stepQName(step);
        const groupDigest = commandGroupDigest(command.outputs);
        const cmdQn = commandQName(step, command.outputs);

        // The command's script: the ref carries only `scriptPath`, no hash, so recover the hash by
        // matching the path against a `(path,hash)` pair we already hold — the group's own outputs
        // or its inputs. A path matching NEITHER has no `(path, hash)` key, so it can seed no
        // entity and no `used` edge — a hash-less entity would corrupt the shared QName space. But
        // dropping it silently erases that an attribution existed and was lost, so the unresolvable
        // path rides the activity as `inflexa:unresolvedScript`: deterministic from the payload,
        // metadata about the activity, not a node.
        const scriptKey =
            command.scriptPath !== undefined
                ? (command.outputs.find((o) => o.path === command.scriptPath) ?? command.inputs.find((i) => i.path === command.scriptPath))
                : undefined;
        const unresolvedScript = command.scriptPath !== undefined && scriptKey === undefined ? command.scriptPath : undefined;

        // Args are joined into one string. No formal start/end time — the only timestamp at this
        // seam is replay-unstable.
        doc.activity(cmdQn, undefined, undefined, {
            "prov:type": "inflexa:Command",
            "inflexa:command": command.command,
            "inflexa:args": command.args !== undefined && command.args.length > 0 ? command.args.join(" ") : undefined,
            "inflexa:exitCode": command.exitCode,
            "inflexa:durationMs": command.durationMs,
            "inflexa:unresolvedScript": unresolvedScript,
        });
        doc.wasInformedBy(cmdQn, sQn, `${NS_PREFIX}:informed-cmd-${step.runId}-${step.stepId}-${groupDigest}`);
        const assocIdBase = `${NS_PREFIX}:assoc-cmd-${step.runId}-${step.stepId}-${groupDigest}`;
        doc.wasAssociatedWith(cmdQn, agentQn, undefined, `${assocIdBase}-${agentDigest(agentQn)}`);
        appendModelAgent(doc, model, agentQn, cmdQn, assocIdBase);

        // Generation authority for each output — SAME `gen-{fileDigest}` id the step-level edge
        // uses, so a file entity can never accrue two generation records (a host's
        // produced-vs-leaf partition is exclusive; this is the produced side).
        for (const output of command.outputs) {
            doc.wasGeneratedBy(fileQName(output), cmdQn, undefined, `${NS_PREFIX}:gen-${fileDigest(output)}`);
        }

        // Every command-scoped `used` id is keyed on (command group + the read entity's
        // `(path,hash)` digest) — when the script resolves to an entity already among these
        // inputs, its `used` edge gets the SAME id and merges: the command reads one entity once.
        const usedId = (key: ProvFileKey): string => `${NS_PREFIX}:used-cmd-${step.runId}-${step.stepId}-${groupDigest}-${fileDigest(key)}`;
        for (const input of command.inputs) {
            doc.used(cmdQn, fileQName(input), undefined, usedId(input));
        }
        if (scriptKey) doc.used(cmdQn, fileQName(scriptKey), undefined, usedId(scriptKey));
    }

    /**
     * The digest that keys a call activity and every call-relation id — the QName is
     * `inflexa:call-{callDigest}`. An invocation id is replay-stable but unique per agent loop
     * only, so the digest mixes in a scope disambiguator: the `(runId, stepId)` key when the write
     * is step-scoped, else the thread (empty when the host scoped none).
     */
    function callDigest(call: ProvCallRef, step: ProvStepRef | undefined): string {
        return digest(step !== undefined ? `${step.runId}|${step.stepId}|${call.invocationId}` : `${call.threadId ?? ""}|${call.invocationId}`);
    }

    /**
     * Append the file-write records: a file entity, attributed to the actor's agent, and
     * `wasDerivedFrom` the analysis entity — the coarse lineage edge. The generation edge depends
     * on the arm, always under the shared `gen-{fileDigest}` id, so exactly ONE generation edge
     * exists per file entity regardless of which authority wrote it:
     *
     * - `"command"`: NO edge here — a produced file's generation comes exclusively from
     *   {@link appendCommandExecuted}, under the same id.
     * - `"step"`: `wasGeneratedBy(file, step)` — a LEAF file (no producing command activity) whose
     *   best available attestation is "the step produced it somehow".
     * - `"call"`: a deterministic `inflexa:FileToolWrite` call activity ({@link callQName}) that
     *   generates the file — declared before the entity (declaration-before-reference, like
     *   {@link appendCommandExecuted}), `wasInformedBy` its step when one scopes the write,
     *   associated with the actor's agent AND the model agent (this is the only arm that reads
     *   `model`), and carrying no formal time: the only timestamp at this seam is replay-unstable.
     *   The relation ids key on the call digest, so a durable re-emission dedupes.
     */
    function appendFileWritten(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        file: ProvFileRef,
        generation: "command" | "step" | "call",
        model: ProvModelId,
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
            const cDigest = callDigest(call, step);
            const cQn = `${NS_PREFIX}:call-${cDigest}`;
            doc.activity(cQn, undefined, undefined, {
                "prov:type": "inflexa:FileToolWrite",
                "inflexa:tool": call.tool,
                "inflexa:invocationId": call.invocationId,
                "inflexa:threadId": call.threadId,
                ...templateAttributes(call.template),
            });
            if (step !== undefined) doc.wasInformedBy(cQn, stepQName(step), `${NS_PREFIX}:informed-call-${cDigest}`);
            const assocIdBase = `${NS_PREFIX}:assoc-call-${cDigest}`;
            doc.wasAssociatedWith(cQn, agentQn, undefined, `${assocIdBase}-${agentDigest(agentQn)}`);
            appendModelAgent(doc, model, agentQn, cQn, assocIdBase);
            generatorQn = cQn;
        } else if (generation === "step") {
            if (step === undefined) throw new Error('file_written with generation "step" requires a step ref');
            generatorQn = stepQName(step);
        }

        doc.entity(fQn, {
            "prov:type": "inflexa:File",
            "inflexa:path": file.path,
            "inflexa:hash": file.hash,
            "inflexa:size": file.size,
            "inflexa:producer": file.producer,
        });
        if (generatorQn !== undefined) doc.wasGeneratedBy(fQn, generatorQn, undefined, `${NS_PREFIX}:gen-${suffix}`);
        doc.wasAttributedTo(fQn, agentQn, `${NS_PREFIX}:attr-${suffix}-${agentDigest(agentQn)}`);
        doc.wasDerivedFrom(fQn, analysisQn, undefined, undefined, undefined, `${NS_PREFIX}:deriv-${suffix}`);
    }

    /**
     * Append the records of one script run: a deterministic `inflexa:ScriptRun` activity
     * (`inflexa:script-{scriptDigest}`), associated with the actor's agent and the model agent, with no
     * formal time; the script entity, `used` by the activity; a `used` edge for each file the script
     * read; and for each file it wrote, the file entity and its one generation edge under the shared
     * `gen-{fileDigest}` id. The digest keys on the thread and the invocation id, as a session call
     * does, thus a durable re-emission dedupes.
     */
    function appendScriptRun(doc: ProvDocument, analysisId: string, actor: ProvActor, run: ProvScriptRunRef, model: ProvModelId): void {
        const { analysisQn, agentQn } = recordPreamble(doc, analysisId, actor);
        const sDigest = digest(`${run.threadId ?? ""}|${run.invocationId}`);
        const sQn = `${NS_PREFIX}:script-${sDigest}`;
        doc.activity(sQn, undefined, undefined, {
            "prov:type": "inflexa:ScriptRun",
            "inflexa:invocationId": run.invocationId,
            "inflexa:threadId": run.threadId,
            "inflexa:tool": run.tools.length > 0 ? [...run.tools] : undefined,
            "inflexa:ok": run.ok,
        });
        const assocIdBase = `${NS_PREFIX}:assoc-script-${sDigest}`;
        doc.wasAssociatedWith(sQn, agentQn, undefined, `${assocIdBase}-${agentDigest(agentQn)}`);
        appendModelAgent(doc, model, agentQn, sQn, assocIdBase);

        const usedId = (key: ProvFileKey): string => `${NS_PREFIX}:used-script-${sDigest}-${fileDigest(key)}`;
        if (run.script !== undefined) {
            const scriptQn = fileQName(run.script);
            const suffix = fileDigest(run.script);
            doc.entity(scriptQn, {
                "prov:type": "inflexa:File",
                "inflexa:path": run.script.path,
                "inflexa:hash": run.script.hash,
                "inflexa:size": run.script.size,
                "inflexa:producer": "file_tool",
            });
            doc.wasAttributedTo(scriptQn, agentQn, `${NS_PREFIX}:attr-${suffix}-${agentDigest(agentQn)}`);
            doc.wasDerivedFrom(scriptQn, analysisQn, undefined, undefined, undefined, `${NS_PREFIX}:deriv-${suffix}`);
            doc.used(sQn, scriptQn, undefined, usedId(run.script));
        }
        for (const read of run.reads) {
            doc.used(sQn, fileQName(read), undefined, usedId(read));
        }
        for (const write of run.writes) {
            const fQn = fileQName(write);
            const suffix = fileDigest(write);
            doc.entity(fQn, {
                "prov:type": "inflexa:File",
                "inflexa:path": write.path,
                "inflexa:hash": write.hash,
                "inflexa:size": write.size,
                "inflexa:producer": "script",
            });
            doc.wasGeneratedBy(fQn, sQn, undefined, `${NS_PREFIX}:gen-${suffix}`);
            doc.wasAttributedTo(fQn, agentQn, `${NS_PREFIX}:attr-${suffix}-${agentDigest(agentQn)}`);
            doc.wasDerivedFrom(fQn, analysisQn, undefined, undefined, undefined, `${NS_PREFIX}:deriv-${suffix}`);
        }
    }

    /**
     * Append the records of one clone: a deterministic `inflexa:CloneRepository` activity
     * (`inflexa:clone-{cloneDigest}`), associated with the actor's agent and the model agent, with no formal time; the
     * commit entity, `used` by the activity; and for each copied file, the file entity, its one generation edge under
     * the shared `gen-{fileDigest}` id, and its derivation from the commit. The digest keys on the thread and the
     * invocation id, as a script run does, thus a durable re-emission dedupes.
     */
    function appendRepositoryCloned(doc: ProvDocument, analysisId: string, actor: ProvActor, clone: ProvRepositoryCloneRef, model: ProvModelId): void {
        const { analysisQn, agentQn } = recordPreamble(doc, analysisId, actor);
        const cDigest = digest(`${clone.threadId ?? ""}|${clone.invocationId}`);
        const cQn = `${NS_PREFIX}:clone-${cDigest}`;
        doc.activity(cQn, undefined, undefined, {
            "prov:type": "inflexa:CloneRepository",
            "inflexa:invocationId": clone.invocationId,
            "inflexa:threadId": clone.threadId,
            "inflexa:directory": clone.directory,
        });
        const assocIdBase = `${NS_PREFIX}:assoc-clone-${cDigest}`;
        doc.wasAssociatedWith(cQn, agentQn, undefined, `${assocIdBase}-${agentDigest(agentQn)}`);
        appendModelAgent(doc, model, agentQn, cQn, assocIdBase);

        const commitDigest = digest(`${clone.host}|${clone.repository}|${clone.commit}`);
        const commitQn = `${NS_PREFIX}:commit-${commitDigest}`;
        doc.entity(commitQn, {
            "prov:type": "inflexa:RepositoryCommit",
            "inflexa:host": clone.host,
            "inflexa:repository": clone.repository,
            "inflexa:commit": clone.commit,
        });
        doc.used(cQn, commitQn, undefined, `${NS_PREFIX}:used-clone-${cDigest}-${commitDigest}`);
        for (const file of clone.files) {
            const fQn = fileQName(file);
            const suffix = fileDigest(file);
            doc.entity(fQn, {
                "prov:type": "inflexa:File",
                "inflexa:path": file.path,
                "inflexa:hash": file.hash,
                "inflexa:size": file.size,
                "inflexa:producer": "clone",
            });
            doc.wasGeneratedBy(fQn, cQn, undefined, `${NS_PREFIX}:gen-${suffix}`);
            doc.wasAttributedTo(fQn, agentQn, `${NS_PREFIX}:attr-${suffix}-${agentDigest(agentQn)}`);
            doc.wasDerivedFrom(fQn, commitQn, undefined, undefined, undefined, `${NS_PREFIX}:deriv-commit-${suffix}`);
            doc.wasDerivedFrom(fQn, analysisQn, undefined, undefined, undefined, `${NS_PREFIX}:deriv-${suffix}`);
        }
    }

    /**
     * Append the input-read records: an entity for the file the step consumed, `used` by the
     * reading step activity. The entity is keyed in the SAME `(path, hash)` space as outputs (via
     * {@link fileQName}), which is the load-bearing choice — a `source: "artifact"` read of
     * `runs/{priorRun}/{step}/output/x.csv` resolves to the very QName that file's write generated,
     * so `unified()` merges the two and the cross-run derivation chain falls out with no extra
     * modeling. A `source: "input"` or cross-analysis read has no `wasGeneratedBy` in this document
     * — valid PROV (an entity may exist without a recorded generation).
     */
    function appendInputUsed(doc: ProvDocument, analysisId: string, actor: ProvActor, step: ProvStepRef, input: ProvUsedInputRef): void {
        // Called for its agent-declaration side effect only (the `used` edge and the input entity
        // carry no agent) — so the responsible agent is present even if this input read is the
        // first execution record recorded.
        recordPreamble(doc, analysisId, actor);
        const sQn = stepQName(step);
        const eQn = fileQName(input);
        doc.entity(eQn, {
            "inflexa:path": input.path,
            "inflexa:hash": input.hash,
            "inflexa:source": input.source,
            "inflexa:fileId": input.fileId,
            "inflexa:analysisId": input.analysisId,
        });
        doc.used(sQn, eQn, undefined, `${NS_PREFIX}:used-input-${step.runId}-${step.stepId}-${fileDigest(input)}`);
    }

    // The session and report family: the session start plus the eight acts on a report document.
    // Each act keeps the LIFECYCLE shape — one freshly minted action activity per act, stamped at
    // the model clock — because a host emits these from a live bus, one time, never from a durable
    // replay. Thus a deterministic execution-style QName would buy nothing.

    /** The attribute bag a report act stamps on its action activity — the plain-record form of tsprov's attributes. */
    type ReportActAttributes = Record<string, string | number | boolean | readonly string[] | undefined>;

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
    function appendReportEntity(doc: ProvDocument, threadId: string, parentThreadId?: string, seen?: ProvSeenTracker): string {
        const qn = reportQName(threadId);
        doc.entity(qn, {
            "prov:type": "inflexa:Report",
            "inflexa:threadId": threadId,
            "inflexa:parentThreadId": parentThreadId,
        });
        if (seen !== undefined) seen.delta.report = qn;
        return qn;
    }

    /**
     * The preamble every report act shares: mint the typed action activity, stamp the data of the
     * act onto it, and record the model that drove it.
     *
     * The attributes land in a SECOND declaration of the freshly minted activity, because
     * `appendLifecycleAction` owns the first one. They carry no formal time: both time slots are
     * stamped already, and a second stamp is a merge hazard for no gain.
     */
    function appendReportAction(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        model: ProvModelId,
        activityType: string,
        attributes: ReportActAttributes,
    ): ReportAction {
        const { actionQn, agentQn, time } = appendLifecycleAction(doc, analysisId, actor, activityType);
        doc.activity(actionQn, undefined, undefined, attributes);
        appendActionModelAgent(doc, model, agentQn, actionQn);
        return { actionQn, agentQn, time };
    }

    /**
     * Land one act on the report document it operated on: the action, the report entity of the
     * thread (minted here when it is unseen), and the `used` edge between them. Every act names its
     * thread as an attribute too, thus a reader that walks attributes and a reader that walks edges
     * both find it.
     */
    function appendReportAct(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        model: ProvModelId,
        activityType: string,
        threadId: string,
        attributes: ReportActAttributes,
        seen?: ProvSeenTracker,
    ): ReportAction {
        const action = appendReportAction(doc, analysisId, actor, model, activityType, { "inflexa:threadId": threadId, ...attributes });
        doc.used(action.actionQn, appendReportEntity(doc, threadId, undefined, seen), action.time);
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
    function appendSessionCreated(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        session: ProvSessionRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void {
        const { threadId, kind, parentThreadId } = session;
        const action = appendReportAction(doc, analysisId, actor, model, "inflexa:CreateSession", {
            "inflexa:threadId": threadId,
            "inflexa:sessionKind": kind,
            "inflexa:parentThreadId": parentThreadId,
        });
        if (kind !== "report") return;
        // The generation edge and the attribution are anonymous, and the generation lands on a fresh
        // action id, thus `unified()` — which dedups by identifier alone — cannot collapse a second
        // copy. Write the pair only on the first declaration of the entity, so a re-emitted session
        // start adds no duplicate. Read the record count (and `seen` in delta mode) BEFORE the declaration below.
        const rQn = reportQName(threadId);
        const firstDeclaration = !(seen?.state.reports.has(rQn) ?? false) && doc.getRecord(rQn).length === 0;
        const reportQn = appendReportEntity(doc, threadId, parentThreadId, seen);
        if (!firstDeclaration) return;
        doc.wasGeneratedBy(reportQn, action.actionQn, action.time);
        doc.wasAttributedTo(reportQn, action.agentQn);
    }

    /** Append the records of one block act. The four acts share one payload, thus they differ only in the activity type they name. */
    function appendReportBlockAct(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        block: ProvReportBlockRef,
        model: ProvModelId,
        activityType: string,
        seen?: ProvSeenTracker,
    ): void {
        appendReportAct(
            doc,
            analysisId,
            actor,
            model,
            activityType,
            block.threadId,
            {
                "inflexa:blockId": block.blockId,
                "inflexa:blockKind": block.blockKind,
            },
            seen,
        );
    }

    /** Append the records of an added block. */
    function appendReportBlockAdded(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        block: ProvReportBlockRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void {
        appendReportBlockAct(doc, analysisId, actor, block, model, "inflexa:AddReportBlock", seen);
    }

    /** Append the records of a changed block. */
    function appendReportBlockChanged(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        block: ProvReportBlockRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void {
        appendReportBlockAct(doc, analysisId, actor, block, model, "inflexa:ChangeReportBlock", seen);
    }

    /** Append the records of a removed block. */
    function appendReportBlockRemoved(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        block: ProvReportBlockRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void {
        appendReportBlockAct(doc, analysisId, actor, block, model, "inflexa:RemoveReportBlock", seen);
    }

    /** Append the records of a moved block. */
    function appendReportBlockMoved(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        block: ProvReportBlockRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void {
        appendReportBlockAct(doc, analysisId, actor, block, model, "inflexa:MoveReportBlock", seen);
    }

    /** Append the records of a title set on a report document. */
    function appendReportTitleSet(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        title: ProvReportTitleRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void {
        appendReportAct(doc, analysisId, actor, model, "inflexa:SetReportTitle", title.threadId, { "inflexa:title": title.title }, seen);
    }

    /** Append the records of a derivation a report session ran: the output, the script, and the sources it read. */
    function appendReportDerivationRun(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        derivation: ProvReportDerivationRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void {
        appendReportAct(
            doc,
            analysisId,
            actor,
            model,
            "inflexa:RunReportDerivation",
            derivation.threadId,
            {
                "inflexa:outputPath": derivation.outputPath,
                "inflexa:outputHash": derivation.outputHash,
                "inflexa:scriptHash": derivation.scriptHash,
                // Each source rides as one `path|hash` value of a repeated attribute. Parallel path and
                // hash attributes would read the same but lose WHICH hash belongs to which path, and a
                // verifier wants that pairing to mount the evidence again.
                "inflexa:source": derivation.sources.length > 0 ? derivation.sources.map((s) => `${s.path}|${s.hash}`) : undefined,
            },
            seen,
        );
    }

    /** Append the records of a rendered preview: the page and the draft document it came from. */
    function appendReportPreviewed(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        preview: ProvReportPreviewRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void {
        appendReportAct(
            doc,
            analysisId,
            actor,
            model,
            "inflexa:PreviewReport",
            preview.threadId,
            {
                "inflexa:pagePath": preview.pagePath,
                "inflexa:documentHash": preview.documentHash,
            },
            seen,
        );
    }

    /** Append the records of a recorded version: the act, the version entity, and its specialization of the report. */
    function appendReportVersionRecorded(
        doc: ProvDocument,
        analysisId: string,
        actor: ProvActor,
        version: ProvReportVersionRef,
        model: ProvModelId,
        seen?: ProvSeenTracker,
    ): void {
        const action = appendReportAct(
            doc,
            analysisId,
            actor,
            model,
            "inflexa:RecordReportVersion",
            version.threadId,
            {
                "inflexa:versionId": version.versionId,
                "inflexa:replaced": version.replaced,
            },
            seen,
        );
        const versionQn = reportVersionQName(version.versionId);
        // tsprov gives `specializationOf` no identifier, and the generation edge lands on a fresh
        // action id, thus `unified()` cannot collapse a second copy of either. The first-declaration
        // guard is the dedup. Read the record count (and `seen` in delta mode) BEFORE the declaration below.
        const firstDeclaration = !(seen?.state.reportVersions.has(versionQn) ?? false) && doc.getRecord(versionQn).length === 0;
        doc.entity(versionQn, {
            "prov:type": "inflexa:ReportVersion",
            "inflexa:versionId": version.versionId,
            "inflexa:threadId": version.threadId,
        });
        if (seen !== undefined) seen.delta.reportVersion = versionQn;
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
        inputQName,
        runQName,
        stepQName,
        fileQName,
        commandQName,
        modelAgentQName,
        emptyDocument,
        freshDocument,
        loadDocument,
        appendLifecycleAction,
        appendCreation,
        appendInputAdded,
        appendInputRemoved,
        appendRunStarted,
        appendRunCompleted,
        appendPlanApproved,
        appendStepCompleted,
        appendCommandExecuted,
        appendFileWritten,
        appendInputUsed,
        appendScriptRun,
        appendRepositoryCloned,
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
