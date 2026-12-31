import { createProvDocumentModel } from "../document.js";
import { applyProvEventDelta, type ProvEvent } from "../events.js";
import type { FoldEntry } from "../fold.js";
import { keepAllTexts, type PhiFilter } from "../phi_filter.js";
import type { ProvActor, ProvModelId } from "../types.js";

/** The events of the golden document. The golden test and the tests of the fold read them. */

export const GOLDEN_ANALYSIS = "a-golden";
export const GOLDEN_NAMES = { name: "Golden Analysis", slug: "golden-analysis" };
export const goldenUser: ProvActor = { kind: "user", id: "u-42" };
const system: ProvActor = { kind: "system", label: "golden-host", version: "1.0.0", commit: "deadbeef" };
const model: ProvModelId = "anthropic/golden-model";

const bySystem = { analysisId: GOLDEN_ANALYSIS, actor: system };
const byUser = { analysisId: GOLDEN_ANALYSIS, actor: goldenUser };
const step = { runId: "r1", stepId: "s1" };
const block = { threadId: "t-report", blockId: "b-1", blockKind: "chart" };

export const goldenEvents: ProvEvent[] = [
    { type: "analysis_created", ...byUser },
    { type: "run_started", ...bySystem, run: { runId: "r1", planSummary: "golden plan", startedAtMs: 1_700_000_000_000 } },
    {
        type: "command_executed",
        ...bySystem,
        step,
        model,
        command: {
            kind: "command",
            command: "python run.py",
            args: ["--seed", "42", "--title", "it's a run", ""],
            exitCode: 0,
            durationMs: 1200,
            scriptPath: "runs/r1/s1/scripts/run.py",
            outputs: [
                { path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb" },
                { path: "runs/r1/s1/scripts/run.py", hash: "sha256:ccc" },
            ],
            inputs: [{ path: "data/inputs/counts.csv", hash: "sha256:aaa", source: "input", fileId: "file-1" }],
        },
    },
    {
        type: "command_executed",
        ...bySystem,
        step,
        model,
        command: {
            kind: "command",
            command: "Rscript analyze.R",
            args: [],
            exitCode: 1,
            scriptPath: "runs/r1/s1/scripts/analyze.R",
            outputs: [{ path: "runs/r1/s1/output/plot.png", hash: "sha256:eee" }],
            inputs: [],
        },
    },
    {
        type: "file_written",
        ...bySystem,
        model,
        generation: "command",
        file: { path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb", size: 10, producer: "command" },
    },
    {
        type: "file_written",
        ...bySystem,
        model,
        generation: "step",
        step,
        file: { path: "runs/r1/s1/logs/run.log", hash: "sha256:ddd", size: 3, producer: "command" },
    },
    {
        type: "file_written",
        ...bySystem,
        model,
        generation: "call",
        step,
        call: { invocationId: "call-77", tool: "write_file" },
        file: { path: "runs/r1/s1/output/notes.md", hash: "sha256:fff", size: 7, producer: "file_tool" },
    },
    {
        type: "file_written",
        ...bySystem,
        model,
        generation: "call",
        call: { invocationId: "call-42", tool: "edit_file", threadId: "t-chat" },
        file: { path: "notes/summary.md", hash: "sha256:ggg", size: 9, producer: "file_tool" },
    },
    { type: "input_used", ...bySystem, step, input: { path: "data/inputs/counts.csv", hash: "sha256:aaa", source: "input", fileId: "file-1" } },
    { type: "step_completed", ...bySystem, model, outcome: { ...step, status: "completed", completedAtMs: 1_700_000_100_123, durationMs: 100_000 } },
    { type: "run_completed", ...bySystem, outcome: { runId: "r1", status: "completed", completedAtMs: 1_700_000_200_000, durationMs: 200_000 } },
    { type: "session_created", ...byUser, model, session: { threadId: "t-chat", kind: "conversation" } },
    { type: "session_created", ...byUser, model, session: { threadId: "t-report", kind: "report", parentThreadId: "t-chat" } },
    { type: "report_block_added", ...byUser, model, block },
    { type: "report_block_changed", ...byUser, model, block },
    { type: "report_block_moved", ...byUser, model, block },
    { type: "report_block_removed", ...byUser, model, block },
    { type: "report_title_set", ...byUser, model, title: { threadId: "t-report", title: "Golden Report" } },
    {
        type: "report_derivation_run",
        ...byUser,
        model,
        derivation: {
            threadId: "t-report",
            outputPath: "reports/t-report/tables/counts.csv",
            outputHash: "sha256:111",
            scriptHash: "sha256:222",
            sources: [
                { path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb" },
                { path: "data/inputs/counts.csv", hash: "sha256:aaa" },
            ],
        },
    },
    { type: "report_previewed", ...byUser, model, preview: { threadId: "t-report", documentHash: "sha256:333" } },
    { type: "report_version_recorded", ...byUser, model, version: { threadId: "t-report", versionId: "v-1", replaced: false } },
    { type: "plan_approved", ...byUser, approval: { threadId: "t-chat", planId: "pln-0000000a", runId: "r1", approvedAtMs: 1_699_999_999_900 } },
    {
        type: "files_downloaded",
        ...byUser,
        model,
        download: {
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
    },
];

/** The golden history in a log: a recorder gives an identity to each file that has the source of its download. */
export const goldenLogEvents: ProvEvent[] = goldenEvents.map((event) =>
    event.type === "files_downloaded"
        ? { ...event, download: { ...event.download, files: event.download.files.map((file) => ({ ...file, identity: { version: "version:1" } })) } }
        : event,
);

/** The event types and the attributes that the golden document does not have. Only the corpus of the fold holds their bytes. */
export const otherEvents: ProvEvent[] = [
    {
        type: "report_previewed",
        analysisId: GOLDEN_ANALYSIS,
        actor: { kind: "anonymous" },
        model,
        preview: { threadId: "t-report", documentHash: "sha256:334" },
    },
    {
        type: "command_executed",
        ...bySystem,
        step,
        model,
        command: { kind: "command", command: "python missing.py", exitCode: 2, scriptPath: "runs/r1/s1/scripts/missing.py", outputs: [], inputs: [] },
    },
    {
        type: "file_written",
        ...bySystem,
        model,
        generation: "call",
        step,
        call: {
            invocationId: "call-78",
            tool: "render_template",
            template: {
                template: "tpl-deseq2-two-group@1.0.0",
                label: "DESeq2, two groups",
                method: { id: "deseq2", label: "DESeq2" },
                snapshot: "sha256:666",
                settings: [
                    { name: "alpha", value: 0.05, source: "plan", lines: [3, 9] },
                    { name: "condition", value: "treated", source: "plan" },
                ],
                overrides: [{ slot: "alpha", reason: "a small study" }],
                environmentMatch: "exact",
            },
        },
        file: { path: "runs/r1/s1/scripts/deseq2.R", hash: "sha256:777", size: 12, producer: "file_tool" },
    },
    {
        type: "input_used",
        ...bySystem,
        step,
        input: {
            path: "/project/s1/genes.gtf",
            hash: "sha256:888",
            source: "project",
            analysisId: "a-earlier",
        },
    },
    {
        type: "script_run",
        ...byUser,
        model,
        script: {
            invocationId: "call-script",
            threadId: "t-chat",
            script: { path: "conversation-sessions/t-chat/scripts/call-script.js", hash: "sha256:999", size: 40 },
            reads: [{ path: "runs/r1/s1/output/result.csv", hash: "sha256:bbb" }],
            writes: [{ path: "conversation-sessions/t-chat/derived/top.csv", hash: "sha256:aa1", size: 12 }],
            tools: ["write_derived", "read_table", "write_derived"],
            ok: true,
        },
    },
    {
        type: "files_downloaded",
        ...byUser,
        model,
        download: {
            invocationId: "call-dataset",
            threadId: "t-chat",
            files: [
                {
                    path: "/project/s1/downloads/reference.tsv",
                    hash: "sha256:aa2",
                    identity: { version: "version:1" },
                    size: 5,
                    source: { kind: "dataset", name: "reference", version: "2026-01", url: "https://example.org/reference.tsv" },
                },
            ],
        },
    },
    { type: "report_version_recorded", ...byUser, model, version: { threadId: "t-report", versionId: "v-2", replaced: false } },
    { type: "report_version_recorded", ...byUser, model, version: { threadId: "t-report", versionId: "v-2", replaced: true } },
];

const callKey = (digit: string): string => digit.repeat(64);
const madeInRun = { analysisId: GOLDEN_ANALYSIS, runId: "r1" };
const reference = { path: "/project/s1/genes.gtf", identity: { version: "version:7" } } as const;

/** The events and the attributes that only the recorder of a log gives. */
export const logEvents: ProvEvent[] = [
    { type: "run_started", ...bySystem, run: { runId: "r1", startedAtMs: 1_700_000_000_000, folders: ["/project/s1", "/project/s2"] } },
    {
        type: "command_executed",
        ...bySystem,
        step,
        model,
        command: {
            kind: "command",
            callKey: callKey("1"),
            command: "Rscript de.R",
            exitCode: 0,
            programs: ["sh", "Rscript", "sh"],
            scriptPath: "runs/r1/s1/scripts/de.R",
            outputs: [
                { path: "runs/r1/s1/output/de.csv", hash: "sha256:0000000000000000000000000000000000000000000000000000000000000b01", identity: madeInRun },
            ],
            inputs: [
                {
                    path: "runs/r1/s1/scripts/de.R",
                    hash: "sha256:0000000000000000000000000000000000000000000000000000000000000b02",
                    identity: { ...madeInRun, version: "sha256:0000000000000000000000000000000000000000000000000000000000000b02" },
                    read: { digest: "sha256:0000000000000000000000000000000000000000000000000000000000000b02" },
                    source: "own",
                },
                { ...reference, source: "project" },
            ],
        },
    },
    {
        type: "command_executed",
        ...bySystem,
        step,
        model,
        command: { kind: "command", callKey: callKey("2"), command: "ls", exitCode: 0, programs: "unknown", outputs: [], inputs: [] },
    },
    {
        type: "file_written",
        ...bySystem,
        model,
        generation: "command",
        file: {
            path: "runs/r1/s1/output/de.csv",
            hash: "sha256:0000000000000000000000000000000000000000000000000000000000000b01",
            identity: madeInRun,
            size: 20,
            producer: "command",
        },
    },
    {
        type: "input_used",
        ...bySystem,
        step,
        input: {
            ...reference,
            read: {
                ranges: {
                    unit: "bytes",
                    spans: [
                        [0, 262_143],
                        [524_288, 600_000],
                    ],
                },
                digest: "sha256:0000000000000000000000000000000000000000000000000000000000000b03",
            },
            source: "project",
        },
    },
    {
        type: "input_used",
        ...bySystem,
        step,
        input: {
            path: "/project/s1/samples.csv",
            identity: { version: "unknown:r1/s1" },
            read: { unidentified: "version-changed" },
            source: "project",
        },
    },
    { type: "step_reads", ...bySystem, step, reads: "complete" },
    {
        type: "step_completed",
        ...bySystem,
        model: ["anthropic/golden-model", "openai/golden-fallback"],
        outcome: { ...step, status: "completed", completedAtMs: 1_700_000_100_000 },
    },
    { type: "session_created", ...byUser, session: { threadId: "t-chat", kind: "conversation" } },
    {
        type: "file_read",
        ...byUser,
        model,
        call: { invocationId: "call-1", callKey: callKey("3"), startedAtMs: 1_700_000_210_000, tool: "read_pdf", threadId: "t-chat" },
        input: {
            path: "runs/r1/s1/output/report.pdf",
            identity: madeInRun,
            read: { version: "version:8", ranges: { unit: "pages", spans: [[2, 4]] } },
            source: "artifact",
        },
    },
    {
        type: "file_written",
        ...byUser,
        model,
        generation: "call",
        call: { invocationId: "call-1", callKey: callKey("4"), startedAtMs: 1_700_000_220_000, tool: "write_file", threadId: "t-chat" },
        file: {
            path: "notes/summary.md",
            hash: "sha256:0000000000000000000000000000000000000000000000000000000000000b04",
            identity: { analysisId: GOLDEN_ANALYSIS, version: "sha256:0000000000000000000000000000000000000000000000000000000000000b04" },
            size: 9,
            producer: "file_tool",
        },
    },
    {
        type: "script_run",
        ...byUser,
        model,
        script: {
            invocationId: "call-2",
            callKey: callKey("5"),
            startedAtMs: 1_700_000_230_000,
            threadId: "t-chat",
            script: {
                path: "conversation-sessions/t-chat/scripts/call-2.js",
                hash: "sha256:0000000000000000000000000000000000000000000000000000000000000b05",
                identity: { analysisId: GOLDEN_ANALYSIS, version: "sha256:0000000000000000000000000000000000000000000000000000000000000b05" },
                read: { digest: "sha256:0000000000000000000000000000000000000000000000000000000000000b05" },
                size: 40,
            },
            reads: [
                {
                    ...reference,
                    read: { ranges: { unit: "bytes", spans: [[0, 9]] }, digest: "sha256:0000000000000000000000000000000000000000000000000000000000000b06" },
                    source: "project",
                },
                {
                    ...reference,
                    read: { ranges: { unit: "bytes", spans: [[20, 29]] }, digest: "sha256:0000000000000000000000000000000000000000000000000000000000000b08" },
                    source: "project",
                },
            ],
            writes: [
                {
                    path: "conversation-sessions/t-chat/derived/genes.csv",
                    hash: "sha256:0000000000000000000000000000000000000000000000000000000000000b07",
                    identity: { analysisId: GOLDEN_ANALYSIS, version: "sha256:0000000000000000000000000000000000000000000000000000000000000b07" },
                    size: 12,
                },
            ],
            tools: ["read_text", "write_derived"],
            ok: true,
        },
    },
    {
        type: "files_downloaded",
        ...bySystem,
        model,
        download: {
            invocationId: "call-3",
            callKey: callKey("6"),
            startedAtMs: 1_700_000_050_000,
            step,
            files: [
                {
                    path: "/project/s1/downloads/reference.tsv",
                    identity: { version: "version:1" },
                    size: 5,
                    source: { kind: "url", url: "https://example.org/reference.tsv" },
                },
            ],
        },
    },
    // A second call that writes the bytes of the first one.
    {
        type: "file_written",
        ...byUser,
        model,
        generation: "call",
        call: { invocationId: "call-1", callKey: callKey("7"), startedAtMs: 1_700_000_240_000, tool: "write_file", threadId: "t-chat" },
        file: {
            path: "notes/summary.md",
            hash: "sha256:0000000000000000000000000000000000000000000000000000000000000b04",
            identity: { analysisId: GOLDEN_ANALYSIS, version: "sha256:0000000000000000000000000000000000000000000000000000000000000b04" },
            size: 9,
            producer: "file_tool",
        },
    },
    {
        type: "input_used",
        ...bySystem,
        step,
        input: {
            path: "/project/s1/downloads/GSE2.txt.gz",
            identity: { version: "version:2" },
            source: "project",
            download: { kind: "geo", accession: "GSE2", url: "https://example.org/GSE2.txt.gz" },
        },
    },
    // One model answered in place of another one, and nobody recorded a third one.
    {
        type: "step_completed",
        ...bySystem,
        model: ["openai/golden-fallback", null],
        askedModel: model,
        outcome: { runId: "r1", stepId: "s2", status: "completed", completedAtMs: 1_700_000_110_000 },
    },
];

/** The entry of an event, as a recorder makes it: the action id and the clock come from the event. */
export function entryOf(event: ProvEvent, scope: string, order: number, phiFilter: PhiFilter = keepAllTexts): FoldEntry {
    const eventId = `${scope}/${String(order)}`;
    const recorder = createProvDocumentModel({
        mintActionId: () => eventId.replace(/[^a-z0-9]+/g, "-"),
        now: () => new Date(1_700_000_300_000 + order * 1000),
    });
    const names = event.type === "analysis_created" ? GOLDEN_NAMES : {};
    return { eventId, scope, order, delta: applyProvEventDelta(recorder, event, phiFilter, names)._unsafeUnwrap() };
}

const leaveOut = (): "leave-out" => "leave-out";
/** The filter of a host whose log holds no text. */
export const keepNoText: PhiFilter = {
    version: "1.2.0",
    decide: {
        "inflexa:args": leaveOut,
        "inflexa:command": leaveOut,
        "inflexa:name": leaveOut,
        "inflexa:planSummary": leaveOut,
        "inflexa:slug": leaveOut,
        "inflexa:templateLabel": leaveOut,
        "inflexa:templateOverrides": leaveOut,
        "inflexa:templateSettings": leaveOut,
        "inflexa:title": leaveOut,
        "inflexa:url": leaveOut,
        "prov:label": leaveOut,
    },
};

/** A file whose download passed one filter and whose read passed another one, and a command with no text. */
export const filterEntries = (): FoldEntry[] => {
    const file = { path: "/project/s1/downloads/reference.tsv", identity: { version: "version:1" } } as const;
    const source = { kind: "url", url: "https://example.org/reference.tsv" } as const;
    const downloaded: ProvEvent = {
        type: "files_downloaded",
        ...byUser,
        model,
        download: { invocationId: "call-1", callKey: callKey("a"), threadId: "t-chat", files: [{ ...file, size: 5, source }] },
    };
    const executed: ProvEvent = {
        type: "command_executed",
        ...bySystem,
        model,
        step,
        command: {
            kind: "command",
            callKey: callKey("b"),
            command: "Rscript",
            args: ["de.R"],
            exitCode: 0,
            programs: ["Rscript", "samtools", "samtools"],
            outputs: [],
            inputs: [{ ...file, source: "project", download: source }],
        },
    };
    return [entryOf(downloaded, "chat:t-chat", 0), entryOf(executed, "run:r1", 0, keepNoText)];
};

const RUN_EVENTS: ReadonlySet<ProvEvent["type"]> = new Set([
    "run_started",
    "command_executed",
    "file_written",
    "input_used",
    "step_reads",
    "step_completed",
    "run_completed",
]);

const entriesOf = (events: ProvEvent[]): FoldEntry[] =>
    events.map((event, order) => entryOf(event, RUN_EVENTS.has(event.type) ? "run:r1" : "chat:t-chat", order));

export const goldenEntries = (): FoldEntry[] => entriesOf(goldenLogEvents);
export const otherEntries = (): FoldEntry[] => entriesOf(otherEvents);
export const logEntries = (): FoldEntry[] => entriesOf(logEvents);
