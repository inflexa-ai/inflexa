/**
 * `feedExecFrame` contract tests — no live sandbox. A synthetic
 * `ExecResult.provenance` frame is fed into a real `ProvenanceCollector`
 * and the resulting records/data-inputs are asserted.
 */

import { describe, expect, test } from "bun:test";

import { ProvenanceCollector } from "../collector.js";
import { feedExecFrame, framePaths } from "../exec-frame.js";
import type { Logger, LogFields } from "../../lib/logger.js";
import type { ProvenanceFrame } from "../../sandbox/types.js";
import { presentAt } from "../../lib/present.js";

const MOUNT = "/a1";

/** The inputs of a step whose one command read `path`. */
function refsOfRead(path: string): ReturnType<ProvenanceCollector["getTrackedInputs"]> {
    const collector = new ProvenanceCollector({ stepId: "s", runId: "r" });
    feedExecFrame({
        callId: "c1",
        by: { model: "test-model" },
        collector,
        mountRoot: MOUNT,
        command: ["python3", "scripts/x.py"],
        exitCode: 0,
        durationMs: 5,
        provenance: { disabled: false, reads: [{ path, layers: ["python"] }], writes: [], deletes: [] },
    });
    return collector.getTrackedInputs();
}

describe("feedExecFrame", () => {
    test("data read + output write yields a command record with an analysis input + script", () => {
        const collector = new ProvenanceCollector({ stepId: "tmm", runId: "run-001" });
        collector.setInputFileIdMap(new Map([["data/inputs/Lab/counts.csv", "uuid-1"]]));

        const provenance: ProvenanceFrame = {
            disabled: false,
            reads: [{ path: "/a1/data/inputs/Lab/counts.csv", layers: ["python"] }],
            writes: [{ path: "/a1/runs/run-001/tmm/output/tmm.csv", layers: ["inotify"] }],
            deletes: [],
        };

        feedExecFrame({
            callId: "c1",
            by: { model: "test-model" },
            collector,
            mountRoot: MOUNT,
            command: ["python3", "scripts/tmm.py"],
            scriptPath: "runs/run-001/tmm/scripts/tmm.py",
            exitCode: 0,
            durationMs: 1200,
            provenance,
        });

        const records = collector.getRecords();
        expect(records).toHaveLength(1);
        const rec = presentAt(records, 0);
        expect(rec.outputPath).toBe("output/tmm.csv");
        expect(rec.producer.type).toBe("command");
        expect(rec.scriptPath).toBe("runs/run-001/tmm/scripts/tmm.py");
        expect(rec.inputs).toHaveLength(1);
        expect(presentAt(rec.inputs, 0).source).toBe("input");
        expect(presentAt(rec.inputs, 0).path).toBe("/a1/data/inputs/Lab/counts.csv");

        const dataInputs = collector.getAnalysisInputs();
        expect(dataInputs).toHaveLength(1);
        expect(presentAt(dataInputs, 0).fileId).toBe("uuid-1");
    });

    test("the act holds each path one time with each of its layers, and the paths of the frame hold a removed one too", () => {
        const collector = new ProvenanceCollector({ stepId: "s", runId: "r" });
        const provenance: ProvenanceFrame = {
            disabled: false,
            reads: [
                { path: "/a1/runs/r/s/x.csv", layers: ["inotify"] },
                { path: "/a1/runs/r/s/./x.csv", layers: ["python", "inotify"] },
            ],
            writes: [{ path: "/a1/runs/r/s/y.csv", layers: ["preload"] }],
            deletes: [{ path: "/a1/runs/r/s/z.csv", layers: ["inotify"] }],
        };
        const looks = { "runs/r/s/x.csv": "file:1" } as const;

        const command = ["python3", "x.py"];
        feedExecFrame({ callId: "c1", by: { model: "test-model" }, collector, mountRoot: MOUNT, command, exitCode: 0, durationMs: 5, provenance, looks });

        expect(framePaths(MOUNT, provenance)).toEqual(["runs/r/s/x.csv", "runs/r/s/y.csv", "runs/r/s/z.csv"]);
        expect(collector.getActs()).toMatchObject([
            {
                looks,
                files: {
                    reads: [{ path: "runs/r/s/x.csv", layers: ["inotify", "python"] }],
                    writes: [{ path: "runs/r/s/y.csv", layers: ["preload"] }],
                },
            },
        ]);
    });

    test("records no script when the caller resolved none, and never guesses one from the argv", () => {
        const collector = new ProvenanceCollector({ stepId: "tmm", runId: "run-001" });

        feedExecFrame({
            callId: "c1",
            by: { model: "test-model" },
            collector,
            mountRoot: MOUNT,
            command: ["python3", "scripts/tmm.py"],
            exitCode: 0,
            durationMs: 1,
            provenance: { disabled: false, reads: [], writes: [{ path: "/a1/runs/run-001/tmm/output/tmm.csv", layers: ["inotify"] }], deletes: [] },
        });

        expect(presentAt(collector.getRecords(), 0).scriptPath).toBeNull();
    });

    test("a script outside the analysis is in the act and not in the record", () => {
        const collector = new ProvenanceCollector({ stepId: "tmm", runId: "run-001" });
        const scriptPath = "/project/root-1/de.R";
        const provenance = { disabled: false, reads: [], writes: [{ path: "/a1/runs/run-001/tmm/output/de.csv", layers: ["inotify"] }], deletes: [] };

        const call = { callId: "c1", by: { model: "test-model" }, collector, mountRoot: MOUNT, command: ["Rscript", scriptPath], exitCode: 0, durationMs: 1 };
        feedExecFrame({ ...call, scriptPath, provenance });

        expect(collector.getActs()).toMatchObject([{ scriptPath }]);
        expect(collector.getRecords().map((record) => record.scriptPath)).toEqual([null]);
    });

    test("a read of a dependency is classified by step metadata", () => {
        const collector = new ProvenanceCollector({
            stepId: "de",
            runId: "run-002",
            dependsOn: ["qc"],
        });

        feedExecFrame({
            callId: "c1",
            by: { model: "test-model" },
            collector,
            mountRoot: "/a1",
            command: ["Rscript", "scripts/de.R"],
            exitCode: 0,
            durationMs: 50,
            provenance: {
                disabled: false,
                reads: [{ path: "/a1/runs/run-002/qc/output/qc.csv", layers: ["inotify"] }],
                writes: [{ path: "/a1/runs/run-002/de/output/de.csv", layers: ["inotify"] }],
                deletes: [],
            },
        });

        const rec = presentAt(collector.getRecords(), 0);
        expect(presentAt(rec.inputs, 0).source).toBe("artifact");
        expect(presentAt(rec.inputs, 0).stepId).toBe("qc");
        expect(presentAt(rec.inputs, 0).runId).toBe("run-002");
    });

    test("a read outside the mount keeps its own name on the ref", () => {
        // A path no hook should have let through. Prepending the mount root
        // would forge the in-tree name `/a1/etc/passwd`, and reconcile
        // (`attestInputs`) would judge the wrong path.
        const refs = refsOfRead("/etc/passwd");
        expect(refs).toHaveLength(1);
        expect(presentAt(refs, 0).path).toBe("/etc/passwd");
    });

    test("separators doubled at the mount boundary collapse to the canonical name", () => {
        // POSIX-wise `/a1//data/x.csv` names `/a1/data/x.csv`; the ref must land
        // on the canonical form so it maps into the host tree and dedups.
        const refs = refsOfRead("/a1//data/inputs/Lab/counts.csv");
        expect(refs).toHaveLength(1);
        expect(presentAt(refs, 0).path).toBe("/a1/data/inputs/Lab/counts.csv");
        expect(presentAt(refs, 0).source).toBe("input");
    });

    test("missing frame degrades to no inputs without throwing", () => {
        const collector = new ProvenanceCollector({ stepId: "s", runId: "r" });
        expect(() =>
            feedExecFrame({
                callId: "c1",
                by: { model: "test-model" },
                collector,
                mountRoot: "/a1",
                command: ["python3", "-c", "print(1)"],
                exitCode: 0,
                durationMs: 5,
            }),
        ).not.toThrow();
        // No writes in the frame → no output records, and no inputs tracked.
        expect(collector.getRecords()).toHaveLength(0);
        expect(collector.getAnalysisInputs()).toHaveLength(0);
    });

    test("disabled frame degrades to no inputs", () => {
        const collector = new ProvenanceCollector({ stepId: "s", runId: "r" });
        feedExecFrame({
            callId: "c1",
            by: { model: "test-model" },
            collector,
            mountRoot: "/a1",
            command: ["python3", "scripts/x.py"],
            exitCode: 1,
            durationMs: 10,
            provenance: { disabled: true, reads: [{ path: "/a1/data/x.csv", layers: [] }], writes: [], deletes: [] },
        });
        expect(collector.getAnalysisInputs()).toHaveLength(0);
    });

    test.each<[string, ProvenanceFrame | undefined]>([
        ["no-frame", undefined],
        ["disabled", { disabled: true, reads: [], writes: [], deletes: [] }],
        ["truncated", { disabled: false, truncated: true, reads: [], writes: [], deletes: [] }],
    ])("the act of a command says why nobody knows its files: %s", (word, provenance) => {
        const collector = new ProvenanceCollector({ stepId: "s", runId: "r" });
        feedExecFrame({ callId: "c1", by: { model: "test-model" }, collector, mountRoot: "/a1", command: ["ls"], exitCode: 0, durationMs: 1, provenance });
        expect(collector.getActs()).toMatchObject([{ kind: "command", callId: "c1", files: word }]);
    });

    test.each([{ disabled: true }, { disabled: false, truncated: true }])(
        "the report of an absent list holds no command line, because it can have a password: %j",
        (flags) => {
            const collector = new ProvenanceCollector({ stepId: "tmm", runId: "run-001" });
            const { logger, warnings } = recordingLogger();
            const provenance = { ...flags, reads: [], writes: [], deletes: [] };
            feedExecFrame({
                callId: "c1",
                by: { model: "test-model" },
                collector,
                mountRoot: "/a1",
                command: ["psql --password=hunter2"],
                exitCode: 0,
                durationMs: 5,
                provenance,
                logger,
            });
            expect(warnings).toMatchObject([{ fields: { callId: "c1" } }]);
            expect(JSON.stringify(warnings)).not.toContain("hunter2");
        },
    );

    test("a list that passed the limit is reported, not silently emptied", () => {
        const collector = new ProvenanceCollector({ stepId: "tmm", runId: "run-001" });
        const { logger, warnings } = recordingLogger();
        feedExecFrame({
            callId: "c1",
            by: { model: "test-model" },
            collector,
            mountRoot: "/a1",
            command: ["Rscript", "tmm.R"],
            exitCode: 0,
            durationMs: 5,
            provenance: { disabled: false, truncated: true, reads: [], writes: [], deletes: [] },
            logger,
        });
        expect(warnings).toHaveLength(1);
        expect(presentAt(warnings, 0).msg).toContain("incomplete");
    });

    test("a list that passed the limit takes the earlier writers of the step files, because the command can have replaced each file", () => {
        const collector = new ProvenanceCollector({ stepId: "tmm", runId: "run-001" });
        collector.recordCommandExecution("python3", ["first.py"], 0, 5, [{ path: "output/a.csv", hash: "", size: 1 }], { model: "test-model" });
        for (const name of ["kept", "replaced"]) {
            collector.recordFileToolWrite(
                { path: `scripts/${name}.py`, hash: `sha256:${name}`, size: 1, toolName: "write_file", invocationId: name },
                { model: "test-model" },
            );
        }
        feedExecFrame({
            callId: "c1",
            by: { model: "test-model" },
            collector,
            mountRoot: "/a1",
            command: ["python3", "many.py"],
            exitCode: 0,
            durationMs: 5,
            provenance: { disabled: false, truncated: true, reads: [], writes: [], deletes: [] },
        });

        // The registration gives the hash of each file on the disk.
        collector.keepUnchangedFileToolWrite("output/a.csv", "sha256:any");
        collector.keepUnchangedFileToolWrite("scripts/kept.py", "sha256:kept");
        collector.keepUnchangedFileToolWrite("scripts/replaced.py", "sha256:other");

        expect(collector.getRecords().map((record) => record.outputPath)).toEqual(["scripts/kept.py"]);
    });

    test("a disabled frame is reported, not silently emptied", () => {
        // The record it produces is indistinguishable from a command that touched
        // nothing, so the log line is the only account of a total capture failure.
        const collector = new ProvenanceCollector({ stepId: "s", runId: "r" });
        const { logger, warnings } = recordingLogger();
        feedExecFrame({
            callId: "c1",
            by: { model: "test-model" },
            collector,
            mountRoot: "/a1",
            command: ["python3", "scripts/x.py"],
            exitCode: 0,
            durationMs: 10,
            provenance: { disabled: true, reads: [], writes: [], deletes: [] },
            logger,
        });
        expect(warnings).toHaveLength(1);
        expect(presentAt(warnings, 0).fields).toMatchObject({ callId: "c1" });
    });

    test("an absent frame is not reported — nothing claims to have captured anything", () => {
        const collector = new ProvenanceCollector({ stepId: "s", runId: "r" });
        const { logger, warnings } = recordingLogger();
        feedExecFrame({ callId: "c1", by: { model: "test-model" }, collector, mountRoot: "/a1", command: ["ls"], exitCode: 0, durationMs: 1, logger });
        expect(warnings).toHaveLength(0);
    });
});

/** Captures the refusal records so the drop can be asserted as observable. */
function recordingLogger(): { logger: Logger; warnings: Array<{ msg: string; fields?: LogFields }> } {
    const warnings: Array<{ msg: string; fields?: LogFields }> = [];
    const logger: Logger = {
        debug: () => {},
        info: () => {},
        warn: (msg, fields) => {
            warnings.push({ msg, fields });
        },
        error: () => {},
        with: () => logger,
        named: () => logger,
        errorFields: () => ({}),
    };
    return { logger, warnings };
}

describe("feedExecFrame — undeclared same-run siblings", () => {
    test("a sibling read is refused, tracked nowhere, and logged with the step it names", () => {
        const collector = new ProvenanceCollector({ stepId: "T2S2", runId: "run-9", dependsOn: [] });
        const { logger, warnings } = recordingLogger();

        feedExecFrame({
            callId: "c1",
            by: { model: "test-model" },
            collector,
            mountRoot: MOUNT,
            command: ["python3", "scripts/gsea.py"],
            exitCode: 0,
            durationMs: 10,
            logger,
            provenance: {
                disabled: false,
                reads: [{ path: "/a1/runs/run-9/T5S1/output/_ct_for_r_BRAF.csv", layers: ["inotify"] }],
                writes: [{ path: "/a1/runs/run-9/T2S2/output/gsea.csv", layers: ["inotify"] }],
                deletes: [],
            },
        });

        expect(collector.getTrackedInputs()).toEqual([]);
        expect(presentAt(collector.getRecords(), 0).inputs).toEqual([]);
        expect(warnings).toHaveLength(1);
        expect(presentAt(warnings, 0).fields).toMatchObject({ refStepId: "T5S1", refRunId: "run-9" });
    });

    test("a path refused across several execs is narrated once for the step", () => {
        // Reads dedup within a frame but not across them, and a step issues many
        // execs. Without a step-level claim, a script re-reading one scratch file
        // in a loop drowns every other refusal in repeats of itself.
        const collector = new ProvenanceCollector({ stepId: "T2S2", runId: "run-9", dependsOn: [] });
        const { logger, warnings } = recordingLogger();
        const feedOnce = (path: string) =>
            feedExecFrame({
                callId: "c1",
                by: { model: "test-model" },
                collector,
                mountRoot: MOUNT,
                command: ["python3", "scripts/gsea.py"],
                exitCode: 0,
                durationMs: 10,
                logger,
                provenance: { disabled: false, reads: [{ path, layers: ["inotify"] }], writes: [], deletes: [] },
            });

        feedOnce("/a1/runs/run-9/T5S1/output/scratch.csv");
        feedOnce("/a1/runs/run-9/T5S1/output/scratch.csv");
        feedOnce("/a1/runs/run-9/T5S1/output/other.csv");

        expect(warnings.map((w) => w.fields?.["path"])).toEqual(["runs/run-9/T5S1/output/scratch.csv", "runs/run-9/T5S1/output/other.csv"]);
    });

    test("a frame whose every read is refused still records its command", () => {
        const collector = new ProvenanceCollector({ stepId: "T2S2", runId: "run-9", dependsOn: [] });

        expect(() =>
            feedExecFrame({
                callId: "c1",
                by: { model: "test-model" },
                collector,
                mountRoot: MOUNT,
                command: ["python3", "scripts/gsea.py"],
                exitCode: 0,
                durationMs: 10,
                provenance: {
                    disabled: false,
                    reads: [
                        { path: "/a1/runs/run-9/T5S1/output/a.csv", layers: ["inotify"] },
                        { path: "/a1/runs/run-9/T4S1/output/b.csv", layers: ["inotify"] },
                    ],
                    writes: [{ path: "/a1/runs/run-9/T2S2/output/gsea.csv", layers: ["inotify"] }],
                    deletes: [],
                },
            }),
        ).not.toThrow();

        const rec = presentAt(collector.getRecords(), 0);
        expect(rec.outputPath).toBe("output/gsea.csv");
        expect(rec.producer.type).toBe("command");
        expect(rec.inputs).toEqual([]);
    });

    test("a deleted sibling scratch file leaves nothing for reconcile to attest", () => {
        // The reported failure shape: the reading step never declared the writer,
        // so no ref exists to be hashed when that file later vanishes. Reconcile
        // fails a step only over a *tracked* input, so an empty tracked set is
        // exactly what keeps the step alive.
        const collector = new ProvenanceCollector({ stepId: "T2S2", runId: "run-9", dependsOn: ["T1S1"] });

        feedExecFrame({
            callId: "c1",
            by: { model: "test-model" },
            collector,
            mountRoot: MOUNT,
            command: ["python3", "scripts/gsea.py"],
            exitCode: 0,
            durationMs: 10,
            provenance: {
                disabled: false,
                reads: [{ path: "/a1/runs/run-9/T5S1/output/_ct_for_r_BRAF.csv", layers: ["inotify"] }],
                writes: [],
                deletes: [],
            },
        });

        expect(collector.getTrackedInputs()).toEqual([]);
    });

    test("a sibling-directory write does not normalize onto this step's keyspace", () => {
        // Phantom writes are inert only because a sibling path fails the
        // step-prefix strip and so cannot collide with a real artifact key. If
        // normalization ever stripped any `runs/*/*/` prefix, a neighbour's write
        // would shadow this step's own output record.
        const collector = new ProvenanceCollector({ stepId: "T2S2", runId: "run-9", dependsOn: [] });

        feedExecFrame({
            callId: "c1",
            by: { model: "test-model" },
            collector,
            mountRoot: MOUNT,
            command: ["python3", "scripts/gsea.py"],
            exitCode: 0,
            durationMs: 10,
            provenance: {
                disabled: false,
                reads: [],
                writes: [{ path: "/a1/runs/run-9/T5S1/output/gsea.csv", layers: ["inotify"] }],
                deletes: [],
            },
        });

        const paths = collector.getRecords().map((r) => r.outputPath);
        expect(paths).toEqual(["runs/run-9/T5S1/output/gsea.csv"]);
        expect(paths).not.toContain("output/gsea.csv");
    });

    test("a declared dependency's edge is unaffected", () => {
        const collector = new ProvenanceCollector({ stepId: "de", runId: "run-9", dependsOn: ["qc"] });

        feedExecFrame({
            callId: "c1",
            by: { model: "test-model" },
            collector,
            mountRoot: MOUNT,
            command: ["Rscript", "scripts/de.R"],
            exitCode: 0,
            durationMs: 10,
            provenance: {
                disabled: false,
                reads: [
                    { path: "/a1/runs/run-9/qc/output/qc.csv", layers: ["r"] },
                    { path: "/a1/runs/run-9/norm/output/norm.csv", layers: ["inotify"] },
                ],
                writes: [{ path: "/a1/runs/run-9/de/output/de.csv", layers: ["inotify"] }],
                deletes: [],
            },
        });

        const inputs = presentAt(collector.getRecords(), 0).inputs;
        expect(inputs).toHaveLength(1);
        expect(presentAt(inputs, 0).source).toBe("artifact");
        expect(presentAt(inputs, 0).stepId).toBe("qc");
        expect(presentAt(inputs, 0).path).toBe("/a1/runs/run-9/qc/output/qc.csv");
    });
});
