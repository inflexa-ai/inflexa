/**
 * `ProvenanceCollector.recordFileToolWrite` contract tests — the file-tool
 * feed and its shared last-write-wins keyspace with the command feed.
 *
 * The two feeds accept paths in different shapes (the mutate seam hands
 * `recordFileToolWrite` an analysis-root-relative path; exec frames hand
 * `recordCommandExecution` a step-relative one), so these tests pin that both
 * normalize to the same step-relative key and the bidirectional unlink fires.
 */

import { describe, expect, test } from "bun:test";

import { classifyReadPath, ProvenanceCollector } from "../collector.js";
import type { ArtifactRecord } from "../../execution/artifact-record.js";
import { presentAt } from "../../lib/present.js";

const RUN = "run-001";
const STEP = "step-de";
/** Analysis-root-relative prefix for this step's artifacts. */
const STEP_PREFIX = `runs/${RUN}/${STEP}/`;
const HASH = `sha256:${"a".repeat(64)}`;

function fileToolWrite(path: string, tool: ArtifactRecord["toolName"]): ArtifactRecord {
    return { path, hash: HASH, size: 42, toolName: tool, invocationId: "inv-1" };
}

describe("ProvenanceCollector.recordFileToolWrite", () => {
    test("an analysis-relative write path is keyed step-relative in getRecords()", () => {
        const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN });

        collector.recordFileToolWrite(fileToolWrite(`${STEP_PREFIX}output/x.csv`, "write_file"), { model: "test-model" });

        const records = collector.getRecords();
        expect(records).toHaveLength(1);
        const rec = presentAt(records, 0);
        expect(rec.outputPath).toBe("output/x.csv");
        expect(rec.producer).toEqual({ type: "file_tool", tool: "write_file", invocationId: "inv-1", by: { model: "test-model" } });
        expect(rec.inputs).toEqual([]);
        expect(rec.outputHash).toBe(HASH);
    });

    test("file-tool then command on the same path resolves to the command record", () => {
        const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN });

        collector.recordFileToolWrite(fileToolWrite(`${STEP_PREFIX}output/x.csv`, "write_file"), { model: "test-model" });
        // Exec frames arrive with an already-step-relative write path.
        collector.recordCommandExecution("python3", ["scripts/x.py"], 0, 100, [{ path: "output/x.csv", hash: HASH, size: 20 }], { model: "test-model" });

        const records = collector.getRecords();
        expect(records).toHaveLength(1);
        expect(presentAt(records, 0).producer.type).toBe("command");
    });

    test("command then file-tool resolves to the file-tool record — shared keyspace across path shapes", () => {
        const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN });

        // Command write in the step-relative shape; file-tool write in the
        // analysis-relative shape. Both must normalize to `output/x.csv` or the
        // later file-tool feed cannot unlink the earlier command record.
        collector.recordCommandExecution("python3", ["scripts/x.py"], 0, 100, [{ path: "output/x.csv", hash: HASH, size: 20 }], { model: "test-model" });
        collector.recordFileToolWrite(fileToolWrite(`${STEP_PREFIX}output/x.csv`, "edit_file"), { model: "test-model" });

        const records = collector.getRecords();
        expect(records).toHaveLength(1);
        const rec = presentAt(records, 0);
        expect(rec.producer).toEqual({ type: "file_tool", tool: "edit_file", invocationId: "inv-1", by: { model: "test-model" } });
        expect(rec.inputs).toEqual([]);
        expect(rec.outputPath).toBe("output/x.csv");
    });
});

describe("classifyReadPath", () => {
    const OWN_STEP = "de";
    const OWN_RUN = "run-002";
    const DEPS = ["qc"];

    /** Narrow to the admissible arm so a branch regression fails loudly here
     *  rather than as an undefined-property read further down the assertion. */
    function contextOf(result: ReturnType<typeof classifyReadPath>) {
        if (!result.admissible) throw new Error("expected an admissible classification");
        return result.context;
    }

    test("a read of a project file classifies as project, with no step, no run, and no analysis", () => {
        expect(contextOf(classifyReadPath("/project/src1/raw/a.fastq", OWN_STEP, OWN_RUN, DEPS))).toEqual({ source: "project" });
    });

    test("a read of another analysis names the analysis, and its run and its step under runs/", () => {
        expect(contextOf(classifyReadPath("/B/runs/r1/qc/work/output/qc.csv", OWN_STEP, OWN_RUN, DEPS))).toEqual({
            source: "artifact",
            analysisId: "B",
            runId: "r1",
            stepId: "qc",
        });
        expect(contextOf(classifyReadPath("/B/conversation-sessions/t1/table.csv", OWN_STEP, OWN_RUN, DEPS))).toEqual({ source: "artifact", analysisId: "B" });
    });

    test("data and dataprofile reads classify as input with no step or run", () => {
        expect(contextOf(classifyReadPath("data/inputs/Lab/counts.csv", OWN_STEP, OWN_RUN, DEPS))).toEqual({ source: "input" });
        expect(contextOf(classifyReadPath("dataprofile/summary.json", OWN_STEP, OWN_RUN, DEPS))).toEqual({ source: "input" });
    });

    test("the step's own tree classifies as own", () => {
        expect(contextOf(classifyReadPath(`runs/${OWN_RUN}/${OWN_STEP}/output/results.csv`, OWN_STEP, OWN_RUN, DEPS))).toEqual({
            source: "own",
            stepId: OWN_STEP,
            runId: OWN_RUN,
        });
    });

    test("a declared dependency classifies as artifact", () => {
        expect(contextOf(classifyReadPath(`runs/${OWN_RUN}/qc/output/qc.csv`, OWN_STEP, OWN_RUN, DEPS))).toEqual({
            source: "artifact",
            stepId: "qc",
            runId: OWN_RUN,
        });
    });

    test("a declared dependency wins over the sibling branch that also matches its prefix", () => {
        // Both the declared-dependency branch and the same-run sibling branch
        // match `runs/{ownRunId}/qc/...`. Ordering is what makes the declared one
        // admissible; if the sibling branch ever ran first every legitimate
        // same-run edge would silently become a refusal.
        const result = classifyReadPath(`runs/${OWN_RUN}/qc/logs/run.log`, OWN_STEP, OWN_RUN, DEPS);
        expect(result.admissible).toBe(true);
        expect(contextOf(result).source).toBe("artifact");
    });

    test("an undeclared same-run sibling is refused and names the producing step", () => {
        const result = classifyReadPath(`runs/${OWN_RUN}/norm/output/norm.csv`, OWN_STEP, OWN_RUN, DEPS);
        expect(result.admissible).toBe(false);
        if (result.admissible) throw new Error("unreachable");
        expect(result.refStepId).toBe("norm");
        expect(result.refRunId).toBe(OWN_RUN);
    });

    test("absent or empty dependsOn refuses every same-run sibling", () => {
        expect(classifyReadPath(`runs/${OWN_RUN}/qc/output/qc.csv`, OWN_STEP, OWN_RUN).admissible).toBe(false);
        expect(classifyReadPath(`runs/${OWN_RUN}/qc/output/qc.csv`, OWN_STEP, OWN_RUN, []).admissible).toBe(false);
    });

    test("a bare step directory reaches the same verdict as a file beneath it", () => {
        // `opendir` reports the directory without a trailing separator, so these
        // are ordinary reads. Deciding them off the segment rather than a
        // `runs/{runId}/{id}/` prefix is what keeps a step from refusing an edge
        // to itself, or to a dependency it did declare, on every `ls`.
        expect(contextOf(classifyReadPath(`runs/${OWN_RUN}/${OWN_STEP}`, OWN_STEP, OWN_RUN, DEPS)).source).toBe("own");
        expect(contextOf(classifyReadPath(`runs/${OWN_RUN}/qc`, OWN_STEP, OWN_RUN, DEPS)).source).toBe("artifact");
        expect(classifyReadPath(`runs/${OWN_RUN}/norm`, OWN_STEP, OWN_RUN, DEPS).admissible).toBe(false);
    });

    test("a step id that only prefixes another's does not borrow its verdict", () => {
        // Segment equality, not `startsWith`: `qc2` shares a prefix with the
        // declared `qc`, and a prefix match would admit an undeclared sibling.
        const result = classifyReadPath(`runs/${OWN_RUN}/qc2/output/x.csv`, OWN_STEP, OWN_RUN, DEPS);
        expect(result.admissible).toBe(false);
        if (result.admissible) throw new Error("unreachable");
        expect(result.refStepId).toBe("qc2");
    });

    test("another run's step classifies as artifact via path extraction", () => {
        expect(contextOf(classifyReadPath("runs/run-001/de/output/prior.csv", OWN_STEP, OWN_RUN, DEPS))).toEqual({
            source: "artifact",
            stepId: "de",
            runId: "run-001",
        });
    });

    test("an unrecognized path falls back to input", () => {
        expect(contextOf(classifyReadPath("reports/r1/index.html", OWN_STEP, OWN_RUN, DEPS))).toEqual({ source: "input" });
    });
});

describe("ProvenanceCollector.trackInputAccess without an explicit context", () => {
    test("tracks an admissible path", () => {
        const collector = new ProvenanceCollector({ stepId: "de", runId: "run-002", dependsOn: ["qc"] });

        const ref = collector.trackInputAccess("/a1", "runs/run-002/qc/output/qc.csv", null);

        if (ref === null) throw new Error("expected a declared dependency to be tracked");
        expect(collector.getTrackedInputs()).toHaveLength(1);
        expect(ref.source).toBe("artifact");
    });

    test("a read with content gives the ref its hash and its size", () => {
        const collector = new ProvenanceCollector({ stepId: "de", runId: "run-002", dependsOn: ["qc"] });

        const ref = collector.trackInputAccess("/a1", "data/inputs/f1/seqs.fasta", { hash: `sha256:${"a".repeat(64)}`, size: 9 });

        expect(ref).toMatchObject({ hash: `sha256:${"a".repeat(64)}`, size: 9, source: "input" });
    });

    test("tracks nothing when the path classifies as inadmissible", () => {
        const collector = new ProvenanceCollector({ stepId: "de", runId: "run-002", dependsOn: ["qc"] });

        const ref = collector.trackInputAccess("/a1", "runs/run-002/norm/output/norm.csv", null);

        expect(ref).toBeNull();
        expect(collector.getTrackedInputs()).toEqual([]);
    });
});

describe("ProvenanceCollector.claimRefusalNarration", () => {
    test("a path is claimable once, and each path is claimed independently", () => {
        const collector = new ProvenanceCollector({ stepId: "de", runId: "run-002" });

        expect(collector.claimRefusalNarration("runs/run-002/norm/output/a.csv")).toBe(true);
        expect(collector.claimRefusalNarration("runs/run-002/norm/output/a.csv")).toBe(false);
        expect(collector.claimRefusalNarration("runs/run-002/norm/output/b.csv")).toBe(true);
    });
});

describe("ProvenanceCollector versions of a step file", () => {
    const RENDERED = `sha256:${"b".repeat(64)}`;
    const EDITED = `sha256:${"c".repeat(64)}`;
    const RENDER = {
        template: "tpl-qc-eda@1.4.0",
        label: "QC",
        method: { id: "M-0001", label: "VST and PCA" },
        snapshot: "sha256:71ac",
        settings: [{ name: "alpha", value: 0.05, source: "plan" }],
        overrides: [],
        environmentMatch: "exact",
    };

    test("an edit of a rendered script keeps the render as an earlier version, in the order of the writes", () => {
        const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN });

        collector.recordFileToolWrite(
            {
                path: `${STEP_PREFIX}work/qc.R`,
                hash: RENDERED,
                size: 10,
                toolName: "run_template",
                invocationId: "inv-1",
                template: RENDER,
            },
            { model: "test-model" },
        );
        collector.recordFileToolWrite(
            { path: `${STEP_PREFIX}work/qc.R`, hash: EDITED, size: 12, toolName: "edit_file", invocationId: "inv-2" },
            { model: "test-model" },
        );

        expect(collector.getSupersededRecords().map((record) => [record.outputHash, record.producer])).toEqual([
            [RENDERED, { type: "file_tool", tool: "run_template", invocationId: "inv-1", by: { model: "test-model" }, template: RENDER }],
        ]);
        expect(collector.getRecords().map((record) => record.outputHash)).toEqual([EDITED]);
    });

    test("a command write with no hash yet is not an earlier version", () => {
        const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN });

        collector.recordCommandExecution("Rscript", ["qc.R"], 0, 100, [{ path: "work/pca.csv", hash: "", size: 20 }], { model: "test-model" });
        collector.recordFileToolWrite(fileToolWrite(`${STEP_PREFIX}work/pca.csv`, "write_file"), { model: "test-model" });

        expect(collector.getSupersededRecords()).toEqual([]);
    });

    test("a command read of a step file names the hash of the version on disk when the command ran", () => {
        const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN });
        const read = { path: `/an-1/${STEP_PREFIX}work/qc.R`, hash: "", source: "own" as const, stepId: STEP, runId: RUN };

        collector.recordFileToolWrite(
            {
                path: `${STEP_PREFIX}work/qc.R`,
                hash: RENDERED,
                size: 10,
                toolName: "run_template",
                invocationId: "inv-1",
                template: RENDER,
            },
            { model: "test-model" },
        );
        collector.recordCommandExecution("Rscript", ["qc.R"], 0, 100, [{ path: "work/pca.csv", hash: HASH, size: 20 }], { model: "test-model" }, undefined, [
            read,
        ]);
        collector.recordFileToolWrite(
            { path: `${STEP_PREFIX}work/qc.R`, hash: EDITED, size: 12, toolName: "edit_file", invocationId: "inv-2" },
            { model: "test-model" },
        );
        collector.recordCommandExecution("Rscript", ["qc.R"], 0, 100, [{ path: "work/pca.csv", hash: HASH, size: 20 }], { model: "test-model" }, undefined, [
            read,
        ]);

        const inputHashes = [...collector.getSupersededRecords(), ...collector.getRecords()]
            .filter((record) => record.outputPath === "work/pca.csv")
            .map((record) => record.inputs.map((input) => input.hash));
        expect(inputHashes).toEqual([[RENDERED], [EDITED]]);
    });
});
