/**
 * Pure unit tests for the shared mount model — path computation, the
 * writable subdir list, the records mount of the lease, the K8s subPath
 * strings, and the libs-enabled vs libs-unset env split.
 */

import { describe, expect, test } from "bun:test";

import { buildMountPlan, buildSessionSubPaths, sandboxWriteTail, type MountPlanCoords } from "../mount-plan.js";
import type { SandboxReadVolume } from "../types.js";

const RECORD_TAIL = ".sandbox/exec-records/0123456789abcdef";
const COORDS = { analysisId: "an-1", runId: "run-1", stepId: "step-a", recordTail: RECORD_TAIL };

/** A declared write tail: a workspace-relative directory in place of the step directory. */
const TAIL = "report-sessions/thread-1/derived";

const NO_READ_MOUNTS = { indexRoots: [], siblings: [] };

describe("buildMountPlan", () => {
    test("computes container paths from coordinates", () => {
        const plan = buildMountPlan(COORDS, { libs: true }, NO_READ_MOUNTS);
        expect(plan.readonlyTreePath).toBe("/an-1");
        expect(plan.writableStepPath).toBe("/an-1/runs/run-1/step-a/work");
        expect(plan.libsPath).toBe("/mnt/libs");
    });

    test("read-only omits the writable step mount and pins WorkingDir to the RO tree", () => {
        const plan = buildMountPlan({ ...COORDS, readOnly: true }, { libs: true }, NO_READ_MOUNTS);
        expect(plan.writableStepPath).toBeUndefined();
        // WorkingDir falls back to the read-only tree root.
        expect(plan.workingDir).toBe("/an-1");
        // The RO tree mount, lib/ref stores, and provenance env are unaffected.
        expect(plan.readonlyTreePath).toBe("/an-1");
        expect(plan.libsPath).toBe("/mnt/libs");
        expect(plan.env.PROVENANCE_WATCH_DIRS).toBe("/an-1");
    });

    test("writable mode sets WorkingDir to the writable step path", () => {
        const plan = buildMountPlan(COORDS, { libs: false }, NO_READ_MOUNTS);
        expect(plan.workingDir).toBe("/an-1/runs/run-1/step-a/work");
        expect(plan.writableStepPath).toBe("/an-1/runs/run-1/step-a/work");
    });

    test("PROVENANCE_WATCH_DIRS is always set to the RO tree", () => {
        const plan = buildMountPlan(COORDS, { libs: false }, NO_READ_MOUNTS);
        expect(plan.env.PROVENANCE_WATCH_DIRS).toBe("/an-1");
    });

    test("libs enabled injects lib-store env", () => {
        const plan = buildMountPlan(COORDS, { libs: true }, NO_READ_MOUNTS);
        expect(plan.env.R_LIBS_SITE).toContain("/mnt/libs/current/r/");
        expect(plan.env.NODE_PATH).toBe("/mnt/libs/current/node/node_modules");
        expect(plan.env.PATH).toContain("/mnt/libs/current/conda/bin");
    });

    test("the absent toolchain field keeps the legacy env byte-identical", () => {
        // The whole env object is pinned, not probed: an old embedder that
        // declares no toolchain must get exactly the environment from before
        // the field existed.
        const plan = buildMountPlan(COORDS, { libs: true }, NO_READ_MOUNTS);
        expect(plan.env).toEqual({
            PROVENANCE_WATCH_DIRS: "/an-1",
            EXEC_RECORD_DIR: "/mnt/exec-records",
            R_LIBS_SITE: "/mnt/libs/current/r/github:/mnt/libs/current/r/bioconductor:/mnt/libs/current/r/cran",
            NODE_PATH: "/mnt/libs/current/node/node_modules",
            PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/mnt/libs/current/conda/bin",
        });
        expect(plan.farmPath).toBe("/mnt/libs/current");
    });

    test("toolchainSource store equals the absent field", () => {
        const absent = buildMountPlan(COORDS, { libs: true }, NO_READ_MOUNTS);
        const declared = buildMountPlan(COORDS, { libs: true, toolchainSource: "store" }, NO_READ_MOUNTS);
        expect(declared).toEqual(absent);
    });

    test("toolchainSource image keys the env onto the image toolchain, with the farm python/bin last", () => {
        const plan = buildMountPlan(COORDS, { libs: true, toolchainSource: "image" }, NO_READ_MOUNTS);
        expect(plan.farmPath).toBe("/mnt/libs/farm");
        expect(plan.env.NODE_PATH).toBe("/opt/node/node_modules");
        expect(plan.env.R_LIBS_SITE).toBe("/mnt/libs/farm/r/github:/mnt/libs/farm/r/bioconductor:/mnt/libs/farm/r/cran");
        // /opt/conda/bin comes before the farm python/bin at the end, thus a
        // farm script never shadows an image tool.
        expect(plan.env.PATH?.endsWith("/opt/conda/bin:/mnt/libs/farm/python/bin")).toBe(true);
        // System Python resolves the store through a .pth file, never PYTHONPATH.
        expect(plan.env.PYTHONPATH).toBeUndefined();
    });

    test("a cache location points the cache env into /mnt/libs/cache under the image toolchain", () => {
        const plan = buildMountPlan(COORDS, { libs: true, toolchainSource: "image", cache: true }, NO_READ_MOUNTS);
        expect(plan.cachePath).toBe("/mnt/libs/cache");
        expect(plan.env.NUMBA_CACHE_DIR).toBe("/mnt/libs/cache/numba-cache");
        expect(plan.env.MPLCONFIGDIR).toBe("/mnt/libs/cache/matplotlib_config");
    });

    test("no cache location degrades: no cache path and no cache env", () => {
        const plan = buildMountPlan(COORDS, { libs: true, toolchainSource: "image" }, NO_READ_MOUNTS);
        expect(plan.cachePath).toBeUndefined();
        expect(plan.env.NUMBA_CACHE_DIR).toBeUndefined();
        expect(plan.env.MPLCONFIGDIR).toBeUndefined();
    });

    test("libs unset omits lib-store env and libsPath", () => {
        const plan = buildMountPlan(COORDS, { libs: false }, NO_READ_MOUNTS);
        expect(plan.libsPath).toBeUndefined();
        expect(plan.env.R_LIBS_SITE).toBeUndefined();
        expect(plan.env.NODE_PATH).toBeUndefined();
        expect(plan.env.PATH).toBeUndefined();
        // Provenance still present even with no stores.
        expect(plan.env.PROVENANCE_WATCH_DIRS).toBe("/an-1");
    });
});

describe("buildSessionSubPaths", () => {
    test("carries no leading slash and nests the step tail under the workspace subPath", () => {
        const subPaths = buildSessionSubPaths(COORDS, "an-1");
        expect(subPaths.ro).toBe("an-1");
        expect(subPaths.rw).toBe("an-1/runs/run-1/step-a/work");
        // The RW subPath matches the container RW mount path sans leading slash — the two
        // sides of the same directory.
        expect(`/${String(subPaths.rw)}`).toBe(buildMountPlan(COORDS, { libs: false }, NO_READ_MOUNTS).writableStepPath ?? "");
    });

    test("tracks a workspace root that is NOT laid out as {pvcRoot}/{analysisId}", () => {
        // The whole point of the seam: the container still sees `/an-1`, but the PVC subPath
        // follows wherever the embedder actually put the root.
        const subPaths = buildSessionSubPaths(COORDS, "tenants/acme/projects/rna/an-1");
        expect(subPaths.ro).toBe("tenants/acme/projects/rna/an-1");
        expect(subPaths.rw).toBe("tenants/acme/projects/rna/an-1/runs/run-1/step-a/work");
    });

    test("read-only omits the writable subPath", () => {
        expect(buildSessionSubPaths({ ...COORDS, readOnly: true }, "an-1").rw).toBeUndefined();
    });

    test("rejects an empty, absolute, or traversing workspace subPath", () => {
        expect(() => buildSessionSubPaths(COORDS, "")).toThrow("non-empty");
        expect(() => buildSessionSubPaths(COORDS, "/abs/an-1")).toThrow("PVC-root-relative");
        expect(() => buildSessionSubPaths(COORDS, "../escape/an-1")).toThrow("'..'");
    });

    test("rejects a crafted `..` runId/stepId in the RW subPath", () => {
        expect(() => buildSessionSubPaths({ ...COORDS, stepId: ".." }, "an-1")).toThrow("Invalid stepId");
        expect(() => buildSessionSubPaths({ ...COORDS, runId: ".." }, "an-1")).toThrow("Invalid runId");
    });
});

describe("the records mount of the lease", () => {
    test("mounts the records at /mnt/exec-records and names the directory in the env", () => {
        const plan = buildMountPlan(COORDS, { libs: false }, NO_READ_MOUNTS);
        expect(plan.recordsPath).toBe("/mnt/exec-records");
        expect(plan.recordTail).toBe(RECORD_TAIL);
        expect(plan.env.EXEC_RECORD_DIR).toBe("/mnt/exec-records");
    });

    test("a read-only sandbox keeps its records mount", () => {
        const plan = buildMountPlan({ ...COORDS, readOnly: true }, { libs: false }, NO_READ_MOUNTS);
        expect(plan.recordsPath).toBe("/mnt/exec-records");
        expect(plan.env.EXEC_RECORD_DIR).toBe("/mnt/exec-records");
        expect(buildSessionSubPaths({ ...COORDS, readOnly: true }, "an-1").records).toBe(`an-1/${RECORD_TAIL}`);
    });

    test("nests the records under the workspace subPath on the PVC side", () => {
        expect(buildSessionSubPaths(COORDS, "tenants/acme/an-1").records).toBe(`tenants/acme/an-1/${RECORD_TAIL}`);
    });

    test("refuses an empty, absolute, or traversing record tail", () => {
        for (const recordTail of ["", "/abs/records", "../escape", ".sandbox/../../etc"]) {
            expect(() => buildMountPlan({ ...COORDS, recordTail }, { libs: false }, NO_READ_MOUNTS)).toThrow("Invalid recordTail");
            expect(() => buildSessionSubPaths({ ...COORDS, recordTail }, "an-1")).toThrow("Invalid recordTail");
        }
    });
});

describe("buildMountPlan id validation", () => {
    test("rejects a crafted `..` analysisId/runId/stepId", () => {
        expect(() => buildMountPlan({ ...COORDS, analysisId: ".." }, { libs: false }, NO_READ_MOUNTS)).toThrow("Invalid analysisId");
        expect(() => buildMountPlan({ ...COORDS, stepId: ".." }, { libs: false }, NO_READ_MOUNTS)).toThrow("Invalid stepId");
        expect(() => buildMountPlan({ ...COORDS, runId: ".." }, { libs: false }, NO_READ_MOUNTS)).toThrow("Invalid runId");
    });
});

describe("the declared write tail", () => {
    test("takes the place of the step tail as the one writable mount", () => {
        const plan = buildMountPlan({ ...COORDS, writableTail: TAIL }, { libs: true }, NO_READ_MOUNTS);
        expect(plan.writableStepPath).toBe(`/an-1/${TAIL}`);
        // The working directory is the write mount, thus a script writes beside where it stands.
        expect(plan.workingDir).toBe(`/an-1/${TAIL}`);
        // The read-only tree and the two stores are untouched by the tail.
        expect(plan.readonlyTreePath).toBe("/an-1");
        expect(plan.libsPath).toBe("/mnt/libs");
        expect(plan.env.PROVENANCE_WATCH_DIRS).toBe("/an-1");
        // The step tail of the coordinates reaches no mount.
        expect(plan.writableStepPath).not.toContain("runs/run-1/step-a");
    });

    test("nests under the workspace subPath on the PVC side", () => {
        const subPaths = buildSessionSubPaths({ ...COORDS, writableTail: TAIL }, "tenants/acme/an-1");
        expect(subPaths.ro).toBe("tenants/acme/an-1");
        expect(subPaths.rw).toBe(`tenants/acme/an-1/${TAIL}`);
        // The RW subPath matches the container RW mount path sans leading slash — the two sides of the
        // same directory.
        const rw = subPaths.rw;
        if (rw === undefined) throw new Error("rw is absent");
        const writableStepPath = buildMountPlan({ ...COORDS, writableTail: TAIL }, { libs: false }, NO_READ_MOUNTS).writableStepPath;
        if (writableStepPath === undefined) throw new Error("writableStepPath is absent");
        expect(`/an-1/${rw.slice("tenants/acme/an-1/".length)}`).toBe(writableStepPath);
    });

    test("refuses a tail beside read-only, because the two state opposite things", () => {
        expect(() => buildMountPlan({ ...COORDS, writableTail: TAIL, readOnly: true }, { libs: false }, NO_READ_MOUNTS)).toThrow("read-only sandbox cannot");
        expect(() => buildSessionSubPaths({ ...COORDS, writableTail: TAIL, readOnly: true }, "an-1")).toThrow("read-only sandbox cannot");
        expect(() => sandboxWriteTail({ ...COORDS, writableTail: TAIL, readOnly: true })).toThrow("read-only sandbox cannot");
    });

    test("validates the two ids even where the tail replaces the step directory", () => {
        // The ids reach the sandbox name and the ownership labels on every path, thus a declared tail is no
        // reason to skip their validation.
        expect(() => buildMountPlan({ ...COORDS, runId: "..", writableTail: TAIL }, { libs: false }, NO_READ_MOUNTS)).toThrow("Invalid runId");
        expect(() => buildMountPlan({ ...COORDS, stepId: "a/b", writableTail: TAIL }, { libs: false }, NO_READ_MOUNTS)).toThrow("Invalid stepId");
        expect(() => sandboxWriteTail({ ...COORDS, stepId: "..", readOnly: true })).toThrow("Invalid stepId");
        expect(() => buildSessionSubPaths({ ...COORDS, runId: "..", writableTail: TAIL }, "an-1")).toThrow("Invalid runId");
    });

    test("refuses an empty, absolute, or traversing tail", () => {
        for (const tail of ["", "/abs/derived", "../escape", "report-sessions/../../etc", "report-sessions//derived", "derived/"]) {
            expect(() => buildMountPlan({ ...COORDS, writableTail: tail }, { libs: false }, NO_READ_MOUNTS)).toThrow("Invalid writableTail");
        }
    });

    test("refuses a tail segment that carries a shell-hostile character", () => {
        expect(() => buildMountPlan({ ...COORDS, writableTail: "report-sessions/thread 1/derived" }, { libs: false }, NO_READ_MOUNTS)).toThrow(
            "Invalid writableTail",
        );
        expect(() => buildMountPlan({ ...COORDS, writableTail: "report-sessions/a\0b/derived" }, { libs: false }, NO_READ_MOUNTS)).toThrow(
            "Invalid writableTail",
        );
    });

    test("keeps the run plan byte-identical when no tail is declared", () => {
        // The run path is the whole reason the field is optional: an absent tail must give exactly the plan
        // of a step, field for field.
        const stepPlan = buildMountPlan(COORDS, { libs: true }, NO_READ_MOUNTS);
        expect(stepPlan).toEqual({
            readonlyTreePath: "/an-1",
            writableStepPath: "/an-1/runs/run-1/step-a/work",
            workingDir: "/an-1/runs/run-1/step-a/work",
            libsPath: "/mnt/libs",
            farmPath: "/mnt/libs/current",
            cachePath: undefined,
            recordsPath: "/mnt/exec-records",
            recordTail: RECORD_TAIL,
            indexRootMounts: [],
            siblingMounts: [],
            hostMounts: [],
            localFolderMounts: [],
            env: stepPlan.env,
        });
        expect(buildSessionSubPaths(COORDS, "an-1")).toEqual({ ro: "an-1", rw: "an-1/runs/run-1/step-a/work", records: `an-1/${RECORD_TAIL}` });
    });
});

describe("sandboxWriteTail", () => {
    test("gives the work directory of the step when no tail is declared", () => {
        expect(sandboxWriteTail(COORDS)).toEqual({ tail: "runs/run-1/step-a/work" });
    });

    test("gives the declared tail", () => {
        expect(sandboxWriteTail({ ...COORDS, writableTail: TAIL })).toEqual({ tail: TAIL });
    });

    test("gives nothing for a read-only sandbox", () => {
        expect(sandboxWriteTail({ ...COORDS, readOnly: true })).toBeUndefined();
    });
});

describe("buildMountPlan read mounts", () => {
    const source = (indexRootId: string) => ({ indexRootId, hostPath: `/host/sources/${indexRootId}/files` });
    const sibling = (analysisId: string) => ({ analysisId, hostPath: `/host/analyses/${analysisId}`, hasPrivateDir: true });

    test("mounts each source under /project and each sibling at its id, in the order of the view", () => {
        const plan = buildMountPlan(COORDS, { libs: false }, { indexRoots: [source("s-2"), source("s-1")], siblings: [sibling("an-3"), sibling("an-2")] });
        expect(plan.indexRootMounts).toEqual([
            { indexRootId: "s-2", hostPath: "/host/sources/s-2/files", containerPath: "/project/s-2" },
            { indexRootId: "s-1", hostPath: "/host/sources/s-1/files", containerPath: "/project/s-1" },
        ]);
        expect(plan.siblingMounts).toEqual([
            { analysisId: "an-3", hostPath: "/host/analyses/an-3", containerPath: "/an-3", privatePath: "/an-3/.sandbox" },
            { analysisId: "an-2", hostPath: "/host/analyses/an-2", containerPath: "/an-2", privatePath: "/an-2/.sandbox" },
        ]);
        expect(plan.env.PROVENANCE_WATCH_DIRS).toBe("/an-1,/project,/an-3,/an-2");
    });

    test("gives no private path to a sibling whose tree holds no .sandbox", () => {
        const plan = buildMountPlan(COORDS, { libs: false }, { indexRoots: [], siblings: [{ ...sibling("an-2"), hasPrivateDir: false }] });
        expect(plan.siblingMounts).toEqual([{ analysisId: "an-2", hostPath: "/host/analyses/an-2", containerPath: "/an-2" }]);
    });

    test("mounts no sibling that is the own analysis or the project root, and each id once", () => {
        const plan = buildMountPlan(
            COORDS,
            { libs: false },
            { indexRoots: [source("s-1"), source("s-1")], siblings: [sibling("an-1"), sibling("project"), sibling("an-2"), sibling("an-2")] },
        );
        expect(plan.indexRootMounts.map((mount) => mount.containerPath)).toEqual(["/project/s-1"]);
        expect(plan.siblingMounts.map((mount) => mount.containerPath)).toEqual(["/an-2"]);
    });

    test("mounts no sibling whose id names a top-level directory of the container", () => {
        const plan = buildMountPlan(
            COORDS,
            { libs: false },
            { indexRoots: [], siblings: [sibling("etc"), sibling("usr"), sibling("lib"), sibling("tmp"), sibling("mnt"), sibling("an-2")] },
        );
        expect(plan.siblingMounts.map((mount) => mount.containerPath)).toEqual(["/an-2"]);
    });

    test("mounts no sibling whose id is a hidden name or a directory of the base image, such as /.dockerenv or /rocker_scripts", () => {
        const plan = buildMountPlan(
            COORDS,
            { libs: false },
            { indexRoots: [], siblings: [sibling(".dockerenv"), sibling(".an-3"), sibling("rocker_scripts"), sibling("an-2")] },
        );
        expect(plan.siblingMounts.map((mount) => mount.containerPath)).toEqual(["/an-2"]);
    });

    test("mounts the first 64 sources and not the 65th", () => {
        const indexRoots = Array.from({ length: 65 }, (_, index) => source(`s-${index}`));
        const plan = buildMountPlan(COORDS, { libs: false }, { indexRoots, siblings: [] });
        expect(plan.indexRootMounts).toHaveLength(64);
        expect(plan.indexRootMounts.at(-1)?.indexRootId).toBe("s-63");
    });

    test("refuses an unsafe id of the view", () => {
        expect(() => buildMountPlan(COORDS, { libs: false }, { indexRoots: [source("..")], siblings: [] })).toThrow("Invalid indexRootId");
        expect(() => buildMountPlan(COORDS, { libs: false }, { indexRoots: [], siblings: [sibling("a/b")] })).toThrow("Invalid siblingId");
    });

    test("keeps the one writable mount inside the own tree", () => {
        const plan = buildMountPlan(COORDS, { libs: false }, { indexRoots: [source("s-1")], siblings: [sibling("an-2")] });
        expect(plan.writableStepPath?.startsWith(`${plan.readonlyTreePath}/`)).toBe(true);
    });

    test("watches only the own tree when the view gives nothing more", () => {
        expect(buildMountPlan(COORDS, { libs: false }, NO_READ_MOUNTS).env.PROVENANCE_WATCH_DIRS).toBe("/an-1");
    });
});

describe("buildMountPlan with a read volume of the host", () => {
    const plan = (volume: Partial<SandboxReadVolume>, coords: MountPlanCoords = COORDS) =>
        buildMountPlan(coords, { libs: true }, { ...NO_READ_MOUNTS, volume: { volume: { emptyDir: {} }, mounts: [], localFolders: [], ...volume } });

    test("keeps the writable folder of the step below a mount of the host", () => {
        const { hostMounts, localFolderMounts, writableStepPath } = plan({
            mounts: [{ mountPath: "/an-1/runs", subPath: "runs" }],
            localFolders: ["runs/run-1/step-0", "runs/run-1/step-a"],
        });

        expect(hostMounts).toEqual([{ containerPath: "/an-1/runs", subPath: "runs" }]);
        expect(localFolderMounts).toEqual([
            { containerPath: "/an-1/runs/run-1/step-0", tail: "runs/run-1/step-0" },
            { containerPath: "/an-1/runs/run-1/step-a", tail: "runs/run-1/step-a" },
        ]);
        expect(writableStepPath).toBe("/an-1/runs/run-1/step-a/work");
    });

    test("keeps a read-only sandbox and a declared write tail as they are", () => {
        const mounts = [{ mountPath: "/an-1/runs", subPath: "runs" }];
        expect(plan({ mounts }, { ...COORDS, readOnly: true }).writableStepPath).toBeUndefined();
        expect(plan({ mounts }, { ...COORDS, writableTail: TAIL }).writableStepPath).toBe(`/an-1/${TAIL}`);
        expect(() => plan({ localFolders: [TAIL] }, { ...COORDS, writableTail: TAIL })).toThrow("would cover the writable folder");
    });

    test("refuses an index root or a sibling of the session volume beside it", () => {
        const volume = { volume: { emptyDir: {} }, mounts: [], localFolders: [] };
        const indexRoots = [{ indexRootId: "ir-1", hostPath: "/host/ir-1" }];
        const siblings = [{ analysisId: "an-2", hostPath: "/host/an-2", hasPrivateDir: false }];
        expect(() => buildMountPlan(COORDS, { libs: false }, { indexRoots, siblings: [], volume })).toThrow("come from the volume");
        expect(() => buildMountPlan(COORDS, { libs: false }, { indexRoots: [], siblings, volume })).toThrow("come from the volume");
    });

    test("watches the top directory of each mount one time", () => {
        const { env } = plan({
            mounts: [
                { mountPath: "/an-1/runs", subPath: "runs" },
                { mountPath: "/project/ir-1", subPath: "project/ir-1" },
                { mountPath: "/project/ir-2", subPath: "project/ir-2" },
                { mountPath: "/an-2", subPath: "analyses/an-2" },
            ],
        });
        expect(env.PROVENANCE_WATCH_DIRS).toBe("/an-1,/project,/an-2");
    });

    test.each([
        ["a relative mount path", { mounts: [{ mountPath: "project/ir-1", subPath: "a" }] }, "is not absolute"],
        ["a mount path that leaves its folder", { mounts: [{ mountPath: "/project/../etc", subPath: "a" }] }, "Invalid mountPath"],
        ["the root of the container", { mounts: [{ mountPath: "/", subPath: "a" }] }, "Invalid mountPath"],
        ["a subPath that leaves the volume", { mounts: [{ mountPath: "/project/ir-1", subPath: "../a" }] }, "Invalid subPath"],
        ["a local folder that leaves the own tree", { localFolders: ["../an-2"] }, "Invalid localFolder"],
        ["the package store", { mounts: [{ mountPath: "/mnt/libs", subPath: "a" }] }, "would cover an entry of the sandbox image"],
        ["the exec records", { mounts: [{ mountPath: "/mnt/exec-records", subPath: "a" }] }, "would cover an entry of the sandbox image"],
        ["a hidden entry of the image", { mounts: [{ mountPath: "/.dockerenv", subPath: "a" }] }, "would cover an entry of the sandbox image"],
        ["the records of the own tree", { mounts: [{ mountPath: "/an-1/.sandbox", subPath: "a" }] }, "names the records of the harness"],
        ["the records in the volume", { mounts: [{ mountPath: "/an-2", subPath: "analyses/.Sandbox" }] }, "names the records of the harness"],
        ["a local folder in the records", { localFolders: [".sandbox/exec-records"] }, "names the records of the harness"],
        ["the root of the volume", { mounts: [{ mountPath: "/an-2", subPath: "" }] }, "Invalid subPath"],
        [
            "one path two times",
            {
                mounts: [
                    { mountPath: "/an-2", subPath: "a" },
                    { mountPath: "/an-2", subPath: "b" },
                ],
            },
            "/an-2 has two mounts",
        ],
        [
            "a mount below a local folder",
            { mounts: [{ mountPath: "/an-1/runs/r0/s0", subPath: "a" }], localFolders: ["runs/r0"] },
            "would cover a part of a local folder",
        ],
        ["the root of the own tree", { mounts: [{ mountPath: "/an-1", subPath: "a" }] }, "/an-1 has two mounts"],
        ["the writable folder", { mounts: [{ mountPath: "/an-1/runs/run-1/step-a/work", subPath: "a" }] }, "would cover the writable folder"],
        [
            "a folder in the writable folder",
            { mounts: [{ mountPath: "/an-1/runs/run-1/step-a/work/output", subPath: "a" }] },
            "would cover the writable folder",
        ],
        ["a local folder at the writable folder", { localFolders: ["runs/run-1/step-a/work"] }, "would cover the writable folder"],
        [
            "a mount and a local folder at one path",
            { mounts: [{ mountPath: "/an-1/runs", subPath: "runs" }], localFolders: ["runs"] },
            "/an-1/runs has two mounts",
        ],
    ] satisfies [string, Partial<SandboxReadVolume>, string][])("refuses %s", (_name, volume, message) => {
        expect(() => plan(volume)).toThrow(message);
    });
});
