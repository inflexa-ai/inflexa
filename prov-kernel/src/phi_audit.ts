import { sha256 } from "@noble/hashes/sha2.js";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { defaultProvDigest, FORMS } from "./document.js";
import { jsonObject } from "./predicates.js";
import { shellElements } from "./shell_text.js";

/**
 * Deterministic zero-PHI audit gate and export de-identification for PROV-JSON documents.
 *
 * Inspects every plaintext attribute and agent identifier in a PROV-JSON document against
 * email, MRN/patient-ID, SSN, DOB, phone, patient-name, DICOM PHI tag, caller-supplied
 * forbidden pattern, and optional path-allowlist rules, returning exact field paths for every
 * violation. Browser-safe: no `node:` imports.
 */

const NS_PREFIX = "inflexa";
const USER_AGENT_PREFIX = `${NS_PREFIX}:agent-user-`;

export type PhiAuditRule =
    | "email_attribute"
    | "email_address"
    | "agent_identifier_leak"
    | "mrn_identifier"
    | "ssn_identifier"
    | "dob_identifier"
    | "phone_identifier"
    | "patient_name_marker"
    | "dicom_phi_tag"
    | "forbidden_pattern"
    | "path_not_allowlisted";

export type PhiAuditFinding = {
    readonly rule: PhiAuditRule;
    /** Exact location inside the PROV-JSON document, e.g. `entity["inflexa:file-abc"]["inflexa:path"]`. */
    readonly fieldPath: string;
    readonly section: string;
    readonly recordId: string;
    /** Attribute name, or `null` when the finding is on the record QName itself. */
    readonly attribute: string | null;
    /** Human-readable reason; deliberately omits the raw offending value so reports stay PHI-free. */
    readonly message: string;
};

export type PhiAuditReport = {
    readonly schemaVersion: "1.0";
    readonly passed: boolean;
    /** Lowercase hex SHA-256 over the exact audited PROV-JSON bytes (matches attestation `payloadDigest`). */
    readonly payloadDigest: string;
    readonly payloadDigestAlgorithm: "SHA-256";
    readonly summary: {
        readonly inspectedRecords: number;
        readonly inspectedAttributes: number;
        readonly inspectedPaths: number;
        readonly findingCount: number;
    };
    readonly config: {
        readonly allowedPathPrefixes: readonly string[];
        readonly forbiddenPatterns: readonly string[];
    };
    readonly findings: readonly PhiAuditFinding[];
};

export type PhiAuditOptions = {
    /** Optional path prefixes permitted on path-bearing attributes (`inflexa:path`, `inflexa:unresolvedScript`, etc.). */
    readonly allowedPathPrefixes?: readonly string[];
    /** Optional caller-defined regular expressions (strings or RegExp) forbidden in any plaintext attribute. */
    readonly forbiddenPatterns?: readonly (string | RegExp)[];
};

export type PhiAuditError =
    | { type: "invalid_json"; cause: unknown }
    | { type: "invalid_prov_document"; detail: string }
    | { type: "invalid_pattern"; pattern: string; cause: unknown };

export type DeidentifyProvOptions = {
    /**
     * Optional caller-chosen opaque actor id for user agents (e.g. `"study-analyst-1"`).
     * When omitted, each user agent receives a deterministic hash-derived opaque id.
     */
    readonly opaqueActorId?: string;
};

export type DeidentifyProvError =
    | { type: "invalid_json"; cause: unknown }
    | { type: "invalid_prov_document"; detail: string }
    | { type: "invalid_actor_id"; detail: string };

// --- Wire-shape schemas (avoid unchecked `typeof` / `as` casts) ---

const provLiteralSchema = z.object({
    $: z.union([z.string(), z.number(), z.boolean()]),
    type: z.string().optional(),
    lang: z.string().optional(),
});

const provScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null(), provLiteralSchema]);
const provAttrValueSchema = z.union([provScalarSchema, z.array(provScalarSchema)]);
const provRecordSchema = z.record(z.string(), provAttrValueSchema);
// tsprov 0.6.0 stored equal anonymous relations as an array below one blank id.
const provSectionSchema = z.record(z.string(), z.union([provRecordSchema, z.array(provRecordSchema).min(1)]));
const provPrefixMapSchema = z.record(z.string(), z.string());
const provDocumentSchema = z.record(z.string(), z.union([provPrefixMapSchema, provSectionSchema]));

type ProvScalar = z.infer<typeof provScalarSchema>;
type ProvAttrValue = z.infer<typeof provAttrValueSchema>;
type ProvRecordMap = z.infer<typeof provRecordSchema>;
type ProvSectionMap = z.infer<typeof provSectionSchema>;

// --- Detection rules ---

// Each rule reads a text one time, because a document can hold a text of any length. Thus an email starts only at the first
// character of its word, no two groups in a row take the same spaces, and the search for the first digit of an id has a limit.
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/**
 * Matches sanitized email QNames minted from raw emails via `qnameSafe`, for example
 * `alice_example_com` or `j_doe_hospital_org`. Deliberately excludes opaque hash ids
 * (`opaque-<digest>`) and short opaque user ids (`u-42`).
 */
const SANITIZED_EMAIL_QNAME_RE =
    /^[A-Za-z0-9][A-Za-z0-9._-]*_[A-Za-z0-9-]+_(?:com|org|edu|gov|net|io|ai|co|uk|de|fr|ca|au|ch|nl|se|jp|med|health|hospital|clinic)$/i;

const MRN_RE =
    /\b(?:mrn|medical[\s_-]*record(?:[\s_-]*(?:no|num|number|id))?|patient[\s_-]*(?:id|no|num|number)|pt[\s_-]*id|pat[\s_-]*id|uhid|ehr[\s_-]*id|emr[\s_-]*id)\s*(?:[:=#_-]\s*)?(?=[A-Z0-9-]{0,64}\d)[A-Z0-9][A-Z0-9-]{3,}/i;

const SSN_DASHED_RE = /(?<![0-9-])\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b(?![0-9-])/;
const SSN_LABELED_RE = /\bssn\s*(?:[:=#_-]\s*)?\d{3}-?\d{2}-?\d{4}\b/i;

const DOB_RE =
    /\b(?:dob|date[\s_-]*of[\s_-]*birth|birth[\s_-]*date|birthdate|bday)\s*(?:[:=#_-]\s*)?(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{8})\b/i;

const PHONE_LABELED_RE = /\b(?:phone|tel|telephone|mobile|cell|fax)\s*(?:[:=#_-]\s*)?(?:\+?\d[\d\s().-]{7,}\d)\b/i;
const PHONE_US_PAREN_RE = /\(\d{3}\)\s*\d{3}-\d{4}/;

const PATIENT_NAME_MARKER_RE = /\b(?:patient[\s_-]*name|pt[\s_-]*name|full[\s_-]*name)\s*[:=#_-]\s*[A-Za-z][A-Za-z^,._ -]{1,}/i;

/**
 * Standard HIPAA / DICOM PS3.15 confidentiality-profile PHI tags:
 * numeric `(gggg,eeee)` form plus unambiguous DICOM PHI keyword names.
 */
const DICOM_NUMERIC_TAG_RE =
    /\((?:0010,(?:0010|0020|0021|0030|0032|1000|1001|1005|1040|2154)|0008,(?:0018|0050|0080|0081|0090|1048|1050|1070)|0020,000[dDeE])\)/;

const DICOM_KEYWORD_CAMEL_RE =
    /\b(?:PatientName|PatientID|PatientBirthDate|PatientBirthTime|OtherPatientIDs|OtherPatientNames|PatientBirthName|PatientAddress|PatientTelephoneNumbers|IssuerOfPatientID|AccessionNumber|ReferringPhysicianName|PerformingPhysicianName|InstitutionAddress|StudyInstanceUID|SeriesInstanceUID|SOPInstanceUID)\b/;

const DICOM_KEYWORD_SNAKE_RE =
    /\b(?:patient_birth_date|patient_birth_time|other_patient_ids|other_patient_names|patient_birth_name|patient_address|patient_telephone_numbers|issuer_of_patient_id|accession_number|referring_physician_name|performing_physician_name|institution_address|study_instance_uid|series_instance_uid|sop_instance_uid)\b/i;

/** Relation pointer attributes referencing already-declared entity/activity/agent QNames. */
const RELATION_POINTER_ATTRS = new Set([
    "prov:entity",
    "prov:activity",
    "prov:agent",
    "prov:generatedEntity",
    "prov:usedEntity",
    "prov:informed",
    "prov:informant",
    "prov:delegate",
    "prov:responsible",
    "prov:specificEntity",
    "prov:generalEntity",
]);

/** Formal metadata attributes whose fixed syntax (timestamps, types) carries no free-text PHI. */
const SKIPPED_TEXT_ATTRS = new Set(["prov:type", "prov:startTime", "prov:endTime", "prov:time"]);

/** Attributes whose values hold filesystem or artifact paths subject to the optional path allowlist. */
const PATH_ATTRS = new Set(["inflexa:path", "inflexa:unresolvedScript", "inflexa:outputPath", "inflexa:pagePath", "inflexa:folder"]);

/** The attributes whose value is a hash, or a version that a host gives. */
const HASH_ATTRS = new Set([
    "inflexa:hash",
    "inflexa:outputHash",
    "inflexa:scriptHash",
    "inflexa:documentHash",
    "inflexa:commit",
    "inflexa:digest",
    "inflexa:version",
]);
const LAST_HASH = /(?<![0-9a-f])[0-9a-f]{40,128}$/;
/** The version of a file on a disk: the inode, the size, and two times in nanoseconds. A pattern of a caller for digits matches each one. */
const DISK_VERSION = /^version:[0-9]+:[0-9]+:[0-9]+:[0-9]{19}$/;
/** No log entry has a longer text, and in Node an expression with a group fails on a text of some MiB. */
const MAX_RANGES = 2 ** 20;

/** The arguments of a command as shell text. Its quotes and its other elements must not hide a value from a rule. */
const ARGS_ATTR = "inflexa:args";

/** The attributes that hold JSON text. Its quotes and its keys must not hide a value from a rule. */
const JSON_ATTRS = new Set(["inflexa:templateSettings", "inflexa:templateOverrides"]);

/** Report derivation source attribute holding `"<path>|<hash>"` strings. */
const SOURCE_PATH_ATTR = "inflexa:source";

/** The types of a numeric literal. tsprov 0.6.0 stored its value as a JSON number, and 0.7.0 stores it as text. */
const NUMERIC_LITERAL_TYPES = new Set(["xsd:int", "xsd:long", "xsd:integer", "xsd:double"]);

/** The lexical form of a number. `Number()` also accepts an empty text, white space, and `0x12`. */
const NUMBER_TEXT_RE = /^[+-]?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;
const SPECIAL_DOUBLES = new Set(["INF", "-INF", "NaN"]);

// --- Helpers ---

/**
 * True for a number that tsprov 0.6.0 stored as a JSON number. The two conditions are necessary: digits in a plain
 * string can be a patient id, and the type is only a claim of the document, thus it can stand on any text.
 */
function isNumericLiteral(text: string, type: string | undefined): boolean {
    if (type === undefined || !NUMERIC_LITERAL_TYPES.has(type)) return false;
    return NUMBER_TEXT_RE.test(text) || (type === "xsd:double" && SPECIAL_DOUBLES.has(text));
}

/** The different records below one id. An equal copy counts one time, as `unified()` of tsprov 0.7.0 keeps it. */
function distinctRecords(entry: ProvSectionMap[string]): ProvRecordMap[] {
    if (!Array.isArray(entry)) return [entry];
    return [...new Map(entry.map((record) => [JSON.stringify(record), record])).values()];
}

function sha256Hex(text: string): string {
    const bytes = sha256(new TextEncoder().encode(text));
    let hex = "";
    for (const b of bytes) {
        hex += b.toString(16).padStart(2, "0");
    }
    return hex;
}

function qnameSafe(raw: string): string {
    const replaced = raw.replace(/[^A-Za-z0-9_-]/g, "_");
    let start = 0;
    while (start < replaced.length && replaced[start] === "_") start += 1;
    let end = replaced.length;
    while (end > start && replaced[end - 1] === "_") end -= 1;
    return replaced.slice(start, end);
}

function parseProvDocument(provJson: string): Result<Record<string, Record<string, string> | ProvSectionMap>, PhiAuditError> {
    let raw: unknown;
    try {
        raw = JSON.parse(provJson);
    } catch (cause) {
        return err({ type: "invalid_json", cause });
    }
    const parsed = provDocumentSchema.safeParse(raw);
    if (!parsed.success) {
        return err({ type: "invalid_prov_document", detail: parsed.error.message });
    }
    return ok(parsed.data);
}

function compilePatterns(patterns: readonly (string | RegExp)[] | undefined): Result<{ compiled: RegExp[]; sources: string[] }, PhiAuditError> {
    if (!patterns || patterns.length === 0) return ok({ compiled: [], sources: [] });
    const compiled: RegExp[] = [];
    const sources: string[] = [];
    for (const pat of patterns) {
        if (pat instanceof RegExp) {
            // Rebuild without `g`/`y` so `.test()` stays stateless across repeated calls.
            const flags = pat.flags.replace(/[gy]/g, "");
            compiled.push(new RegExp(pat.source, flags));
            sources.push(pat.source);
            continue;
        }
        try {
            compiled.push(new RegExp(pat));
            sources.push(pat);
        } catch (cause) {
            return err({ type: "invalid_pattern", pattern: pat, cause });
        }
    }
    return ok({ compiled, sources });
}

function extractStrings(value: ProvAttrValue): { text: string; index: number | null }[] {
    const scalarText = (item: ProvScalar): string | null => {
        if (typeof item === "string") return item;
        if (item !== null && typeof item !== "number" && typeof item !== "boolean" && typeof item.$ === "string") {
            return isNumericLiteral(item.$, item.type) ? null : item.$;
        }
        return null;
    };

    if (Array.isArray(value)) {
        const out: { text: string; index: number | null }[] = [];
        for (let i = 0; i < value.length; i++) {
            const text = scalarText(value[i]);
            if (text !== null) out.push({ text, index: i });
        }
        return out;
    }

    const single = scalarText(value);
    return single === null ? [] : [{ text: single, index: null }];
}

function formatFieldPath(section: string, recordId: string, attribute: string | null, index: number | null): string {
    const base = `${section}[${JSON.stringify(recordId)}]`;
    if (attribute === null) return base;
    const withAttr = `${base}[${JSON.stringify(attribute)}]`;
    return index === null ? withAttr : `${withAttr}[${index}]`;
}

function normalizePosixPath(raw: string): string | null {
    let p = raw.replace(/\/+/g, "/");
    while (p.startsWith("./")) p = p.slice(2);
    const segments = p.split("/");
    if (segments.includes("..")) return null;
    if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
    return p;
}

function isPathAllowed(rawPath: string, normalizedPrefixes: readonly string[]): boolean {
    const norm = normalizePosixPath(rawPath);
    if (norm === null) return false;
    for (const prefix of normalizedPrefixes) {
        if (prefix === "/") {
            if (norm.startsWith("/")) return true;
            continue;
        }
        if (norm === prefix || norm.startsWith(`${prefix}/`)) return true;
    }
    return false;
}

function isEmailAttributeName(attrName: string): boolean {
    return attrName === `${NS_PREFIX}:email` || attrName.toLowerCase().endsWith(":email") || attrName.toLowerCase() === "email";
}

/** The different forms of `inflexa:args` that a rule reads: the text, its elements with no quotes, and each element alone. */
function argumentForms(text: string): string[] {
    const elements = shellElements(text);
    return [...new Set([text, elements.join(" "), ...elements])];
}

/**
 * The part of a value that can hold free text, or `null` when it has none. A document can come from another writer, and the host
 * gives the text before a hash. Thus the name of a hash attribute alone never hides a value.
 */
function freeText(attrName: string, text: string): string | null {
    if (attrName === "inflexa:folder" && (text === "none" || text === "unknown")) return null;
    if (attrName === "inflexa:ranges" && text.length <= MAX_RANGES && FORMS["the ranges of a read"].test(text)) return null;
    if (!HASH_ATTRS.has(attrName)) return text;
    const rest = text.replace(LAST_HASH, "");
    return rest === "" || rest === "sha256:" || DISK_VERSION.test(text) ? null : rest;
}

/**
 * The different forms of a JSON text that a rule reads: the text, each string, and each string or number behind its label. The
 * label is the key, and for a `{ name, value }` or a `{ slot, reason }` it is the name or the slot. The walk has no recursion,
 * because a document can hold a text of any depth.
 */
function jsonForms(text: string): string[] {
    const forms = new Set([text]);
    const left: { label: string; value: unknown }[] = [];
    try {
        left.push({ label: "", value: JSON.parse(text) });
    } catch {
        return [text];
    }
    for (let item = left.pop(); item !== undefined; item = left.pop()) {
        const { label, value } = item;
        if (Array.isArray(value)) {
            for (const member of value) left.push({ label, value: member });
            continue;
        }
        if (typeof value === "string") forms.add(value);
        if (typeof value === "string" || typeof value === "number") {
            forms.add(`${label}=${String(value)}`);
            continue;
        }
        const members = jsonObject.safeParse(value).data;
        if (members === undefined) continue;
        const names: Record<string, unknown> = { value: members.name, reason: members.slot };
        for (const [key, member] of Object.entries(members)) {
            const name = Object.hasOwn(names, key) ? names[key] : undefined;
            left.push({ label: typeof name === "string" ? name : key, value: member });
        }
    }
    return [...forms];
}

/** The forms of the value of an attribute. */
function formsOf(attribute: string, text: string): string[] {
    if (attribute === ARGS_ATTR) return argumentForms(text);
    return JSON_ATTRS.has(attribute) ? jsonForms(text) : [text];
}

/** The different forms of the name of a person that a rule reads: the name, and the name without the digest of its id. */
function personForms(name: string): string[] {
    return [...new Set([name, name.replace(/\.[0-9a-z]+$/, "")])];
}

/** Check one value. A rule matches when it matches one of the `forms` of the value. */
function checkTextValue(
    forms: readonly string[],
    section: string,
    recordId: string,
    attribute: string | null,
    index: number | null,
    customPatterns: readonly RegExp[],
    findings: PhiAuditFinding[],
): void {
    const fieldPath = formatFieldPath(section, recordId, attribute, index);
    const push = (rule: PhiAuditRule, message: string): void => {
        findings.push({ rule, fieldPath, section, recordId, attribute, message });
    };
    const matches = (pattern: RegExp): boolean => forms.some((form) => pattern.test(form));

    if (matches(EMAIL_RE)) {
        push("email_address", "Value contains an email address.");
    }
    if (matches(MRN_RE)) {
        push("mrn_identifier", "Value matches an MRN or patient identifier pattern.");
    }
    if (matches(SSN_DASHED_RE) || matches(SSN_LABELED_RE)) {
        push("ssn_identifier", "Value matches a Social Security Number pattern.");
    }
    if (matches(DOB_RE)) {
        push("dob_identifier", "Value matches a date-of-birth identifier pattern.");
    }
    if (matches(PHONE_LABELED_RE) || matches(PHONE_US_PAREN_RE)) {
        push("phone_identifier", "Value matches a telephone or fax number pattern.");
    }
    if (matches(PATIENT_NAME_MARKER_RE)) {
        push("patient_name_marker", "Value contains an explicit patient-name marker.");
    }
    if (matches(DICOM_NUMERIC_TAG_RE) || matches(DICOM_KEYWORD_CAMEL_RE) || matches(DICOM_KEYWORD_SNAKE_RE)) {
        push("dicom_phi_tag", "Value contains a DICOM PHI tag or keyword.");
    }
    for (const pattern of customPatterns) {
        if (matches(pattern)) {
            push("forbidden_pattern", `Value matches caller forbidden pattern /${pattern.source}/.`);
        }
    }
}

// --- Public API ---

/**
 * Audit a serialized PROV-JSON document for PHI/PII leaks and path-allowlist violations.
 *
 * Returns `Ok(PhiAuditReport)` on any valid PROV-JSON document — `report.passed` carries the
 * pass/fail verdict (an audit finding is data, not a runtime error). Returns `Err(PhiAuditError)`
 * only when the input is not valid PROV-JSON or a caller pattern is not a valid regular expression.
 */
export function auditProvPhi(provJson: string, options: PhiAuditOptions = {}): Result<PhiAuditReport, PhiAuditError> {
    const docResult = parseProvDocument(provJson);
    if (docResult.isErr()) return err(docResult.error);

    const patternsResult = compilePatterns(options.forbiddenPatterns);
    if (patternsResult.isErr()) return err(patternsResult.error);
    const { compiled: customPatterns, sources: patternSources } = patternsResult.value;

    const rawPrefixes = options.allowedPathPrefixes ?? [];
    const normalizedPrefixes: string[] = [];
    for (const p of rawPrefixes) {
        const norm = normalizePosixPath(p);
        if (norm !== null && norm.length > 0) normalizedPrefixes.push(norm);
    }

    const findings: PhiAuditFinding[] = [];
    let inspectedRecords = 0;
    let inspectedAttributes = 0;
    let inspectedPaths = 0;

    const doc = docResult.value;
    for (const [section, sectionValue] of Object.entries(doc)) {
        if (section === "prefix") continue;
        const parsedSection = provSectionSchema.safeParse(sectionValue);
        if (!parsedSection.success) continue;

        for (const [recordId, record] of Object.entries(parsedSection.data).flatMap(([id, entry]) =>
            distinctRecords(entry).map((rec): [string, ProvRecordMap] => [id, rec]),
        )) {
            inspectedRecords += 1;

            if (section === "agent" && recordId.startsWith(USER_AGENT_PREFIX)) {
                const suffix = recordId.slice(USER_AGENT_PREFIX.length);
                const forms = personForms(suffix);
                if (suffix.includes("@") || forms.some((form) => SANITIZED_EMAIL_QNAME_RE.test(form))) {
                    findings.push({
                        rule: "agent_identifier_leak",
                        fieldPath: formatFieldPath(section, recordId, null, null),
                        section,
                        recordId,
                        attribute: null,
                        message: "User agent QName embeds an email-like identifier instead of an opaque actor id.",
                    });
                } else {
                    checkTextValue(forms, section, recordId, null, null, customPatterns, findings);
                }
            }

            for (const [attrName, attrValue] of Object.entries(record)) {
                inspectedAttributes += 1;

                if (isEmailAttributeName(attrName)) {
                    findings.push({
                        rule: "email_attribute",
                        fieldPath: formatFieldPath(section, recordId, attrName, null),
                        section,
                        recordId,
                        attribute: attrName,
                        message: `Record carries forbidden email attribute \`${attrName}\`.`,
                    });
                }

                if (SKIPPED_TEXT_ATTRS.has(attrName) || RELATION_POINTER_ATTRS.has(attrName)) {
                    continue;
                }

                const strings = extractStrings(attrValue);
                for (const { text: value, index } of strings) {
                    const text = freeText(attrName, value);
                    if (text === null) continue;
                    checkTextValue(formsOf(attrName, text), section, recordId, attrName, index, customPatterns, findings);

                    if (PATH_ATTRS.has(attrName)) {
                        inspectedPaths += 1;
                        if (normalizedPrefixes.length > 0 && !isPathAllowed(text, normalizedPrefixes)) {
                            findings.push({
                                rule: "path_not_allowlisted",
                                fieldPath: formatFieldPath(section, recordId, attrName, index),
                                section,
                                recordId,
                                attribute: attrName,
                                message: "Path falls outside the caller-configured path allowlist.",
                            });
                        }
                    } else if (attrName === SOURCE_PATH_ATTR && text.includes("|")) {
                        // `inflexa:source` on `RunReportDerivation` holds `"<path>|<hash>"` (on read file entities
                        // it holds a category like `"input"` without `|`).
                        const candidatePath = text.slice(0, text.indexOf("|"));
                        inspectedPaths += 1;
                        if (normalizedPrefixes.length > 0 && !isPathAllowed(candidatePath, normalizedPrefixes)) {
                            findings.push({
                                rule: "path_not_allowlisted",
                                fieldPath: formatFieldPath(section, recordId, attrName, index),
                                section,
                                recordId,
                                attribute: attrName,
                                message: "Derivation source path falls outside the caller-configured path allowlist.",
                            });
                        }
                    }
                }
            }
        }
    }

    return ok({
        schemaVersion: "1.0",
        passed: findings.length === 0,
        payloadDigest: sha256Hex(provJson),
        payloadDigestAlgorithm: "SHA-256",
        summary: {
            inspectedRecords,
            inspectedAttributes,
            inspectedPaths,
            findingCount: findings.length,
        },
        config: {
            allowedPathPrefixes: [...rawPrefixes],
            forbiddenPatterns: patternSources,
        },
        findings,
    });
}

function isUserAgentRecord(recordId: string, record: ProvRecordMap): boolean {
    if (recordId.startsWith(USER_AGENT_PREFIX)) return true;
    for (const key of Object.keys(record)) {
        if (isEmailAttributeName(key)) return true;
    }
    return false;
}

function rewriteScalar(item: ProvScalar, qnameMap: ReadonlyMap<string, string>): ProvScalar {
    if (typeof item === "string") return qnameMap.get(item) ?? item;
    if (item !== null && typeof item !== "number" && typeof item !== "boolean" && typeof item.$ === "string") {
        const mapped = qnameMap.get(item.$);
        if (mapped !== undefined) return { ...item, $: mapped };
    }
    return item;
}

function rewriteAttrValue(value: ProvAttrValue, qnameMap: ReadonlyMap<string, string>): ProvAttrValue {
    if (Array.isArray(value)) return value.map((item) => rewriteScalar(item, qnameMap));
    return rewriteScalar(value, qnameMap);
}

/**
 * Rewrite a PROV-JSON document before signing for controlled-access zero-PHI export:
 * replaces every user agent QName with an opaque actor id and strips `inflexa:email`
 * (and any other `:email` attribute), updating all relation references to match.
 *
 * Does not touch non-user agents (`agent-system`, `agent-model-*`, `agent-anonymous`) or
 * alter artifact hashes, entity QNames, or lineage structure.
 */
export function deidentifyProvDocument(provJson: string, options: DeidentifyProvOptions = {}): Result<string, DeidentifyProvError> {
    const docResult = parseProvDocument(provJson);
    if (docResult.isErr()) {
        if (docResult.error.type === "invalid_json") return err(docResult.error);
        if (docResult.error.type === "invalid_prov_document") return err(docResult.error);
        return err({ type: "invalid_prov_document", detail: "unexpected parse error" });
    }

    let customSafeId: string | undefined;
    if (options.opaqueActorId !== undefined) {
        const cleaned = qnameSafe(options.opaqueActorId);
        if (cleaned.length === 0 || options.opaqueActorId.includes("@") || SANITIZED_EMAIL_QNAME_RE.test(cleaned)) {
            return err({
                type: "invalid_actor_id",
                detail: "opaqueActorId must be a non-empty opaque identifier without an email address",
            });
        }
        customSafeId = cleaned;
    }

    const doc = docResult.value;
    const parsedAgents = provSectionSchema.safeParse(doc.agent);
    if (!parsedAgents.success) {
        return ok(provJson);
    }

    const userAgentIds = Object.entries(parsedAgents.data)
        .filter(([id, entry]) => distinctRecords(entry).some((rec) => isUserAgentRecord(id, rec)))
        .map(([id]) => id);

    if (userAgentIds.length === 0) {
        return ok(provJson);
    }

    const qnameMap = new Map<string, string>();
    for (const oldId of userAgentIds) {
        const suffix =
            customSafeId !== undefined
                ? userAgentIds.length === 1
                    ? customSafeId
                    : `${customSafeId}-${defaultProvDigest(oldId)}`
                : `opaque-${defaultProvDigest(oldId)}`;
        qnameMap.set(oldId, `${USER_AGENT_PREFIX}${suffix}`);
    }

    const rewritten: Record<string, Record<string, string> | ProvSectionMap> = {};
    for (const [section, sectionValue] of Object.entries(doc)) {
        if (section === "prefix") {
            rewritten[section] = sectionValue;
            continue;
        }
        const parsedSection = provSectionSchema.safeParse(sectionValue);
        if (!parsedSection.success) {
            rewritten[section] = sectionValue;
            continue;
        }

        const nextSection: ProvSectionMap = {};
        for (const [recordId, entry] of Object.entries(parsedSection.data)) {
            const agentId = section === "agent" ? qnameMap.get(recordId) : undefined;
            const rewriteRecord = (record: ProvRecordMap): ProvRecordMap => {
                const next: ProvRecordMap = {};
                for (const [attrName, attrValue] of Object.entries(record)) {
                    if (agentId === undefined) next[attrName] = rewriteAttrValue(attrValue, qnameMap);
                    else if (!isEmailAttributeName(attrName)) next[attrName] = attrValue;
                }
                return next;
            };
            nextSection[agentId ?? recordId] = Array.isArray(entry) ? entry.map(rewriteRecord) : rewriteRecord(entry);
        }
        rewritten[section] = nextSection;
    }

    return ok(JSON.stringify(rewritten));
}

/** Format a {@link PhiAuditReport} as human-readable terminal text. */
export function formatPhiAuditReport(report: PhiAuditReport): string {
    const counts = `${report.summary.inspectedRecords} records, ${report.summary.inspectedAttributes} attributes, ${report.summary.inspectedPaths} paths inspected; SHA-256 ${report.payloadDigest}`;
    if (report.passed) {
        return `PHI audit PASSED: 0 findings (${counts}).`;
    }
    const header = `PHI audit FAILED: ${report.summary.findingCount} finding${report.summary.findingCount === 1 ? "" : "s"} (${counts}).`;
    const lines = report.findings.map((f) => `- [${f.rule}] ${f.fieldPath}: ${f.message}`);
    return [header, ...lines].join("\n");
}
