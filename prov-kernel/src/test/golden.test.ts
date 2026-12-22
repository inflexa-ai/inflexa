import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ProvDocument } from "@inflexa-ai/tsprov";
import { buildDocumentModel, PROV_UNIFY_OPTIONS, type ProvDocumentModelInternal } from "../document.js";
import type { ProvActor, ProvModelId } from "../types.js";

/**
 * The golden document: a small, fully deterministic document built from fixed ids, fixed epoch-ms
 * timestamps, an injected fixed clock, and a counting action-id minter under the default digest,
 * compared BYTE-FOR-BYTE against the committed fixture. It guards cross-recorder drift — any
 * change to a QName derivation, a relation-id scheme, an attribute name, a time encoding, or the
 * unify semantics shows up here as a fixture diff, and an independent writer (e.g. a Go
 * implementation) can target the same fixture. Never uses `Date.now()` or a real clock.
 *
 * Deliberate coverage: the lifecycle builders and the generic lifecycle action, a user agent
 * (opaque id plus email), a resolved and an unresolved `scriptPath`, an empty `args` vector (no
 * `inflexa:args` attribute), all three `file_written` generation arms (`command`, `step`, and
 * `call` — the call once step-scoped and once thread-scoped), a plain-boolean `inflexa:isDir`, a
 * typed-int `inflexa:size`, and a non-zero-millisecond formal time. The session and report family
 * adds both session kinds (the conversation arm mints no entity), a parent thread, the four block
 * acts, a repeated `inflexa:source` attribute, and the version entity with its specialization. The
 * plan approval carries a payload time that precedes the start of its run, and the run `wasInformedBy` it. A
 * download adds the source entities, and a file that derives from each one. One of its files has a size above
 * the range of `xsd:int`. The input is removed and added again, thus its attribution occurs two times with equal content.
 */

const user: ProvActor = { kind: "user", id: "u-42", email: "golden@example.com" };
const system: ProvActor = { kind: "system", label: "golden-host", version: "1.0.0", commit: "deadbeef" };
const model: ProvModelId = "anthropic/golden-model";

function makeModel(): ProvDocumentModelInternal {
    let actionN = 0;
    return buildDocumentModel({
        now: () => new Date(1_699_999_999_500),
        mintActionId: () => `golden-${++actionN}`,
    });
}

/** The events of the golden document in order, one function for each append. */
function goldenHistory(m: ProvDocumentModelInternal): ((doc: ProvDocument) => void)[] {
    const input = { path: "data/inputs/counts.csv", isDir: false, anchorId: "anchor-1" };
    const step = { runId: "r1", stepId: "s1" };
    const block = { threadId: "t-report", blockId: "b-1", blockKind: "chart" };
    return [
        (doc) => m.appendCreation(doc, "a-golden", user),
        (doc) => m.appendInputAdded(doc, "a-golden", user, input, null),
        (doc) => m.appendLifecycleAction(doc, "a-golden", user, "inflexa:HostDefinedAction"),
        (doc) => m.appendRunStarted(doc, "a-golden", system, { runId: "r1", planSummary: "golden plan", startedAtMs: 1_700_000_000_000 }),
        (doc) =>
            m.appendCommandExecuted(
                doc,
                "a-golden",
                system,
                step,
                {
                    kind: "command",
                    command: "python run.py",
                    args: ["--seed", "42"],
                    exitCode: 0,
                    durationMs: 1200,
                    scriptPath: "runs/r1/s1/scripts/run.py",
                    outputs: [
                        { path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb" },
                        { path: "runs/r1/s1/scripts/run.py", hash: "sha256:ccc" },
                    ],
                    inputs: [{ path: "data/inputs/counts.csv", hash: "sha256:aaa", source: "input", fileId: "file-1" }],
                },
                model,
            ),
        (doc) =>
            m.appendCommandExecuted(
                doc,
                "a-golden",
                system,
                step,
                {
                    kind: "command",
                    command: "Rscript analyze.R",
                    args: [],
                    exitCode: 1,
                    scriptPath: "runs/r1/s1/scripts/analyze.R",
                    outputs: [{ path: "runs/r1/s1/output/plot.png", hash: "sha256:eee" }],
                    inputs: [],
                },
                model,
            ),
        (doc) =>
            m.appendFileWritten(
                doc,
                "a-golden",
                system,
                { path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb", size: 10, producer: "command" },
                "command",
                model,
            ),
        (doc) =>
            m.appendFileWritten(
                doc,
                "a-golden",
                system,
                { path: "runs/r1/s1/logs/run.log", hash: "sha256:ddd", size: 3, producer: "command" },
                "step",
                model,
                undefined,
                step,
            ),
        (doc) =>
            m.appendFileWritten(
                doc,
                "a-golden",
                system,
                { path: "runs/r1/s1/output/notes.md", hash: "sha256:fff", size: 7, producer: "file_tool" },
                "call",
                model,
                { invocationId: "call-77", tool: "write_file" },
                step,
            ),
        (doc) =>
            m.appendFileWritten(doc, "a-golden", system, { path: "notes/summary.md", hash: "sha256:ggg", size: 9, producer: "file_tool" }, "call", model, {
                invocationId: "call-42",
                tool: "edit_file",
                threadId: "t-chat",
            }),
        (doc) => m.appendInputUsed(doc, "a-golden", system, step, { path: "data/inputs/counts.csv", hash: "sha256:aaa", source: "input", fileId: "file-1" }),
        (doc) =>
            m.appendStepCompleted(
                doc,
                "a-golden",
                system,
                { runId: "r1", stepId: "s1", status: "completed", completedAtMs: 1_700_000_100_123, durationMs: 100_000 },
                model,
            ),
        (doc) => m.appendRunCompleted(doc, "a-golden", system, { runId: "r1", status: "completed", completedAtMs: 1_700_000_200_000, durationMs: 200_000 }),
        (doc) => m.appendSessionCreated(doc, "a-golden", user, { threadId: "t-chat", kind: "conversation" }, model),
        (doc) => m.appendSessionCreated(doc, "a-golden", user, { threadId: "t-report", kind: "report", parentThreadId: "t-chat" }, model),
        (doc) => m.appendReportBlockAdded(doc, "a-golden", user, block, model),
        (doc) => m.appendReportBlockChanged(doc, "a-golden", user, block, model),
        (doc) => m.appendReportBlockMoved(doc, "a-golden", user, block, model),
        (doc) => m.appendReportBlockRemoved(doc, "a-golden", user, block, model),
        (doc) => m.appendReportTitleSet(doc, "a-golden", user, { threadId: "t-report", title: "Golden Report" }, model),
        (doc) =>
            m.appendReportDerivationRun(
                doc,
                "a-golden",
                user,
                {
                    threadId: "t-report",
                    outputPath: "reports/t-report/tables/counts.csv",
                    outputHash: "sha256:111",
                    scriptHash: "sha256:222",
                    sources: [
                        { path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb" },
                        { path: "data/inputs/counts.csv", hash: "sha256:aaa" },
                    ],
                },
                model,
            ),
        (doc) => m.appendReportPreviewed(doc, "a-golden", user, { threadId: "t-report", documentHash: "sha256:333" }, model),
        (doc) => m.appendReportVersionRecorded(doc, "a-golden", user, { threadId: "t-report", versionId: "v-1", replaced: false }, model),
        (doc) => m.appendPlanApproved(doc, "a-golden", user, { threadId: "t-chat", planId: "pln-0000000a", runId: "r1", approvedAtMs: 1_699_999_999_900 }),
        (doc) =>
            m.appendFilesDownloaded(
                doc,
                "a-golden",
                user,
                {
                    invocationId: "call-download",
                    threadId: "t-chat",
                    files: [
                        {
                            path: "/project/s1/downloads/github.com/acme/pipelines@0a1b2c3d/rnaseq/de.R",
                            hash: "sha256:444",
                            size: 30,
                            source: { kind: "repository", host: "github.com", repository: "acme/pipelines", commit: "0a1b2c3d", path: "rnaseq/de.R" },
                        },
                        {
                            path: "/project/s1/downloads/GSE1/GSE1.txt.gz",
                            hash: "sha256:555",
                            size: 3_000_000_000,
                            source: { kind: "geo", accession: "GSE1", url: "https://example.org/GSE1/GSE1.txt.gz" },
                        },
                    ],
                },
                model,
            ),
        (doc) => m.appendInputRemoved(doc, "a-golden", user, input),
        (doc) => m.appendInputAdded(doc, "a-golden", user, input, null),
    ];
}

const subject = { analysisId: "a-golden", name: "Golden Analysis", slug: "golden-analysis" };

function buildGoldenDocument(): ProvDocument {
    const m = makeModel();
    const doc = m.freshDocument(subject);
    for (const append of goldenHistory(m)) append(doc);
    return doc;
}

const fixture = readFileSync(new URL("../__fixtures__/golden-document.json", import.meta.url), "utf8");

describe("golden document", () => {
    test("the deterministic document serializes to the committed fixture bytes", () => {
        const json = buildGoldenDocument().unified(PROV_UNIFY_OPTIONS).serialize("json");
        expect(json).toBe(fixture);
    });

    test("building the document twice yields identical bytes", () => {
        const a = buildGoldenDocument().unified(PROV_UNIFY_OPTIONS).serialize("json");
        const b = buildGoldenDocument().unified(PROV_UNIFY_OPTIONS).serialize("json");
        expect(a).toBe(b);
    });

    test("a snapshot at each point of the history plus the tail gives the bytes of the whole history", () => {
        const whole = buildGoldenDocument().unified(PROV_UNIFY_OPTIONS).serialize("json");
        const events = goldenHistory(makeModel()).length;
        for (let point = 0; point <= events; point++) {
            const m = makeModel();
            const history = goldenHistory(m);
            const head = m.freshDocument(subject);
            for (const append of history.slice(0, point)) append(head);
            const doc = m.loadDocument(subject, head.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();
            for (const append of history.slice(point)) append(doc);
            expect({ point, json: doc.unified(PROV_UNIFY_OPTIONS).serialize("json") }).toEqual({ point, json: whole });
        }
    });
});
