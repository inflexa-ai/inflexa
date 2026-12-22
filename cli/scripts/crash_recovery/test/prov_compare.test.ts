import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
    compareProvDocuments,
    computeExpectedLaunchWindowMissingQNames,
    isValidProvTimestamp,
    normalizeProvDocument,
    validateBaselineProv,
} from "../prov_compare.ts";

function sampleProv(overrides?: {
    actionId?: string;
    actionTime?: string;
    runStart?: string;
    runEnd?: string;
    runDurationMs?: number;
    stepEnd?: string;
    stepDurationMs?: number;
    cmdDurationMs?: number;
    cmdStartTime?: string;
    callEndTime?: string;
    fileHash?: string;
    blankGenId?: string;
    blankAssocId?: string;
    reverseActivityOrder?: boolean;
    omitStepB?: boolean;
    extraEntity?: boolean;
    omitCrossStepUsed?: boolean;
}): string {
    const actionId = overrides?.actionId ?? "inflexa:action-01950000-0000-7000-8000-0000000000aa";
    const actionTime = overrides?.actionTime ?? "2026-12-17T16:00:00.123000+00:00";
    const runStart = overrides?.runStart ?? "2026-12-17T16:00:01+00:00";
    const runEnd = overrides?.runEnd ?? "2026-12-17T16:00:08.500000+00:00";
    const runDurationMs = overrides?.runDurationMs ?? 7500;
    const stepEnd = overrides?.stepEnd ?? "2026-12-17T16:00:04.200000+00:00";
    const stepDurationMs = overrides?.stepDurationMs ?? 3200;
    const cmdDurationMs = overrides?.cmdDurationMs ?? 42;
    const fileHash = overrides?.fileHash ?? "sha256:aaaa";
    const blankGenId = overrides?.blankGenId ?? "_:id2";
    const blankAssocId = overrides?.blankAssocId ?? "_:id1";

    const cmdRecord: Record<string, unknown> = {
        "prov:type": "inflexa:Command",
        "inflexa:command": "python3",
        "inflexa:args": "scripts/step_a.py",
        "inflexa:exitCode": { $: 0, type: "xsd:int" },
        "inflexa:durationMs": { $: cmdDurationMs, type: "xsd:int" },
    };
    if (overrides?.cmdStartTime !== undefined) cmdRecord["prov:startTime"] = overrides.cmdStartTime;

    const callRecord: Record<string, unknown> = {
        "prov:type": "inflexa:FileToolWrite",
        "inflexa:tool": "write_file",
        "inflexa:invocationId": "call_a_write",
    };
    if (overrides?.callEndTime !== undefined) callRecord["prov:endTime"] = overrides.callEndTime;

    const activityEntries: [string, Record<string, unknown>][] = [
        [actionId, { "prov:startTime": actionTime, "prov:endTime": actionTime, "prov:type": "inflexa:CreateAnalysis" }],
        [
            "inflexa:run-r1",
            {
                "prov:startTime": runStart,
                "prov:endTime": runEnd,
                "prov:type": "inflexa:Run",
                "inflexa:status": "completed",
                "inflexa:durationMs": { $: runDurationMs, type: "xsd:int" },
            },
        ],
        ["inflexa:cmd-r1-step-a-1", cmdRecord],
        ["inflexa:call-1", callRecord],
        [
            "inflexa:step-r1-step-a",
            {
                "prov:endTime": stepEnd,
                "prov:type": "inflexa:Step",
                "inflexa:status": "completed",
                "inflexa:durationMs": { $: stepDurationMs, type: "xsd:int" },
            },
        ],
    ];
    if (!overrides?.omitStepB) {
        activityEntries.push(
            [
                "inflexa:cmd-r1-step-b-1",
                {
                    "prov:type": "inflexa:Command",
                    "inflexa:command": "python3",
                    "inflexa:args": "scripts/step_b.py",
                    "inflexa:exitCode": { $: 0, type: "xsd:int" },
                    "inflexa:durationMs": { $: 42, type: "xsd:int" },
                },
            ],
            [
                "inflexa:step-r1-step-b",
                {
                    "prov:endTime": stepEnd,
                    "prov:type": "inflexa:Step",
                    "inflexa:status": "completed",
                    "inflexa:durationMs": { $: 1500, type: "xsd:int" },
                },
            ],
        );
    }
    if (overrides?.reverseActivityOrder) activityEntries.reverse();

    const entity: Record<string, Record<string, unknown>> = {
        "inflexa:analysis-a1": { "prov:type": "inflexa:Analysis", "inflexa:slug": "probe" },
        "inflexa:file-a": { "prov:type": "inflexa:File", "inflexa:path": "runs/r1/step-a/work/output/a.csv", "inflexa:hash": fileHash },
        "inflexa:file-b": { "prov:type": "inflexa:File", "inflexa:path": "runs/r1/step-b/work/output/b.csv", "inflexa:hash": "sha256:bbbb" },
    };
    if (overrides?.extraEntity) {
        entity["inflexa:file-extra"] = { "prov:type": "inflexa:File", "inflexa:path": "runs/r1/extra.csv", "inflexa:hash": "sha256:cccc" };
    }

    const used: Record<string, Record<string, unknown>> = {};
    if (!overrides?.omitCrossStepUsed) {
        used["inflexa:used-cmd-b-a"] = { "prov:activity": "inflexa:cmd-r1-step-b-1", "prov:entity": "inflexa:file-a" };
    }

    return JSON.stringify({
        prefix: { inflexa: "https://inflexa.ai/prov#" },
        entity,
        agent: { "inflexa:agent-anonymous": { "prov:type": "prov:Person" } },
        activity: Object.fromEntries(activityEntries),
        wasAssociatedWith: {
            [blankAssocId]: { "prov:activity": actionId, "prov:agent": "inflexa:agent-anonymous" },
        },
        wasGeneratedBy: {
            [blankGenId]: { "prov:entity": "inflexa:analysis-a1", "prov:activity": actionId, "prov:time": actionTime },
            "inflexa:gen-a": { "prov:entity": "inflexa:file-a", "prov:activity": "inflexa:cmd-r1-step-a-1" },
        },
        used,
    });
}

describe("isValidProvTimestamp (rule R5)", () => {
    test("accepts +00:00 ISO-8601 timestamps with zero fraction omitted or exact 6-digit non-zero fraction", () => {
        expect(isValidProvTimestamp("2026-12-17T16:06:22.447000+00:00")).toBe(true);
        expect(isValidProvTimestamp("2026-12-17T16:06:22+00:00")).toBe(true);
        expect(isValidProvTimestamp("2024-02-29T23:59:59.000001+00:00")).toBe(true);
    });

    test("rejects Z suffix, non-UTC offsets, rollover dates, and non-conforming fractional widths", () => {
        expect(isValidProvTimestamp("2026-12-17T16:06:22Z")).toBe(false);
        expect(isValidProvTimestamp("2026-12-17T16:06:22+02:00")).toBe(false);
        expect(isValidProvTimestamp("not-a-timestamp")).toBe(false);
        expect(isValidProvTimestamp("2026-13-01T00:00:00+00:00")).toBe(false);
        expect(isValidProvTimestamp("2026-02-29T00:00:00+00:00")).toBe(false);
        expect(isValidProvTimestamp("2026-02-30T00:00:00+00:00")).toBe(false);
        expect(isValidProvTimestamp("2026-02-31T00:00:00+00:00")).toBe(false);
        expect(isValidProvTimestamp("2026-12-17T16:06:22.1+00:00")).toBe(false);
        expect(isValidProvTimestamp("2026-12-17T16:06:22.000000+00:00")).toBe(false);
        expect(isValidProvTimestamp("2026-12-17T16:06:22.1234567+00:00")).toBe(false);
    });
});

describe("compareProvDocuments (rules R4, R5, R6)", () => {
    test("normalizes only permitted differences including lifecycle relation prov:time and blank-node ids", () => {
        const baseline = sampleProv();
        const recovered = sampleProv({
            actionId: "inflexa:action-01959999-ffff-7000-8000-ffffffffffff",
            actionTime: "2026-12-17T17:11:22.999000+00:00",
            runStart: "2026-12-17T17:11:23.100000+00:00",
            runEnd: "2026-12-17T17:11:39.900000+00:00",
            runDurationMs: 16800,
            stepEnd: "2026-12-17T17:11:30.400000+00:00",
            stepDurationMs: 6900,
            blankGenId: "_:id99",
            blankAssocId: "_:id42",
        });

        const diff = compareProvDocuments(baseline, recovered)._unsafeUnwrap();
        expect(diff.qnameEqual).toBe(true);
        expect(diff.canonicalBytesEqual).toBe(true);
        expect(diff.rawOrderBytesEqual).toBe(true);
        expect(diff.missingQNames).toEqual([]);
        expect(diff.extraQNames).toEqual([]);
        expect(diff.recordDiffs).toEqual([]);
        expect(diff.specViolations).toEqual([]);
    });

    test("preserves exact command durationMs and file hashes and reports attribute diffs", () => {
        const baseline = sampleProv({ cmdDurationMs: 42, fileHash: "sha256:aaaa" });
        const drifted = sampleProv({ cmdDurationMs: 99, fileHash: "sha256:cccc" });

        const diff = compareProvDocuments(baseline, drifted)._unsafeUnwrap();
        expect(diff.qnameEqual).toBe(true);
        expect(diff.canonicalBytesEqual).toBe(false);
        expect(diff.rawOrderBytesEqual).toBe(false);
        expect(diff.recordDiffs.map((d) => d.key)).toEqual(["activity:inflexa:cmd-r1-step-a-1", "entity:inflexa:file-a"]);
    });

    test("reports missing and extra QNames explicitly", () => {
        const baseline = sampleProv();
        const diverged = sampleProv({ omitStepB: true, extraEntity: true });

        const diff = compareProvDocuments(baseline, diverged)._unsafeUnwrap();
        expect(diff.qnameEqual).toBe(false);
        expect(diff.canonicalBytesEqual).toBe(false);
        expect(diff.missingQNames).toEqual(["activity:inflexa:cmd-r1-step-b-1", "activity:inflexa:step-r1-step-b"]);
        expect(diff.extraQNames).toEqual(["entity:inflexa:file-extra"]);
    });

    test("tracks insertion-order drift separately from canonical byte equality", () => {
        const baseline = sampleProv();
        const reordered = sampleProv({ reverseActivityOrder: true });

        const diff = compareProvDocuments(baseline, reordered)._unsafeUnwrap();
        expect(diff.qnameEqual).toBe(true);
        expect(diff.canonicalBytesEqual).toBe(true);
        expect(diff.rawOrderBytesEqual).toBe(false);
    });

    test("detects duplicate anonymous blank-node relations instead of collapsing them (rules R4, R6)", () => {
        const baseline = sampleProv();
        const duplicated = baseline.replace(
            '"inflexa:gen-a":',
            '"_:id999":{"prov:entity":"inflexa:analysis-a1","prov:activity":"inflexa:action-01950000-0000-7000-8000-0000000000aa","prov:time":"2026-12-17T16:05:00.456000+00:00"},"inflexa:gen-a":',
        );

        const diff = compareProvDocuments(baseline, duplicated)._unsafeUnwrap();
        expect(diff.qnameEqual).toBe(false);
        expect(diff.canonicalBytesEqual).toBe(false);
        expect(diff.rawOrderBytesEqual).toBe(false);
        expect(diff.extraQNames.length).toBe(1);
        expect(diff.extraQNames[0]).toEndWith("#2");
    });

    test("rejects formal timestamps on cmd, call, script, and clone activities as spec violations (rule R5)", () => {
        const baseline = sampleProv();
        const badCmd = sampleProv({ cmdStartTime: "2026-12-17T16:00:02+00:00" });
        const badCall = sampleProv({ callEndTime: "2026-12-17T16:00:02+00:00" });

        const cmdDiff = compareProvDocuments(baseline, badCmd)._unsafeUnwrap();
        expect(cmdDiff.canonicalBytesEqual).toBe(false);
        expect(cmdDiff.qnameEqual).toBe(false);
        expect(cmdDiff.specViolations).toContain("candidate: forbidden formal time `prov:startTime` on activity:inflexa:cmd-r1-step-a-1");

        const callDiff = compareProvDocuments(baseline, badCall)._unsafeUnwrap();
        expect(callDiff.canonicalBytesEqual).toBe(false);
        expect(callDiff.specViolations).toContain("candidate: forbidden formal time `prov:endTime` on activity:inflexa:call-1");

        const badCloneAndScript = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            activity: {
                "inflexa:clone-1": { "prov:startTime": "2026-12-17T16:00:01+00:00" },
                "inflexa:script-1": { "prov:endTime": "2026-12-17T16:00:01+00:00" },
            },
        });
        const norm = normalizeProvDocument(badCloneAndScript)._unsafeUnwrap();
        expect(norm.specViolations).toEqual([
            "forbidden formal time `prov:startTime` on activity:inflexa:clone-1",
            "forbidden formal time `prov:endTime` on activity:inflexa:script-1",
        ]);
    });

    test("rejects disallowed time slots, array-valued formal times, invalid durationMs, and malformed timestamps (rules R4, R5)", () => {
        const baseline = sampleProv();
        const badTime = sampleProv({ runStart: "2026-12-17T16:00:01Z" });
        const diff = compareProvDocuments(baseline, badTime)._unsafeUnwrap();
        expect(diff.canonicalBytesEqual).toBe(false);
        expect(diff.specViolations).toContain("candidate: invalid PROV timestamp `2026-12-17T16:00:01Z` on activity:inflexa:run-r1.prov:startTime");

        const badSlots = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            activity: {
                "inflexa:step-r1-step-a": {
                    "prov:startTime": "2026-12-17T16:00:01+00:00",
                    "prov:endTime": ["2026-12-17T16:00:02+00:00"],
                    "inflexa:durationMs": { $: -5, type: "xsd:int" },
                },
                "inflexa:cmd-r1-step-a-1": {
                    "prov:startTime": { $: "2026-12-17T16:00:01+00:00", type: "xsd:dateTime" },
                },
                "inflexa:action-": {
                    "prov:type": "inflexa:CreateAnalysis",
                },
            },
            wasAttributedTo: {
                "_:id1": {
                    "prov:entity": "inflexa:analysis-a1",
                    "prov:agent": "inflexa:agent-user-1",
                    "prov:time": "2026-12-17T16:00:01+00:00",
                },
            },
        });
        const norm = normalizeProvDocument(badSlots)._unsafeUnwrap();
        expect(norm.specViolations).toEqual([
            "empty lifecycle action id `inflexa:action-`",
            "invalid durationMs typed integer on activity:inflexa:step-r1-step-a",
            "array-valued formal time `prov:endTime` on activity:inflexa:step-r1-step-a",
            "unexpected formal time `prov:startTime` on activity:inflexa:step-r1-step-a",
            "forbidden formal time `prov:startTime` on activity:inflexa:cmd-r1-step-a-1",
            "unexpected formal time `prov:time` on wasAttributedTo:_:id1",
        ]);
    });

    test("surfaces prefix mismatches in recordDiffs and rejects undeclared action references (rules R4, R6)", () => {
        const base = JSON.stringify({ prefix: { inflexa: "https://inflexa.ai/prov#" }, entity: {} });
        const cand = JSON.stringify({ prefix: { inflexa: "https://evil.example/prov#" }, entity: {} });
        const diff = compareProvDocuments(base, cand)._unsafeUnwrap();
        expect(diff.canonicalBytesEqual).toBe(false);
        expect(diff.recordDiffs.map((d) => d.key)).toEqual(["prefix"]);

        const dangling = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            wasAssociatedWith: {
                "_:id1": { "prov:activity": "inflexa:action-undeclared", "prov:agent": "inflexa:agent-u1" },
            },
        });
        expect(normalizeProvDocument(dangling)._unsafeUnwrap().specViolations).toEqual([
            "undeclared lifecycle action id `inflexa:action-undeclared` on wasAssociatedWith:_:id1.prov:activity",
        ]);
    });

    test("accepts a run duration as a number and as canonical text, and refuses other text", () => {
        const violationsOf = ($: number | string): readonly string[] =>
            normalizeProvDocument(
                JSON.stringify({
                    prefix: { inflexa: "https://inflexa.ai/prov#" },
                    activity: { "inflexa:run-r1": { "inflexa:durationMs": { $, type: "xsd:int" } } },
                }),
            )._unsafeUnwrap().specViolations;
        for (const value of [0, 1500, "0", "1500"]) expect(violationsOf(value)).toEqual([]);
        for (const value of [-1, 1.5, "", "-1", "1.5", "1e3", " 42", "42\n", "007", "0x10"]) {
            expect(violationsOf(value)).toEqual(["invalid durationMs typed integer on activity:inflexa:run-r1"]);
        }
    });

    test("accepts the real prov-kernel golden document with zero spec violations", () => {
        const goldenPath = join(import.meta.dir, "..", "..", "..", "..", "prov-kernel", "src", "__fixtures__", "golden-document.json");
        const goldenJson = readFileSync(goldenPath, "utf8");
        const norm = normalizeProvDocument(goldenJson)._unsafeUnwrap();
        expect(norm.specViolations).toEqual([]);
        const selfCmp = compareProvDocuments(goldenJson, goldenJson)._unsafeUnwrap();
        expect(selfCmp.qnameEqual).toBe(true);
        expect(selfCmp.canonicalBytesEqual).toBe(true);
        expect(selfCmp.rawOrderBytesEqual).toBe(true);
    });

    test("returns structured parse errors on invalid JSON, missing prefix, or typed literals with extra keys", () => {
        expect(normalizeProvDocument("{")._unsafeUnwrapErr().type).toBe("invalid_json");
        expect(normalizeProvDocument(JSON.stringify({ entity: {} }))._unsafeUnwrapErr().type).toBe("invalid_schema");

        const extraTypedKey = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            activity: {
                "inflexa:cmd-r1-step-a-1": {
                    "inflexa:durationMs": { $: 42, type: "xsd:int", extra: "tampered" },
                },
            },
        });
        expect(normalizeProvDocument(extraTypedKey)._unsafeUnwrapErr().type).toBe("invalid_schema");
    });

    test("keeps non-relation _: identifiers and non-QName strings matching action ids exact", () => {
        const entityBlankA = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            entity: { "_:bad0": { "prov:type": "inflexa:File" } },
        });
        const entityBlankB = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            entity: { "_:bad1": { "prov:type": "inflexa:File" } },
        });
        const entityDiff = compareProvDocuments(entityBlankA, entityBlankB)._unsafeUnwrap();
        expect(entityDiff.qnameEqual).toBe(false);
        expect(entityDiff.canonicalBytesEqual).toBe(false);

        const pathWithActionIdA = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            activity: {
                "inflexa:action-aaa": { "prov:type": "inflexa:CreateAnalysis" },
            },
            entity: {
                "inflexa:file-1": { "inflexa:path": "inflexa:action-aaa" },
            },
        });
        const pathWithActionIdB = JSON.stringify({
            prefix: { inflexa: "https://inflexa.ai/prov#" },
            activity: {
                "inflexa:action-bbb": { "prov:type": "inflexa:CreateAnalysis" },
            },
            entity: {
                "inflexa:file-1": { "inflexa:path": "inflexa:action-bbb" },
            },
        });
        const pathDiff = compareProvDocuments(pathWithActionIdA, pathWithActionIdB)._unsafeUnwrap();
        expect(pathDiff.canonicalBytesEqual).toBe(false);
        expect(pathDiff.recordDiffs.map((d) => d.key)).toEqual(["entity:inflexa:file-1"]);
    });

    test("computeExpectedLaunchWindowMissingQNames excludes only the analysis_created records", () => {
        const norm = normalizeProvDocument(sampleProv())._unsafeUnwrap();
        const missing = computeExpectedLaunchWindowMissingQNames(norm.qnames, "a1");
        expect(missing).not.toContain("entity:inflexa:analysis-a1");
        expect(missing).not.toContain("agent:inflexa:agent-anonymous");
        expect(missing).not.toContain("activity:inflexa:action-<N1>");
        expect(missing).toContain("activity:inflexa:run-r1");
        expect(missing).toContain("activity:inflexa:step-r1-step-a");
        expect(missing).toContain("activity:inflexa:step-r1-step-b");
    });
});

describe("validateBaselineProv (rule R14)", () => {
    test("passes when baseline exercises file tools, both steps, commands, outputs, and cross-step used edge", () => {
        const validated = validateBaselineProv(sampleProv(), "a1", "r1");
        expect(validated.isOk()).toBe(true);
    });

    test("fails when cross-step used edge or step-b records are missing", () => {
        const noCrossEdge = validateBaselineProv(sampleProv({ omitCrossStepUsed: true }), "a1", "r1")._unsafeUnwrapErr();
        expect(noCrossEdge).toEqual(["baseline PROV missing cross-step `used` edge from step-b to runs/r1/step-a/work/output/a.csv"]);

        const noStepB = validateBaselineProv(sampleProv({ omitStepB: true }), "a1", "r1")._unsafeUnwrapErr();
        expect(noStepB).toContain("baseline PROV missing required record activity:inflexa:step-r1-step-b");
        expect(noStepB).toContain("baseline PROV missing step-b sandbox command (`activity:inflexa:cmd-r1-step-b-*`)");
    });
});
