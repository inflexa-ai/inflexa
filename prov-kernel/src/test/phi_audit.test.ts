import { describe, expect, test } from "bun:test";

import {
    applyProvEvent,
    applyProvEventDelta,
    auditProvPhi,
    buildAttestation,
    computePayloadDigest,
    createKeypairSigner,
    createProvDocumentModel,
    deidentifyProvDocument,
    deriveLineageModel,
    formatPhiAuditReport,
    keepAllTexts,
    PROV_UNIFY_OPTIONS,
    verifyAttestation,
    type ProvActor,
    type ProvEvent,
    type ProvSubject,
} from "../index.js";
import { goldenLogEvents, logEvents, otherEvents } from "./golden_history.js";
import { parseProvJson, relationRecords, storedDocument } from "./prov-json.js";

// The golden history as the kernel 0.12.0 stored it, with an email and an input.
const STORED_0_12_JSON = storedDocument("0.12.0");
// The golden history as tsprov 0.6.0 stored it: numbers are JSON numbers, and equal anonymous relations are an array below one id.
const STORED_0_6_JSON = storedDocument("0.6.0");

function buildDoc(
    mutate: (doc: ReturnType<ReturnType<typeof createProvDocumentModel>["freshDocument"]>, model: ReturnType<typeof createProvDocumentModel>) => void,
): string {
    let seq = 0;
    const model = createProvDocumentModel({
        mintActionId: () => `act-${++seq}`,
        now: () => new Date("2026-01-15T12:00:00.000Z"),
    });
    const subject: ProvSubject = { analysisId: "a-1", name: "Cohort Analysis", slug: "cohort-analysis" };
    const doc = model.freshDocument(subject);
    mutate(doc, model);
    return doc.unified(PROV_UNIFY_OPTIONS).serialize("json");
}

/** Declares the agent of a person as a kernel up to 0.12.0 did: the email is the key and an attribute. */
function declareEmailAgent(doc: ReturnType<ReturnType<typeof createProvDocumentModel>["freshDocument"]>, email: string): void {
    doc.agent(`inflexa:agent-user-${email.replace(/[^A-Za-z0-9_-]/g, "_")}`, { "prov:type": "prov:Person", "inflexa:email": email });
}

const OPAQUE_USER: ProvActor = { kind: "user", id: "opaque-analyst-01" };
const SYSTEM_ACTOR: ProvActor = { kind: "system", label: "inflexa cli", version: "0.29.0", commit: "abcdef1" };

describe("auditProvPhi", () => {
    test("passes on a clean de-identified document and matches computePayloadDigest", async () => {
        const cleanJson = buildDoc((doc, model) => {
            applyProvEvent(model, doc, {
                type: "analysis_created",
                analysisId: "a-1",
                actor: OPAQUE_USER,
            });
            applyProvEvent(model, doc, {
                type: "input_used",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                step: { runId: "r1", stepId: "s1" },
                input: { path: "data/deid/counts.csv", hash: "sha256:aaa", source: "project" },
            });
            applyProvEvent(model, doc, {
                type: "run_started",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                run: {
                    runId: "r1",
                    planSummary: "Differential expression on de-identified cohort joined on patient_id column",
                    startedAtMs: 1_700_000_000_000,
                },
            });
            const step = { runId: "r1", stepId: "s1" };
            const output = { path: "runs/r1/s1/output/de_table.csv", hash: "sha256:bbb" };
            applyProvEvent(model, doc, {
                type: "input_used",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                step,
                input: { path: "data/deid/counts.csv", hash: "sha256:aaa", source: "input" },
            });
            applyProvEvent(model, doc, {
                type: "command_executed",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                step,
                command: {
                    kind: "command",
                    command: "Rscript",
                    args: ["scripts/de.R", "--alpha", "0.05"],
                    exitCode: 0,
                    inputs: [{ path: "data/deid/counts.csv", hash: "sha256:aaa", source: "input" }],
                    outputs: [output],
                },
                model: "anthropic/claude-sonnet-4-5",
            });
            applyProvEvent(model, doc, {
                type: "file_written",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                step,
                model: "anthropic/claude-sonnet-4-5",
                file: { ...output, size: 128, producer: "command" },
                generation: "command",
            });
            applyProvEvent(model, doc, {
                type: "report_title_set",
                analysisId: "a-1",
                actor: OPAQUE_USER,
                model: "anthropic/claude-sonnet-4-5",
                title: { threadId: "t-report", title: "Aggregate Cohort Summary" },
            });
        });

        const report = auditProvPhi(cleanJson, {
            allowedPathPrefixes: ["data/deid", "runs/r1"],
        })._unsafeUnwrap();

        expect(report.passed).toBe(true);
        expect(report.findings).toEqual([]);
        expect(report.summary.findingCount).toBe(0);
        expect(report.summary.inspectedPaths).toBe(2);
        const expectedDigest = (await computePayloadDigest(cleanJson))._unsafeUnwrap();
        expect(report.payloadDigest).toBe(expectedDigest);
        expect(formatPhiAuditReport(report)).toContain("PHI audit PASSED");
    });

    test("flags email attribute and email-like user QName in agent attributes", () => {
        const json = buildDoc((doc) => {
            declareEmailAgent(doc, "researcher@hospital.org");
        });

        const report = auditProvPhi(json)._unsafeUnwrap();
        expect(report.passed).toBe(false);
        expect(report.findings.map((f) => ({ rule: f.rule, fieldPath: f.fieldPath, attribute: f.attribute }))).toEqual([
            {
                rule: "agent_identifier_leak",
                fieldPath: 'agent["inflexa:agent-user-researcher_hospital_org"]',
                attribute: null,
            },
            {
                rule: "email_attribute",
                fieldPath: 'agent["inflexa:agent-user-researcher_hospital_org"]["inflexa:email"]',
                attribute: "inflexa:email",
            },
            {
                rule: "email_address",
                fieldPath: 'agent["inflexa:agent-user-researcher_hospital_org"]["inflexa:email"]',
                attribute: "inflexa:email",
            },
        ]);
        const formatted = formatPhiAuditReport(report);
        expect(formatted).toContain("PHI audit FAILED");
        // Audit output must not echo the offending email string back.
        expect(formatted).not.toContain("researcher@hospital.org");
    });

    test("flags an email that a host gives as the id of a person", () => {
        const json = buildDoc((doc, model) => {
            applyProvEvent(model, doc, { type: "analysis_created", analysisId: "a1", actor: { kind: "user", id: "researcher@hospital.org" } });
        });
        expect(
            auditProvPhi(json)
                ._unsafeUnwrap()
                .findings.map((f) => [f.rule, f.section]),
        ).toEqual([["agent_identifier_leak", "agent"]]);
    });

    test.each(["acme_site_uk-12", "study_group_health-0042", "org_1_ca-x"])("accepts the opaque id %s of a person", (id) => {
        const json = buildDoc((doc, model) => {
            applyProvEvent(model, doc, { type: "analysis_created", analysisId: "a1", actor: { kind: "user", id } });
        });
        expect(auditProvPhi(json)._unsafeUnwrap().findings).toEqual([]);
        expect(deidentifyProvDocument(json, { opaqueActorId: id }).isOk()).toBe(true);
    });

    test("a pattern of a caller for a whole id finds the id behind its digest", () => {
        const json = buildDoc((doc, model) => {
            applyProvEvent(model, doc, { type: "analysis_created", analysisId: "a1", actor: { kind: "user", id: "ward|0042" } });
        });
        expect(
            auditProvPhi(json, { forbiddenPatterns: ["^ward_[0-9]{4}$"] })
                ._unsafeUnwrap()
                .findings.map((f) => [f.rule, f.section]),
        ).toEqual([["forbidden_pattern", "agent"]]);
    });

    test("a pattern of a caller for a name with its digest finds the person", () => {
        const json = buildDoc((doc, model) => {
            applyProvEvent(model, doc, { type: "analysis_created", analysisId: "a1", actor: { kind: "user", id: "ward|0042" } });
        });
        expect(
            auditProvPhi(json, { forbiddenPatterns: ["^ward_0042\\.[0-9a-z]+$"] })
                ._unsafeUnwrap()
                .findings.map((f) => f.rule),
        ).toEqual(["forbidden_pattern"]);
    });

    /** A document with one attribute, as text that a writer signed. */
    const withAttribute = (name: string, value: unknown): string =>
        JSON.stringify({ prefix: { inflexa: "https://inflexa.ai/prov#" }, activity: { "inflexa:call-1": { [name]: value } } });
    const rulesOf = (json: string, forbiddenPatterns: string[] = []): string[] =>
        auditProvPhi(json, { forbiddenPatterns })
            ._unsafeUnwrap()
            .findings.map((f) => f.rule);

    test.each<[string, string, unknown, string[]]>([
        ["a label that is a key", "inflexa:templateSettings", { mrn: "12345" }, ["mrn_identifier"]],
        ["a value that is a number", "inflexa:templateSettings", { mrn: 12345 }, ["mrn_identifier"]],
        ["a label that is the name of a setting", "inflexa:templateSettings", [{ name: "mrn", value: "12345", source: "plan" }], ["mrn_identifier"]],
        ["a key and not the name beside it", "inflexa:templateSettings", [{ name: "x", mrn: "12345" }], ["mrn_identifier"]],
        ["a list of values", "inflexa:templateSettings", [{ name: "phone", value: ["x", "5551234567"], source: "plan" }], ["phone_identifier"]],
        ["a label that is the slot of an override", "inflexa:templateOverrides", [{ slot: "dob", reason: "1980-01-02" }], ["dob_identifier"]],
        ["a setting with no personal data", "inflexa:templateSettings", [{ name: "alpha", value: 0.05, source: "plan", lines: [12345, 40] }], []],
    ])("reads the JSON of a template: %s", (_name, attribute, value, rules) => {
        expect(rulesOf(withAttribute(attribute, JSON.stringify(value)))).toEqual(rules);
    });

    test("a pattern of a caller finds a whole value of the JSON of a template, without the quotes and the escapes", () => {
        const text = JSON.stringify([{ name: "title", value: 'the "Oslo" cohort', source: "plan" }]);
        expect(rulesOf(withAttribute("inflexa:templateSettings", text), ['^the "Oslo" cohort$'])).toEqual(["forbidden_pattern"]);
    });

    test("the JSON of a template can be wrong or very deep, and the audit still reads its text", () => {
        const deep = `${"[".repeat(100_000)}"mrn 12345"${"]".repeat(100_000)}`;
        for (const text of ["{ mrn 12345", deep]) expect(rulesOf(withAttribute("inflexa:templateSettings", text))).toEqual(["mrn_identifier"]);
    });

    test("the audit reads each member of a nested setting one time", () => {
        // Two visits for each level are 2^26 visits, and the test then runs above its time limit.
        const nested = Array.from({ length: 26 }).reduce<unknown>((value) => ({ name: "x", value }), "mrn 12345");
        expect(rulesOf(withAttribute("inflexa:templateSettings", JSON.stringify(nested)))).toEqual(["mrn_identifier"]);
    });

    const digits = "1".repeat(64);
    const onDisk = "version:12345678:1024:1735000000000000000:1735000000000000001";
    test.each([
        ["inflexa:digest", `blake3-blocks-256k:${digits}`, `phone-5551234567:${digits}`],
        ["inflexa:ranges", "bytes=0-123456,200000-300000", "bytes=0-123456,x"],
        // The text is longer than an entry of a log, thus it is not from the kernel.
        ["inflexa:ranges", "bytes=0-123456", `bytes=${"100000-200000,".repeat(2 ** 17)}0-1`],
        ["inflexa:version", `sha256:${digits}`, "version:123456"],
        ["inflexa:version", onDisk, `${onDisk} of 123456`],
        ["inflexa:hash", `sha256:${digits}`, `sha256:${digits} of 123456`],
        ["inflexa:hash", onDisk, "version:123456"],
        ["inflexa:commit", "1".repeat(40), "123456"],
    ])("a value of %s with its fixed form is no text, and each other value is (%#)", (attribute, formed, free) => {
        expect(rulesOf(withAttribute(attribute, formed), ["[0-9]{6}"])).toEqual([]);
        expect(rulesOf(withAttribute(attribute, free), ["[0-9]{6}"])).toContain("forbidden_pattern");
    });

    test("no pattern finds the scheme of a SHA-256, which each file has", () => {
        expect(rulesOf(withAttribute("inflexa:hash", `sha256:${digits}`), ["[0-9]{3}"])).toEqual([]);
    });

    test("no text of an event is in its delta and hidden from the audit", () => {
        const model = createProvDocumentModel({ mintActionId: () => "action", now: () => new Date(0) });
        const free = (old: string): string[] => [
            "mrn 12345678",
            `${old.split(":")[0]}:mrn 12345678`,
            "mrn:12345678",
            `mrn-12345678:${digits}`,
            "version:mrn-12345678",
            "/project/mrn-12345678",
        ];
        const seen = new Set<string>();
        const read = new Set<string>();
        const hidden = new Set<string>();
        for (const event of [...goldenLogEvents, ...otherEvents, ...logEvents]) {
            let isLast = false;
            for (let place = 0; !isLast; place++) {
                isLast = true;
                for (const [index] of free("").entries()) {
                    let at = 0;
                    const changed = JSON.stringify(event, (name, value: unknown) => {
                        if (typeof value !== "string" || name === "type" || at++ !== place) return value;
                        isLast = false;
                        return free(value)[index];
                    });
                    // SAFETY: the event keeps its shape, because only one of its texts has another value. An event that is wrong now
                    // is the case under test: the kernel refuses it.
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- no schema of the events exists (see SAFETY)
                    const delta = applyProvEventDelta(model, JSON.parse(changed) as ProvEvent, keepAllTexts);
                    if (delta.isErr()) continue;
                    const { prefix: _, ...doc } = parseProvJson(JSON.stringify(delta.value));
                    for (const section of Object.keys(doc)) {
                        for (const [name, value] of relationRecords(doc, section).flatMap((record) => Object.entries(record))) {
                            const text = JSON.stringify(value);
                            // Each other `prov:` attribute of a delta is a pointer, a type, or a time. A pointer holds the name of a
                            // record, and a name can hold an id. The audit reads only the name of a person.
                            if (!text.includes("12345678") || (name.startsWith("prov:") && name !== "prov:label")) continue;
                            seen.add(name);
                            if (read.has(name + text)) continue;
                            read.add(name + text);
                            if (rulesOf(withAttribute(name, value)).length === 0) hidden.add(name);
                        }
                    }
                }
            }
        }
        expect([...hidden]).toEqual([]);
        for (const name of ["digest", "version", "hash", "commit", "documentHash", "folder", "templateSettings"]) expect(seen).toContain(`inflexa:${name}`);
    });

    // The time limit of a test does not stop a synchronous expression, thus the test measures. A linear rule needs some
    // milliseconds, and a quadratic one more than 100 s for the first text.
    test.each([
        ["one word, for example base64", "A".repeat(2 ** 20)],
        ...["mrn", "ssn", "dob", "phone"].map((label) => [`spaces after ${label}`, `${label}${" ".repeat(2 ** 17)}x`] as const),
        ["a label again and again", "mrn-".repeat(2 ** 16)],
    ])("the audit reads a long text in a time that grows with its length: %s", (_name, text) => {
        const started = performance.now();
        expect(rulesOf(withAttribute("inflexa:command", text))).toEqual([]);
        expect(performance.now() - started).toBeLessThan(2000);
    });

    test.each(["inflexa:path", "inflexa:outputPath", "inflexa:pagePath", "inflexa:unresolvedScript"])("the allowlist examines %s", (key) => {
        const report = auditProvPhi(withAttribute(key, "private/x.csv"), { allowedPathPrefixes: ["runs"] })._unsafeUnwrap();
        expect(report.findings.map(({ rule }) => rule)).toEqual(["path_not_allowlisted"]);
    });

    test("a folder is a path for the allowlist, and the words that a run gives in its place are not", () => {
        const rules = (folder: string): string[] =>
            auditProvPhi(withAttribute("inflexa:folder", folder), { allowedPathPrefixes: ["/project"] })
                ._unsafeUnwrap()
                .findings.map((f) => f.rule);
        expect(rules("/home/jane/ward")).toEqual(["path_not_allowlisted"]);
        for (const folder of ["/project/p1", "none", "unknown"]) expect(rules(folder)).toEqual([]);
    });

    test("flags email, MRN, DOB, SSN, phone, patient name, and DICOM PHI tag across inflexa:path, inflexa:args, inflexa:planSummary, and inflexa:title", () => {
        const json = buildDoc((doc, model) => {
            const step = { runId: "r1", stepId: "s1" };
            const output = { path: "runs/r1/s1/output/patient_name_Jane_Doe.csv", hash: "sha256:ccc" };
            applyProvEvent(model, doc, {
                type: "input_used",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                step: { runId: "r1", stepId: "s1" },
                input: { path: "data/MRN-9948210/scan_001.dcm", hash: "sha256:aaa", source: "project" },
            });
            applyProvEvent(model, doc, {
                type: "run_started",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                run: {
                    runId: "r1",
                    planSummary: "Review PatientName and (0010,0020) for DOB: 1975-04-12",
                    startedAtMs: 1_700_000_000_000,
                },
            });
            applyProvEvent(model, doc, {
                type: "command_executed",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                step,
                command: {
                    kind: "command",
                    command: "python",
                    args: ["--notify", "nurse@clinic.org", "--ssn", "123-45-6789", "--tel", "(555) 234-5678"],
                    exitCode: 0,
                    inputs: [],
                    outputs: [output],
                },
                model: "anthropic/claude-sonnet-4-5",
            });
            applyProvEvent(model, doc, {
                type: "file_written",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                step,
                model: "anthropic/claude-sonnet-4-5",
                file: { ...output, size: 42, producer: "command" },
                generation: "command",
            });
            applyProvEvent(model, doc, {
                type: "report_title_set",
                analysisId: "a-1",
                actor: OPAQUE_USER,
                model: "anthropic/claude-sonnet-4-5",
                title: { threadId: "t-report", title: "Report for Patient_ID=8849201 StudyInstanceUID" },
            });
        });

        const report = auditProvPhi(json)._unsafeUnwrap();
        expect(report.passed).toBe(false);

        const rulesByAttr = (attr: string) => report.findings.filter((f) => f.attribute === attr).map((f) => f.rule);

        expect(rulesByAttr("inflexa:path")).toEqual(["mrn_identifier", "patient_name_marker"]);
        expect(rulesByAttr("inflexa:planSummary")).toEqual(["dob_identifier", "dicom_phi_tag"]);
        expect(
            report.findings
                .filter((f) => f.attribute === "inflexa:planSummary")
                .every((f) => f.fieldPath === 'activity["inflexa:run-r1"]["inflexa:planSummary"]'),
        ).toBe(true);
        expect(rulesByAttr("inflexa:args")).toEqual(["email_address", "ssn_identifier", "phone_identifier"]);
        expect(rulesByAttr("inflexa:title")).toEqual(["mrn_identifier", "dicom_phi_tag"]);
    });

    test("enforces optional caller path allowlist with segment boundaries and traversal rejection", () => {
        const json = buildDoc((doc, model) => {
            applyProvEvent(model, doc, {
                type: "input_used",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                step: { runId: "r1", stepId: "s1" },
                input: { path: "data/deid/cohort.csv", hash: "sha256:aaa", source: "project" },
            });
            applyProvEvent(model, doc, {
                type: "input_used",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                step: { runId: "r1", stepId: "s1" },
                input: { path: "data/deid_raw/secret.csv", hash: "sha256:aaa", source: "project" },
            });
            applyProvEvent(model, doc, {
                type: "input_used",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                step: { runId: "r1", stepId: "s1" },
                input: { path: "data/deid/../raw/escaped.csv", hash: "sha256:aaa", source: "project" },
            });
            applyProvEvent(model, doc, {
                type: "report_derivation_run",
                analysisId: "a-1",
                actor: OPAQUE_USER,
                model: "anthropic/claude-sonnet-4-5",
                derivation: {
                    threadId: "t-report",
                    outputPath: "reports/t-report/summary.csv",
                    outputHash: "sha256:111",
                    scriptHash: "sha256:222",
                    sources: [
                        { path: "data/deid/cohort.csv", hash: "sha256:aaa" },
                        { path: "private/leak.csv", hash: "sha256:bbb" },
                    ],
                },
            });
        });

        const report = auditProvPhi(json, {
            allowedPathPrefixes: ["data/deid/", "reports/t-report"],
        })._unsafeUnwrap();

        expect(report.passed).toBe(false);
        const allowFindings = report.findings.filter((f) => f.rule === "path_not_allowlisted");
        expect(allowFindings).toHaveLength(3);
        expect(allowFindings.map((f) => f.attribute)).toEqual(["inflexa:path", "inflexa:path", "inflexa:source"]);
        expect(allowFindings[2]?.fieldPath).toContain('["inflexa:source"][1]');
    });

    test("supports caller-defined forbidden identifier patterns and rejects invalid regexes via Result", () => {
        const json = buildDoc((doc, model) => {
            applyProvEvent(model, doc, {
                type: "input_used",
                analysisId: "a-1",
                actor: SYSTEM_ACTOR,
                step: { runId: "r1", stepId: "s1" },
                input: { path: "data/SUBJ-884120/expr.tsv", hash: "sha256:aaa", source: "project" },
            });
        });

        const report = auditProvPhi(json, { forbiddenPatterns: ["SUBJ-[0-9]{6}"] })._unsafeUnwrap();
        expect(report.passed).toBe(false);
        expect(report.findings).toHaveLength(1);
        expect(report.findings[0]?.rule).toBe("forbidden_pattern");
        expect(report.findings[0]?.attribute).toBe("inflexa:path");

        const badPattern = auditProvPhi(json, { forbiddenPatterns: ["[unclosed"] });
        expect(badPattern._unsafeUnwrapErr().type).toBe("invalid_pattern");
    });

    test("gives equal findings for one history in the form of tsprov 0.6.0 and of 0.7.0", () => {
        const options = { forbiddenPatterns: ["^[0-9]+$"] };
        const stored = auditProvPhi(STORED_0_6_JSON, options)._unsafeUnwrap();
        const current = auditProvPhi(STORED_0_12_JSON, options)._unsafeUnwrap();
        expect(current.findings).toEqual(stored.findings);
        expect(current.summary).toEqual(stored.summary);
        // The arguments are `--seed 42`. No size, duration, or exit code matches.
        expect(current.findings.filter((f) => f.rule === "forbidden_pattern").map((f) => f.attribute)).toEqual(["inflexa:args"]);
    });

    test("skips digits by their numeric type only: the same digits in any other text give a finding", () => {
        const patternFindings = (value: unknown): number =>
            auditProvPhi(JSON.stringify({ entity: { "inflexa:file-1": { "inflexa:label": value } } }), { forbiddenPatterns: ["^[0-9]+$"] })
                ._unsafeUnwrap()
                .findings.filter((f) => f.rule === "forbidden_pattern").length;
        for (const type of ["xsd:int", "xsd:long", "xsd:integer", "xsd:double"]) expect(patternFindings({ $: "123456", type })).toBe(0);
        expect(patternFindings("123456")).toBe(1);
        expect(patternFindings({ $: "123456", type: "xsd:string" })).toBe(1);
        expect(patternFindings({ $: "123456" })).toBe(1);
        expect(patternFindings(["123456", { $: "123456", type: "xsd:int" }])).toBe(1);
    });

    test("inspects a text that is not a number, also when its type is numeric", () => {
        const rulesOf = (text: string, type: string): string[] =>
            auditProvPhi(JSON.stringify({ entity: { "inflexa:file-1": { "inflexa:path": { $: text, type } } } }), {
                allowedPathPrefixes: ["data"],
                forbiddenPatterns: ["[0-9]{6}"],
            })
                ._unsafeUnwrap()
                .findings.map((f) => f.rule);
        expect(rulesOf("data/alice@example.org", "xsd:int")).toEqual(["email_address"]);
        expect(rulesOf("data/123-45-6789", "xsd:int")).toEqual(["ssn_identifier"]);
        expect(rulesOf("private/x.csv", "xsd:int")).toEqual(["path_not_allowlisted"]);
        for (const text of [" 123456", "123456\n", "123456a", "0x123456", "1.123456.1", "+-123456"]) {
            expect(rulesOf(text, "xsd:int")).toContain("forbidden_pattern");
        }
        expect(rulesOf("", "xsd:int")).toEqual(["path_not_allowlisted"]);
        for (const text of ["INF", "-INF", "NaN"]) {
            expect(rulesOf(text, "xsd:int")).toEqual(["path_not_allowlisted"]);
            expect(rulesOf(text, "xsd:double")).toEqual([]);
        }
        for (const text of ["-123456", "+123456", "1.123456", "1.5e+300", "1E-123456"]) expect(rulesOf(text, "xsd:double")).toEqual([]);
    });

    test("inspects each different record below one blank id", () => {
        const relation = (label: string): Record<string, string> => ({ "prov:entity": "inflexa:file-1", "prov:label": label });
        const json = JSON.stringify({ wasAttributedTo: { "_:id1": [relation("clean"), relation("a@b.org"), relation("a@b.org")] } });
        const report = auditProvPhi(json)._unsafeUnwrap();
        expect(report.findings.map((f) => f.rule)).toEqual(["email_address"]);
        expect(report.summary.inspectedRecords).toBe(2);
    });

    test("returns typed errors on invalid JSON or non-object documents", () => {
        expect(auditProvPhi("{not-json")._unsafeUnwrapErr().type).toBe("invalid_json");
        expect(auditProvPhi("[]")._unsafeUnwrapErr().type).toBe("invalid_prov_document");
    });
});

describe("deidentifyProvDocument", () => {
    test("rewrites user agent QName to an opaque id, omits inflexa:email, preserves lineage, and passes audit + verification", async () => {
        // The stored document contains `inflexa:email: "golden@example.com"` and fails before de-identification.
        const before = auditProvPhi(STORED_0_12_JSON)._unsafeUnwrap();
        expect(before.passed).toBe(false);
        expect(before.findings.some((f) => f.rule === "email_attribute")).toBe(true);

        const deidentified = deidentifyProvDocument(STORED_0_12_JSON)._unsafeUnwrap();
        expect(deidentified).not.toContain("golden@example.com");
        expect(deidentified).not.toContain("inflexa:email");
        expect(deidentified).not.toContain("inflexa:agent-user-u-42");

        // De-identified document passes PHI audit with zero findings.
        const after = auditProvPhi(deidentified)._unsafeUnwrap();
        expect(after.passed).toBe(true);
        expect(after.findings).toEqual([]);

        // Lineage read model still parses cleanly with identical node and edge counts and no user email.
        const origLineage = deriveLineageModel(STORED_0_12_JSON)._unsafeUnwrap();
        const deidLineage = deriveLineageModel(deidentified)._unsafeUnwrap();
        expect(deidLineage.nodes.length).toBe(origLineage.nodes.length);
        expect(deidLineage.edges.length).toBe(origLineage.edges.length);
        const userAgents = deidLineage.nodes.filter((n) => n.kind === "agent" && n.agent === "user");
        expect(userAgents).toHaveLength(1);
        expect(userAgents[0]?.kind === "agent" && userAgents[0].email).toBeUndefined();

        // Signing the de-identified document produces a valid verifiable attestation.
        const keypair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
        const signer = createKeypairSigner(keypair);
        const attestation = (await buildAttestation(signer, deidentified))._unsafeUnwrap();
        expect(attestation.payloadDigest).toBe(after.payloadDigest);
        const verified = await verifyAttestation(deidentified, attestation);
        expect(verified).toEqual({ status: "valid" });
    });

    test("rewrites the document that tsprov 0.6.0 stored, its arrays of equal relations included", () => {
        const deidentified = deidentifyProvDocument(STORED_0_6_JSON)._unsafeUnwrap();
        expect(deidentified).not.toContain("golden@example.com");
        expect(deidentified).not.toContain("inflexa:agent-user-u-42");
        expect(auditProvPhi(deidentified)._unsafeUnwrap().findings).toEqual([]);
        const lineage = (json: string) => deriveLineageModel(json)._unsafeUnwrap();
        expect(lineage(deidentified)).toEqual(lineage(deidentifyProvDocument(STORED_0_12_JSON)._unsafeUnwrap()));
    });

    test("rewrites email-derived CLI agent QNames and supports a caller-supplied opaqueActorId", () => {
        const json = buildDoc((doc, model) => {
            applyProvEvent(model, doc, {
                type: "analysis_created",
                analysisId: "a-1",
                actor: { kind: "user", id: "alice@hospital.org" },
            });
            declareEmailAgent(doc, "alice@hospital.org");
        });

        const deid = deidentifyProvDocument(json, { opaqueActorId: "analyst-07" })._unsafeUnwrap();
        expect(deid).toContain("inflexa:agent-user-analyst-07");
        expect(deid).not.toContain("alice");

        const report = auditProvPhi(deid)._unsafeUnwrap();
        expect(report.passed).toBe(true);
    });

    test("rejects an opaqueActorId that contains an email address or trims to empty", () => {
        const badEmail = deidentifyProvDocument(STORED_0_12_JSON, { opaqueActorId: "leak@example.com" });
        expect(badEmail._unsafeUnwrapErr().type).toBe("invalid_actor_id");

        const badPunct = deidentifyProvDocument(STORED_0_12_JSON, { opaqueActorId: "___///___" });
        expect(badPunct._unsafeUnwrapErr().type).toBe("invalid_actor_id");
    });

    test("trims leading/trailing underscores in opaqueActorId in linear time on repeated underscores", () => {
        const padded = deidentifyProvDocument(STORED_0_12_JSON, { opaqueActorId: "___analyst/07___" })._unsafeUnwrap();
        expect(padded).toContain("inflexa:agent-user-analyst_07");

        const longUnderscores = `a${"_".repeat(50_000)}b`;
        const deid = deidentifyProvDocument(STORED_0_12_JSON, { opaqueActorId: `___${longUnderscores}___` })._unsafeUnwrap();
        expect(deid).toContain(`inflexa:agent-user-${longUnderscores}`);
    });
});
