import "../../src/extensions/json.ext.ts";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { describeCause } from "../../src/lib/cause.ts";
import { isAsciiDigits } from "../../src/lib/text.ts";

const ProvTypedLiteralSchema = z.strictObject({
    $: z.union([z.string(), z.number(), z.boolean()]),
    type: z.string(),
});

const ProvScalarSchema = z.union([z.string(), z.number(), z.boolean(), ProvTypedLiteralSchema]);
const ProvAttrValueSchema = z.union([ProvScalarSchema, z.array(ProvScalarSchema)]);
const ProvRecordSchema = z.record(z.string(), ProvAttrValueSchema);
const ProvPrefixSchema = z.record(z.string(), z.string());
const ProvSectionSchema = z.record(z.string(), ProvRecordSchema);
const ProvDocumentSchema = z.object({ prefix: ProvPrefixSchema }).catchall(ProvSectionSchema);

type ProvTypedLiteral = z.infer<typeof ProvTypedLiteralSchema>;
type ProvScalar = z.infer<typeof ProvScalarSchema>;
type ProvAttrValue = z.infer<typeof ProvAttrValueSchema>;
type ProvRecord = z.infer<typeof ProvRecordSchema>;

/** One permitted normalization rule from `prov-kernel/SPEC.md` disclosed in suite reports. */
export type PermittedProvDifference = {
    /** Short label for the normalized class. */
    readonly name: string;
    /** Exact scope and validation rule applied before normalization. */
    readonly rule: string;
};

/**
 * Exhaustive list of differences permitted by `prov-kernel/SPEC.md` when comparing two runs
 * under identical `analysisId` and `runId`. Every other byte must match.
 */
export const PERMITTED_PROV_DIFFERENCES: readonly PermittedProvDifference[] = [
    {
        name: "Random lifecycle action ids",
        rule: "Declared `inflexa:action-*` activity ids and PROV QName references to them are mapped deterministically by canonical record order after validation; non-QName attributes, empty ids, and undeclared action references are never normalized.",
    },
    {
        name: "UTC formal timestamps on permitted lifecycle, run, and step slots",
        rule: "`prov:startTime`/`prov:endTime` on `inflexa:action-*` and `inflexa:run-*`, `prov:endTime` on `inflexa:step-*`, and `prov:time` on anonymous `_:idN` `wasGeneratedBy`/`used`/`wasInvalidatedBy` relations are validated as `YYYY-MM-DDTHH:MM:SS(.ffffff)?+00:00` (with valid calendar date and non-zero 6-digit fraction) before normalization; formal times on `inflexa:cmd-*`, `inflexa:call-*`, `inflexa:script-*`, `inflexa:clone-*`, or disallowed slots fail validation.",
    },
    {
        name: "Wall-clock run and step durationMs",
        rule: "`inflexa:durationMs` typed `xsd:int` values on `inflexa:run-*` and `inflexa:step-*` activities are validated as non-negative integers before normalization; `inflexa:durationMs` on `inflexa:cmd-*` stays exact.",
    },
    {
        name: "Anonymous blank-node relation ids with multiplicity preserved",
        rule: "`_:idN` ids on anonymous PROV relation records are keyed by their canonical normalized record value plus occurrence index (`#2`, `#3`, ...) so duplicate anonymous records never collapse; non-relation or non-`_:idN` identifiers stay exact.",
    },
];

/** Failure returned when raw PROV-JSON cannot be parsed or fails structural validation. */
export type ProvParseError =
    | { readonly type: "invalid_json"; readonly message: string }
    | { readonly type: "invalid_schema"; readonly message: string };

/** Normalized representation of one PROV-JSON document. */
export type NormalizedProv = {
    /** Canonical minified JSON with sorted sections, sorted record ids, and sorted attribute keys. */
    readonly canonicalJson: string;
    /** Minified JSON preserving the original insertion order of sections and record ids. */
    readonly rawOrderJson: string;
    /** Canonical minified JSON of the sorted `prefix` map. */
    readonly prefixJson: string;
    /** Sorted normalized QNames (`<section>:<id>`). */
    readonly qnames: readonly string[];
    /** Normalized records keyed by `<section>:<id>` for exact diffing. */
    readonly records: ReadonlyMap<string, string>;
    /** Any `prov-kernel/SPEC.md` violations discovered during validation. */
    readonly specViolations: readonly string[];
};

/** One differing record between baseline and recovered canonical PROV documents. */
export type ProvRecordDiff = {
    /** Qualified `<section>:<id>` key (or `"prefix"` for namespace differences). */
    readonly key: string;
    /** Canonical JSON of the baseline record. */
    readonly baseline: string;
    /** Canonical JSON of the candidate record. */
    readonly candidate: string;
};

/** Complete comparison result between a baseline and a recovered PROV document. */
export type ProvComparison = {
    /** True when both documents hold the exact same normalized QName set and have zero spec violations. */
    readonly qnameEqual: boolean;
    /** True when canonical PROV-JSON bytes are identical and both documents have zero spec violations. */
    readonly canonicalBytesEqual: boolean;
    /** True when insertion-order-preserving normalized PROV-JSON bytes are identical and zero spec violations occurred. */
    readonly rawOrderBytesEqual: boolean;
    /** Number of normalized QNames in the baseline document. */
    readonly baselineQNameCount: number;
    /** Number of normalized QNames in the candidate document. */
    readonly candidateQNameCount: number;
    /** QNames present in the baseline but absent from the candidate. */
    readonly missingQNames: readonly string[];
    /** QNames present in the candidate but absent from the baseline. */
    readonly extraQNames: readonly string[];
    /** Records (including `prefix`) present in both documents whose canonical values differ. */
    readonly recordDiffs: readonly ProvRecordDiff[];
    /** Any `prov-kernel/SPEC.md` validation errors on baseline or candidate. */
    readonly specViolations: readonly string[];
};

const FORMAL_TIME_KEYS = new Set(["prov:startTime", "prov:endTime", "prov:time"]);
const TIMED_ANON_SECTIONS = new Set(["wasGeneratedBy", "used", "wasInvalidatedBy"]);
const RELATION_SECTIONS = new Set([
    "wasGeneratedBy",
    "used",
    "wasInformedBy",
    "wasStartedBy",
    "wasEndedBy",
    "wasInvalidatedBy",
    "wasDerivedFrom",
    "wasAttributedTo",
    "wasAssociatedWith",
    "actedOnBehalfOf",
    "specializationOf",
    "alternateOf",
    "hadMember",
]);
const QNAME_REF_KEYS = new Set([
    "prov:activity",
    "prov:informant",
    "prov:informed",
    "prov:entity",
    "prov:agent",
    "prov:delegate",
    "prov:responsible",
    "prov:generatedEntity",
    "prov:usedEntity",
    "prov:specificEntity",
    "prov:generalEntity",
    "prov:starter",
    "prov:ender",
    "prov:trigger",
    "prov:plan",
]);

function compareAscii(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function isValidBlankRelationId(section: string, id: string): boolean {
    return RELATION_SECTIONS.has(section) && id.startsWith("_:id") && isAsciiDigits(id.slice(4));
}

/**
 * Validate a UTC `+00:00` ISO-8601 timestamp per `prov-kernel/SPEC.md`:
 * exact calendar date, `YYYY-MM-DDTHH:MM:SS+00:00` when fractional seconds are zero,
 * or `YYYY-MM-DDTHH:MM:SS.ffffff+00:00` with exactly 6 non-zero digits.
 */
export function isValidProvTimestamp(value: string): boolean {
    if (!value.endsWith("+00:00")) return false;
    const body = value.slice(0, -6);
    if (body.length !== 19 && body.length !== 26) return false;
    if (body[4] !== "-" || body[7] !== "-" || body[10] !== "T" || body[13] !== ":" || body[16] !== ":") return false;
    const yearStr = body.slice(0, 4);
    const monthStr = body.slice(5, 7);
    const dayStr = body.slice(8, 10);
    const hourStr = body.slice(11, 13);
    const minStr = body.slice(14, 16);
    const secStr = body.slice(17, 19);
    if (
        !isAsciiDigits(yearStr) ||
        !isAsciiDigits(monthStr) ||
        !isAsciiDigits(dayStr) ||
        !isAsciiDigits(hourStr) ||
        !isAsciiDigits(minStr) ||
        !isAsciiDigits(secStr)
    ) {
        return false;
    }
    if (body.length === 26) {
        if (body[19] !== ".") return false;
        const frac = body.slice(20);
        if (frac.length !== 6 || !isAsciiDigits(frac) || frac === "000000") return false;
    }
    const year = Number(yearStr);
    const month = Number(monthStr);
    const day = Number(dayStr);
    const hour = Number(hourStr);
    const min = Number(minStr);
    const sec = Number(secStr);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) return false;
    // Reject impossible calendar dates (e.g. Feb 30) that `Date.parse` would silently roll over.
    const check = new Date(Date.UTC(year, month - 1, day, hour, min, sec));
    return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function isTypedLiteral(value: ProvScalar): value is ProvTypedLiteral {
    return ProvTypedLiteralSchema.safeParse(value).success;
}

function isNonNegativeIntTypedLiteral(value: ProvAttrValue): boolean {
    if (Array.isArray(value) || !isTypedLiteral(value)) return false;
    if (value.type !== "xsd:int") return false;
    // tsprov 0.6.0 writes `$` as a JSON number, and 0.7.0 writes it as text.
    if (typeof value.$ === "string") return isAsciiDigits(value.$) && (value.$ === "0" || !value.$.startsWith("0"));
    return typeof value.$ === "number" && Number.isInteger(value.$) && value.$ >= 0;
}

function isForbiddenTimeActivity(section: string, id: string): boolean {
    if (section !== "activity") return false;
    return (
        id.startsWith("inflexa:cmd-") ||
        id.startsWith("inflexa:call-") ||
        id.startsWith("inflexa:script-") ||
        id.startsWith("inflexa:clone-")
    );
}

function isPermittedTimeOwner(section: string, id: string, key: string): boolean {
    if (section === "activity") {
        if (id.startsWith("inflexa:action-") || id.startsWith("inflexa:run-")) {
            return key === "prov:startTime" || key === "prov:endTime";
        }
        if (id.startsWith("inflexa:step-")) {
            return key === "prov:endTime";
        }
        return false;
    }
    return TIMED_ANON_SECTIONS.has(section) && isValidBlankRelationId(section, id) && key === "prov:time";
}

function isPermittedDurationOwner(section: string, id: string): boolean {
    return section === "activity" && (id.startsWith("inflexa:run-") || id.startsWith("inflexa:step-"));
}

function parseProvDocument(rawJson: string): Result<{ prefix: Record<string, string>; sections: [string, Record<string, ProvRecord>][] }, ProvParseError> {
    const parsed = JSON.parseResult(rawJson, ProvDocumentSchema);
    if (parsed.isErr()) {
        return parsed.error.type === "malformed"
            ? err({ type: "invalid_json", message: describeCause(parsed.error.cause) })
            : err({ type: "invalid_schema", message: parsed.error.error.message });
    }

    const { prefix, ...rest } = parsed.value;
    const sections: [string, Record<string, ProvRecord>][] = [];
    for (const [section, value] of Object.entries(rest)) {
        sections.push([section, value]);
    }
    return ok({ prefix, sections });
}

function normalizeScalar(
    scalar: ProvScalar,
    section: string,
    id: string,
    key: string,
    resolveActionId: (rawId: string, context: string) => string,
    violations: string[],
): ProvScalar {
    if (FORMAL_TIME_KEYS.has(key)) {
        if (isForbiddenTimeActivity(section, id)) {
            violations.push(`forbidden formal time \`${key}\` on ${section}:${id}`);
            return scalar;
        }
        if (!isPermittedTimeOwner(section, id, key)) {
            violations.push(`unexpected formal time \`${key}\` on ${section}:${id}`);
            return scalar;
        }
        if (typeof scalar !== "string" || !isValidProvTimestamp(scalar)) {
            const rendered = typeof scalar === "string" ? scalar : JSON.stringify(scalar);
            violations.push(`invalid PROV timestamp \`${rendered}\` on ${section}:${id}.${key}`);
            return scalar;
        }
        return "<TIME>";
    }
    if (QNAME_REF_KEYS.has(key)) {
        if (typeof scalar === "string" && scalar.startsWith("inflexa:action-")) {
            return resolveActionId(scalar, `${section}:${id}.${key}`);
        }
        if (isTypedLiteral(scalar) && scalar.type === "prov:QUALIFIED_NAME" && typeof scalar.$ === "string" && scalar.$.startsWith("inflexa:action-")) {
            return { $: resolveActionId(scalar.$, `${section}:${id}.${key}`), type: scalar.type };
        }
    }
    return scalar;
}

/**
 * Parse, validate against `prov-kernel/SPEC.md` rules, and normalize a PROV-JSON string.
 * Only the rules in {@link PERMITTED_PROV_DIFFERENCES} are normalized.
 */
export function normalizeProvDocument(rawJson: string): Result<NormalizedProv, ProvParseError> {
    const parsed = parseProvDocument(rawJson);
    if (parsed.isErr()) return err(parsed.error);

    const { prefix, sections } = parsed.value;
    const violations: string[] = [];

    // First pass: assign deterministic placeholder ids to declared `inflexa:action-*` activities by
    // sorting their normalized non-time payload so insertion-order shifts never scramble ids.
    const actionMap = new Map<string, string>();
    const activitySection = sections.find(([name]) => name === "activity")?.[1];
    if (activitySection !== undefined) {
        const actions: { rawId: string; fingerprint: string }[] = [];
        for (const [id, rec] of Object.entries(activitySection)) {
            if (!id.startsWith("inflexa:action-")) continue;
            const suffix = id.slice("inflexa:action-".length);
            if (suffix.length === 0) {
                violations.push(`empty lifecycle action id \`${id}\``);
                continue;
            }
            const stableFields: Record<string, unknown> = {};
            for (const k of Object.keys(rec).sort(compareAscii)) {
                if (FORMAL_TIME_KEYS.has(k)) continue;
                stableFields[k] = rec[k];
            }
            actions.push({ rawId: id, fingerprint: JSON.stringify(stableFields) });
        }
        actions.sort((a, b) => compareAscii(a.fingerprint, b.fingerprint));
        for (let index = 0; index < actions.length; index++) {
            const entry = actions[index];
            if (entry !== undefined) {
                actionMap.set(entry.rawId, `inflexa:action-<N${index + 1}>`);
            }
        }
    }

    const resolveActionId = (rawId: string, context: string): string => {
        const mapped = actionMap.get(rawId);
        if (mapped !== undefined) return mapped;
        violations.push(`undeclared lifecycle action id \`${rawId}\` on ${context}`);
        return rawId;
    };

    const sortedPrefix: Record<string, string> = {};
    for (const k of Object.keys(prefix).sort(compareAscii)) {
        const v = prefix[k];
        if (v !== undefined) sortedPrefix[k] = v;
    }
    const prefixJson = JSON.stringify(sortedPrefix);

    const rawOrderDoc: Record<string, Record<string, unknown>> = { prefix };
    const canonicalSections = new Map<string, Record<string, unknown>>();
    const records = new Map<string, string>();
    const qnames: string[] = [];

    for (const [section, entries] of sections) {
        const normEntries: [string, Record<string, ProvAttrValue>][] = [];
        const blankCounts = new Map<string, number>();

        for (const [rawId, rec] of Object.entries(entries)) {
            const normRec: Record<string, ProvAttrValue> = {};
            for (const k of Object.keys(rec).sort(compareAscii)) {
                const val = rec[k];
                if (val === undefined) continue;
                if (k === "inflexa:durationMs" && isPermittedDurationOwner(section, rawId)) {
                    if (!isNonNegativeIntTypedLiteral(val)) {
                        violations.push(`invalid durationMs typed integer on ${section}:${rawId}`);
                        normRec[k] = val;
                    } else {
                        normRec[k] = { $: "<DURATION>", type: "xsd:int" };
                    }
                    continue;
                }
                if (Array.isArray(val)) {
                    if (FORMAL_TIME_KEYS.has(k)) {
                        violations.push(`array-valued formal time \`${k}\` on ${section}:${rawId}`);
                        normRec[k] = val;
                        continue;
                    }
                    normRec[k] = val.map((item) => normalizeScalar(item, section, rawId, k, resolveActionId, violations));
                } else {
                    normRec[k] = normalizeScalar(val, section, rawId, k, resolveActionId, violations);
                }
            }

            const recordJson = JSON.stringify(normRec);
            let normId: string;
            if (isValidBlankRelationId(section, rawId)) {
                // Preserve per-section multiplicity so duplicate anonymous relations never collapse.
                const baseKey = `_:${recordJson}`;
                const occurrence = (blankCounts.get(baseKey) ?? 0) + 1;
                blankCounts.set(baseKey, occurrence);
                normId = occurrence === 1 ? baseKey : `${baseKey}#${occurrence}`;
            } else if (section === "activity" && rawId.startsWith("inflexa:action-")) {
                normId = actionMap.get(rawId) ?? rawId;
            } else {
                normId = rawId;
            }

            const qualified = `${section}:${normId}`;
            qnames.push(qualified);
            records.set(qualified, recordJson);
            normEntries.push([normId, normRec]);
        }

        const rawSectionObj: Record<string, unknown> = {};
        for (const [id, rec] of normEntries) {
            rawSectionObj[id] = rec;
        }
        rawOrderDoc[section] = rawSectionObj;

        const sortedSectionObj: Record<string, unknown> = {};
        for (const [id, rec] of [...normEntries].sort(([a], [b]) => compareAscii(a, b))) {
            sortedSectionObj[id] = rec;
        }
        canonicalSections.set(section, sortedSectionObj);
    }

    const canonicalDoc: Record<string, unknown> = { prefix: sortedPrefix };
    for (const section of [...canonicalSections.keys()].sort(compareAscii)) {
        canonicalDoc[section] = canonicalSections.get(section);
    }

    return ok({
        canonicalJson: JSON.stringify(canonicalDoc),
        rawOrderJson: JSON.stringify(rawOrderDoc),
        prefixJson,
        qnames: qnames.sort(compareAscii),
        records,
        specViolations: violations,
    });
}

/** Compare a candidate PROV-JSON document against an uninterrupted baseline PROV-JSON document. */
export function compareProvDocuments(baselineRaw: string, candidateRaw: string): Result<ProvComparison, ProvParseError> {
    const baseResult = normalizeProvDocument(baselineRaw);
    if (baseResult.isErr()) return err(baseResult.error);
    const candResult = normalizeProvDocument(candidateRaw);
    if (candResult.isErr()) return err(candResult.error);

    const base = baseResult.value;
    const cand = candResult.value;

    const baseSet = new Set(base.qnames);
    const candSet = new Set(cand.qnames);
    const missingQNames = [...baseSet].filter((q) => !candSet.has(q)).sort(compareAscii);
    const extraQNames = [...candSet].filter((q) => !baseSet.has(q)).sort(compareAscii);

    const recordDiffs: ProvRecordDiff[] = [];
    if (base.prefixJson !== cand.prefixJson) {
        recordDiffs.push({ key: "prefix", baseline: base.prefixJson, candidate: cand.prefixJson });
    }
    for (const [key, baseVal] of base.records.entries()) {
        const candVal = cand.records.get(key);
        if (candVal !== undefined && candVal !== baseVal) {
            recordDiffs.push({ key, baseline: baseVal, candidate: candVal });
        }
    }
    recordDiffs.sort((a, b) => compareAscii(a.key, b.key));

    const specViolations = [
        ...base.specViolations.map((v) => `baseline: ${v}`),
        ...cand.specViolations.map((v) => `candidate: ${v}`),
    ];

    const hasViolations = specViolations.length > 0;
    const qnameEqual = !hasViolations && missingQNames.length === 0 && extraQNames.length === 0;
    const canonicalBytesEqual = !hasViolations && base.canonicalJson === cand.canonicalJson;
    const rawOrderBytesEqual = !hasViolations && base.rawOrderJson === cand.rawOrderJson;

    return ok({
        qnameEqual,
        canonicalBytesEqual,
        rawOrderBytesEqual,
        baselineQNameCount: base.qnames.length,
        candidateQNameCount: cand.qnames.length,
        missingQNames,
        extraQNames,
        recordDiffs,
        specViolations,
    });
}

/**
 * Compute the exact sorted list of QNames missing when a run dies in the uncheckpointed launch window
 * (after `analysis_created` flushed, before `executeAnalysis` wrote any run/step/command/file records).
 */
export function computeExpectedLaunchWindowMissingQNames(baselineQNames: readonly string[], analysisId: string): readonly string[] {
    const analysisEntity = `entity:inflexa:analysis-${analysisId}`;
    const keepInAnalysisCreated = (q: string): boolean =>
        q === analysisEntity ||
        q === "agent:inflexa:agent-anonymous" ||
        q === "activity:inflexa:action-<N1>" ||
        q.startsWith("wasAssociatedWith:_:") ||
        q.startsWith("wasGeneratedBy:_:") ||
        q.startsWith("wasAttributedTo:_:");
    return baselineQNames.filter((q) => !keepInAnalysisCreated(q)).sort(compareAscii);
}

/**
 * Verify that an uninterrupted baseline PROV document satisfies `prov-kernel/SPEC.md` and
 * captures the full multi-step lineage (`analysis`, `run`, `step-a`, `step-b`, file-tool calls,
 * sandbox commands, `a.csv`/`b.csv` outputs, and a cross-step `used` edge from `step-b` to `a.csv`).
 */
export function validateBaselineProv(rawJson: string, analysisId: string, runId: string): Result<NormalizedProv, readonly string[]> {
    const normalized = normalizeProvDocument(rawJson);
    if (normalized.isErr()) {
        return err([`baseline PROV parse failed (${normalized.error.type}): ${normalized.error.message}`]);
    }
    const doc = normalized.value;
    const errors: string[] = [];
    if (doc.specViolations.length > 0) {
        errors.push(`baseline PROV spec violations: ${doc.specViolations.join("; ")}`);
    }

    const qnameSet = new Set(doc.qnames);
    const requiredExact = [
        `entity:inflexa:analysis-${analysisId}`,
        `activity:inflexa:run-${runId}`,
        `activity:inflexa:step-${runId}-step-a`,
        `activity:inflexa:step-${runId}-step-b`,
    ];
    for (const q of requiredExact) {
        if (!qnameSet.has(q)) errors.push(`baseline PROV missing required record ${q}`);
    }

    const hasCall = doc.qnames.some((q) => q.startsWith("activity:inflexa:call-"));
    if (!hasCall) errors.push("baseline PROV missing file-tool call activity (`activity:inflexa:call-*`)");

    const hasStepACmd = doc.qnames.some((q) => q.startsWith(`activity:inflexa:cmd-${runId}-step-a-`));
    if (!hasStepACmd) errors.push(`baseline PROV missing step-a sandbox command (\`activity:inflexa:cmd-${runId}-step-a-*\`)`);

    const hasStepBCmd = doc.qnames.some((q) => q.startsWith(`activity:inflexa:cmd-${runId}-step-b-`));
    if (!hasStepBCmd) errors.push(`baseline PROV missing step-b sandbox command (\`activity:inflexa:cmd-${runId}-step-b-*\`)`);

    const expectedAPath = `runs/${runId}/step-a/work/output/a.csv`;
    const expectedBPath = `runs/${runId}/step-b/work/output/b.csv`;
    let fileAEntityId: string | null = null;
    let hasFileB = false;

    const PathRecordSchema = z.object({ "inflexa:path": z.string().optional() });
    for (const [key, jsonVal] of doc.records.entries()) {
        if (!key.startsWith("entity:inflexa:file-")) continue;
        const parsed = JSON.parseWith(jsonVal, PathRecordSchema);
        if (parsed?.["inflexa:path"] === expectedAPath) fileAEntityId = key.slice("entity:".length);
        if (parsed?.["inflexa:path"] === expectedBPath) hasFileB = true;
    }
    if (fileAEntityId === null) errors.push(`baseline PROV missing output file entity for ${expectedAPath}`);
    if (!hasFileB) errors.push(`baseline PROV missing output file entity for ${expectedBPath}`);

    if (fileAEntityId !== null) {
        const UsedRecordSchema = z.object({ "prov:activity": z.string().optional(), "prov:entity": z.string().optional() });
        const stepBActivity = `inflexa:step-${runId}-step-b`;
        const stepBCmdPrefix = `inflexa:cmd-${runId}-step-b-`;
        let hasCrossStepUsed = false;
        for (const [key, jsonVal] of doc.records.entries()) {
            if (!key.startsWith("used:")) continue;
            const parsed = JSON.parseWith(jsonVal, UsedRecordSchema);
            const act = parsed?.["prov:activity"] ?? "";
            if (parsed?.["prov:entity"] === fileAEntityId && (act === stepBActivity || act.startsWith(stepBCmdPrefix))) {
                hasCrossStepUsed = true;
                break;
            }
        }
        if (!hasCrossStepUsed) {
            errors.push(`baseline PROV missing cross-step \`used\` edge from step-b to ${expectedAPath}`);
        }
    }

    return errors.length === 0 ? ok(doc) : err(errors);
}
