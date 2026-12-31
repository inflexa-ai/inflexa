/**
 * A script that swaps a directory for a symlink during a confined write. The swap comes right before or right after one
 * file call that the landing makes itself, and the tests go over each of these moments, thus no test waits for a race.
 * The calls inside `openBelow` belong to the tests of the confined open.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { makeSession } from "../../../providers/__fixtures__/session.js";
import { stepWritePrefix } from "../../../workspace/paths.js";
import { createWorkspaceMutator, DEFAULT_LANDING_FILES, type LandingFiles } from "../mutator.js";
import { makeCall } from "../../__fixtures__/tool-context.js";

const ANALYSIS = "analysis-001";
const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1" } });
const bases: string[] = [];

afterAll(() => {
    for (const base of bases) rmSync(base, { recursive: true, force: true });
});

describe("a directory that becomes a symbolic link during a write", () => {
    type Start = "present" | "absent" | "with a file of a dead process";
    type Swap = { readonly swapped: "output" | "work"; readonly start: Start; readonly replace: (dir: string, inputs: string) => void; readonly at: number };

    const LINKS: Readonly<Record<"inputs" | "itself" | "nothing", Swap["replace"]>> = {
        inputs: (dir, inputs) => symlinkSync(inputs, dir),
        itself: (dir) => symlinkSync(basename(dir), dir),
        nothing: (dir) => symlinkSync(join(dirname(dir), "gone"), dir),
    };

    /** One write of `output/counts.csv`. At the moment `at`, right before or right after one file call, `swapped` goes, and `replace` takes its place. */
    async function writeWithSwap({ swapped, start, replace, at }: Swap) {
        const base = mkdtempSync(join(tmpdir(), "mutator-swap-test-"));
        bases.push(base);
        const workspaceRoot = join(base, ANALYSIS);
        const workingDir = stepWritePrefix({ workspaceRoot, runId: "run-1", stepId: "step-1" });
        const output = join(workingDir, "output");
        const inputs = join(workspaceRoot, "data", "inputs", "f1");
        const inputFiles = join(inputs, "output");
        mkdirSync(inputFiles, { recursive: true });
        writeFileSync(join(inputFiles, "counts.csv"), "a,b\n");
        const dir = swapped === "output" ? output : workingDir;
        mkdirSync(start === "absent" ? dirname(dir) : output, { recursive: true });
        const write = { path: "output/counts.csv", content: "new\n", toolName: "write_file", ctx: makeCall("inv-1", session) } as const;
        if (start === "with a file of a dead process") {
            let left = "";
            await createWorkspaceMutator({ workspaceRoot, analysisId: ANALYSIS, workingDir }).writeFile({
                ...write,
                beforeLand: () => {
                    left = readdirSync(output)[0] ?? "";
                    return Promise.resolve();
                },
            });
            rmSync(join(output, "counts.csv"));
            writeFileSync(join(output, left), "ne");
        }

        const calls: string[] = [];
        const pass = (moment: string): void => {
            calls.push(moment);
            if (calls.length !== at) return;
            if (existsSync(dir)) renameSync(dir, `${dir}.kept`);
            replace(dir, swapped === "output" ? inputFiles : inputs);
        };
        const watched = async <T>(name: string, call: () => Promise<T>): Promise<T> => {
            pass(`before ${name}`);
            try {
                return await call();
            } finally {
                pass(`after ${name}`);
            }
        };
        const real = DEFAULT_LANDING_FILES;
        const files: LandingFiles = {
            lstat: (path) => watched("lstat", () => real.lstat(path)),
            makeDirectories: (path) => watched("makeDirectories", () => real.makeDirectories(path)),
            open: (path, flags) => watched("open", () => real.open(path, flags)),
            realpath: (path) => watched("realpath", () => real.realpath(path)),
            remove: (path) => watched("remove", () => real.remove(path)),
            rename: (from, to) => watched("rename", () => real.rename(from, to)),
        };
        const { status } = await createWorkspaceMutator({ workspaceRoot, analysisId: ANALYSIS, workingDir, files }).writeFile(write);

        expect(readdirSync(inputs)).toEqual(["output"]);
        expect(readdirSync(inputFiles)).toEqual(["counts.csv"]);
        expect(readFileSync(join(inputFiles, "counts.csv"), "utf8")).toBe("a,b\n");
        const kept = join(swapped === "output" ? `${dir}.kept` : join(`${dir}.kept`, "output"), "counts.csv");
        return { status, landedInKept: existsSync(kept) ? readFileSync(kept, "utf8") : null, calls };
    }

    for (const swapped of ["output", "work"] as const) {
        for (const start of ["present", "absent", "with a file of a dead process"] as const) {
            for (const [target, replace] of Object.entries(LINKS)) {
                test(`${swapped}, ${start}, becomes a link to ${target}: at each moment, no byte lands outside and nothing throws`, async () => {
                    const whole = await writeWithSwap({ swapped, start, replace, at: 0 });
                    expect(whole.status).toBe("ok");
                    // The moments cover these calls, thus the loop below is not empty of them.
                    const expected = [
                        "realpath",
                        "makeDirectories",
                        "lstat",
                        "open",
                        "rename",
                        ...(start === "with a file of a dead process" ? ["remove"] : []),
                    ];
                    for (const name of expected) expect(whole.calls).toContain(`before ${name}`);

                    for (let at = 1; at <= whole.calls.length; at++) {
                        const { status, landedInKept } = await writeWithSwap({ swapped, start, replace, at });
                        const call = whole.calls[at - 1];
                        // A write that reports a landing has its bytes in the directory that it proved.
                        expect({ at, call, status, landedInKept }).toEqual({ at, call, status, landedInKept: status === "ok" ? "new\n" : null });
                        expect(["ok", "out_of_prefix", "symlink_denied"]).toContain(status);
                    }
                });
            }
        }
    }

    test("a plain file that takes the place of the directory before the removal of an old temporary file gives a refusal", async () => {
        const swap = { swapped: "output", start: "with a file of a dead process", replace: (dir: string) => writeFileSync(dir, "x") } as const;
        const { calls } = await writeWithSwap({ ...swap, at: 0 });

        const { status } = await writeWithSwap({ ...swap, at: calls.indexOf("before remove") + 1 });

        // Linux works in the directory that the write holds open. Each other platform meets the file on the path.
        expect(status).toBe(process.platform === "linux" ? "ok" : "symlink_denied");
    });
});
