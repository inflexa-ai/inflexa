import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normalizeDetail, type AskRequest, type ToolContext } from "@inflexa-ai/harness";
import { describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { z } from "zod";

import type { AgentPolicy } from "../../../cli/agent_policy.ts";
import { reportAgentPolicies } from "../../../test_support/agent_policy_report.ts";
import { buildAgentSession, buildToolContext } from "../../../test_support/builders.ts";
import {
    createRunInflexaTool,
    decideAction,
    resolveInvocation,
    spawnInflexa,
    type RunSubprocess,
    type SpawnBounds,
    type SubprocessResult,
} from "../inflexa_tool.ts";
import { present } from "../../../lib/present.ts";
import { runAfter } from "../../../lib/timer.ts";
import { withoutPrefix } from "../../../lib/text.ts";
import { countOccurrences } from "../../../test_support/text_shapes.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { runPastLimit } from "../../../test_support/until.ts";

// A canned subprocess outcome; overridden per-test for the timeout/cancel/truncation cases.
const OK_RESULT: SubprocessResult = { exitCode: 0, stdout: "hello", stderr: "", endedBy: "exit" };

/** A `RunSubprocess` that records every `cmd` and `cwd` it is handed and returns a fixed result — no real process. */
function recordingSubprocess(result: SubprocessResult = OK_RESULT): {
    fn: RunSubprocess;
    calls: (readonly string[])[];
    cwds: (string | undefined)[];
    bounds: SpawnBounds[];
} {
    const calls: (readonly string[])[] = [];
    const cwds: (string | undefined)[] = [];
    const bounds: SpawnBounds[] = [];
    const fn: RunSubprocess = (cmd, cwd, _signal, spawnBounds) => {
        calls.push(cmd);
        cwds.push(cwd);
        bounds.push(spawnBounds);
        return Promise.resolve(result);
    };
    return { fn, calls, cwds, bounds };
}

/** The decision of a user that approves each request, and keeps the requests. */
function recordingAsk(): { fn: (request: AskRequest) => Promise<void>; calls: AskRequest[] } {
    const calls: AskRequest[] = [];
    const fn = (request: AskRequest): Promise<void> => {
        calls.push(request);
        return Promise.resolve();
    };
    return { fn, calls };
}

/** The denial of a user, which the loop turns into a denied call. */
class DeniedError extends Error {}

/** A minimal `ToolContext`; the tool reads `signal` and `session.scope` (to pick the child's working directory). */
function makeCtx(analysisId: string | null = "an-test"): ToolContext {
    // `null` names the other kind of `Scope`: the profile of a source, which has no analysis.
    const session = buildAgentSession({
        scope: analysisId === null ? { kind: "index_root", indexRootId: "s-test" } : { kind: "analysis", analysisId, projectId: "p-test" },
    });
    return buildToolContext(session);
}

/**
 * Run one call the way the loop runs it: the approval hook gives a request or nothing, the user decides on a
 * request, and `execute` runs only after an approval. A denial rejects, because the loop ends the call there.
 */
async function runCall(
    tool: ReturnType<typeof makeTool>,
    input: { argv: string[] },
    approve?: (request: AskRequest) => Promise<void>,
    analysisId: string | null = "an-test",
): ReturnType<ReturnType<typeof makeTool>["execute"]> {
    const ctx = makeCtx(analysisId);
    const request = await tool.approval?.(input, { invocationId: ctx.invocationId, session: ctx.session });
    if (request !== undefined) {
        if (approve === undefined) throw new DeniedError("no approver");
        await approve(request);
    }
    return tool.execute(input, ctx);
}

/** Build the tool with the injected subprocess seam and fixed dev/path deps so no real host state leaks in. */
function makeTool(runSubprocess: RunSubprocess) {
    return createRunInflexaTool({ runSubprocess, isDevelopment: true, execPath: "/bin/bun", scriptPath: "/app/src/index.ts" });
}

describe("resolveInvocation", () => {
    test("dev prepends the bun runtime and the source entry", () => {
        expect(resolveInvocation(["mcp", "ls"], { isDevelopment: true, execPath: "/bin/bun", scriptPath: "/app/src/index.ts" })).toEqual([
            "/bin/bun",
            "/app/src/index.ts",
            "mcp",
            "ls",
        ]);
    });

    test("release runs the compiled binary directly (no script path)", () => {
        expect(resolveInvocation(["mcp", "ls"], { isDevelopment: false, execPath: "/usr/local/bin/inflexa", scriptPath: "/app/src/index.ts" })).toEqual([
            "/usr/local/bin/inflexa",
            "mcp",
            "ls",
        ]);
    });
});

describe("run_inflexa — execute", () => {
    test("appends the analysis of the chat to an export that names none", async () => {
        const sub = recordingSubprocess();
        await awaitOk(runCall(makeTool(sub.fn), { argv: ["skill", "export", "my-skill", "skills/my-skill"] }));
        expect(sub.calls[0]).toEqual(["/bin/bun", "/app/src/index.ts", "skill", "export", "my-skill", "skills/my-skill", "--analysis", "an-test"]);
    });

    test("keeps an export that names its analysis with the `=` form as it is", async () => {
        const sub = recordingSubprocess();
        await awaitOk(runCall(makeTool(sub.fn), { argv: ["skill", "export", "my-skill", "skills/my-skill", "--analysis=an-test"] }));
        expect(sub.calls[0]).toEqual(["/bin/bun", "/app/src/index.ts", "skill", "export", "my-skill", "skills/my-skill", "--analysis=an-test"]);
    });

    test("introspection runs immediately without asking", async () => {
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        const result = (await runCall(tool, { argv: ["--help"] }, ask.fn))._unsafeUnwrap();

        expect(ask.calls.length).toBe(0);
        expect(sub.calls.length).toBe(1);
        expect(sub.calls[0]).toEqual(["/bin/bun", "/app/src/index.ts", "--help"]);
        expect(result.status).toBe("ran");
    });

    test("an action asks with the exact command and subcommand grantKey, then runs on approval", async () => {
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        const result = (await runCall(tool, { argv: ["project", "new", "GSE12345"] }, ask.fn))._unsafeUnwrap();

        expect(ask.calls.length).toBe(1);
        // The displayed command is the EXACT argv; the grant keys on the bare subcommand path.
        expect(ask.calls[0]?.command).toBe("inflexa project new GSE12345");
        expect(ask.calls[0]?.grantKey).toBe("inflexa project new");
        expect(sub.calls.length).toBe(1);
        expect(result.status).toBe("ran");
    });

    test("the approval of a store download names its size", async () => {
        const detailFor = async (argv: string[], bytes: number | null): Promise<string | undefined> => {
            const ask = recordingAsk();
            const tool = createRunInflexaTool({
                runSubprocess: recordingSubprocess().fn,
                isDevelopment: true,
                storeDownloadBytes: () => Promise.resolve(bytes),
            });
            await awaitOk(runCall(tool, { argv }, ask.fn));
            expect(ask.calls[0]?.command).toBe(`inflexa ${argv.join(" ")}`);
            expect(ask.calls[0]?.grantKey).toBe(`inflexa ${argv.slice(0, 2).join(" ")}`);
            return ask.calls[0]?.detail;
        };
        const size = 5.7 * 1024 ** 3;

        const sized = await detailFor(["store", "download"], size);
        expect(sized).toStartWith("The full download is about 5.7 GiB. Approving");
        // A registry that gives no size still lets the person decide.
        expect(await detailFor(["store", "download"], null)).toStartWith("Approving");
        expect(await detailFor(["project", "new", "GSE12345"], size)).toStartWith("Approving");
    });

    test("a command runs under both bounds of the tool", async () => {
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        await awaitOk(runCall(tool, { argv: ["status"] }, ask.fn));

        expect(sub.bounds[0]?.timeoutMs).toBeGreaterThan(0);
        expect(sub.bounds[0]?.idleTimeoutMs).toBeGreaterThan(0);
    });

    test("a packed single-string argv displays and spawns the SAME tokenized argv", async () => {
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        const result = (await runCall(tool, { argv: ["project new GSE12345"] }, ask.fn))._unsafeUnwrap();

        // The classifier's verdict argv is the single normalization source: what the
        // user approves is what spawns — never the still-packed input element.
        expect(ask.calls[0]?.command).toBe("inflexa project new GSE12345");
        expect(sub.calls[0]).toEqual(["/bin/bun", "/app/src/index.ts", "project", "new", "GSE12345"]);
        expect(result.status).toBe("ran");
    });

    test("an argv element carrying whitespace displays quoted and spawns verbatim", async () => {
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        const result = (await runCall(tool, { argv: ["project", "new", "my file"] }, ask.fn))._unsafeUnwrap();

        // Quoted for reading: the word boundaries the user approves are the ones that spawn.
        expect(ask.calls[0]?.command).toBe('inflexa project new "my file"');
        expect(sub.calls[0]).toEqual(["/bin/bun", "/app/src/index.ts", "project", "new", "my file"]);
        expect(result.status).toBe("ran");
    });

    test("a rejected approval never spawns", async () => {
        const sub = recordingSubprocess();
        const reject = (_request: AskRequest): Promise<void> => Promise.reject(new DeniedError("no"));
        const tool = makeTool(sub.fn);

        await expect(runCall(tool, { argv: ["project", "new", "GSE12345"] }, reject)).rejects.toBeInstanceOf(DeniedError);
        expect(sub.calls.length).toBe(0);
    });

    test("malformed argv is invalid — no ask, no spawn", async () => {
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        const result = (await runCall(tool, { argv: ["bogus-cmd"] }, ask.fn))._unsafeUnwrap();

        expect(ask.calls.length).toBe(0);
        expect(sub.calls.length).toBe(0);
        expect(result.status).toBe("invalid");
        if (result.status !== "invalid") throw new Error("expected invalid");
        expect(result.message.length).toBeGreaterThan(0);
    });

    test("an action with no approver is denied without spawning", async () => {
        const sub = recordingSubprocess();
        const tool = makeTool(sub.fn);

        await expect(runCall(tool, { argv: ["project", "new", "GSE12345"] })).rejects.toBeInstanceOf(DeniedError);
        expect(sub.calls.length).toBe(0);
    });

    test("oversized output is truncated with a marker", async () => {
        const huge = "a".repeat(70_000);
        const sub = recordingSubprocess({ exitCode: 0, stdout: huge, stderr: "", endedBy: "exit" });
        const tool = makeTool(sub.fn);

        const result = (await runCall(tool, { argv: ["--help"] }, recordingAsk().fn))._unsafeUnwrap();

        expect(result.status).toBe("ran");
        if (result.status !== "ran") throw new Error("expected ran");
        expect(result.stdout.length).toBeLessThan(huge.length);
        expect(result.stdout.endsWith("…[truncated]")).toBe(true);
    });

    test("a timed-out subprocess reports timed_out with the partial output it produced", async () => {
        const sub = recordingSubprocess({ exitCode: 143, stdout: "downloaded 3 of 7 files", stderr: "", endedBy: "timeout" });
        const tool = makeTool(sub.fn);

        const result = (await runCall(tool, { argv: ["--help"] }, recordingAsk().fn))._unsafeUnwrap();

        expect(result.status).toBe("timed_out");
        if (result.status !== "timed_out") throw new Error("expected timed_out");
        expect(result.stdout).toBe("downloaded 3 of 7 files");
    });

    test("a turn-cancelled subprocess reports cancelled, not a completed run", async () => {
        const sub = recordingSubprocess({ exitCode: 143, stdout: "partial", stderr: "", endedBy: "cancel" });
        const tool = makeTool(sub.fn);

        const result = (await runCall(tool, { argv: ["--help"] }, recordingAsk().fn))._unsafeUnwrap();

        expect(result.status).toBe("cancelled");
    });

    // Refused outright, before any approval prompt. The TUI launchers cannot run
    // captured (`new` would create an analysis before hanging); the infra
    // lifecycle commands would mutate the containers this conversation runs on.
    //
    // This is also the whole proof of spec scenario "A standing grant cannot resurrect a blocked
    // command" — no DB-grant e2e is built because none is needed. An "always" grant is consulted
    // ONLY inside ctx.ask (that seam resolves a matching grant to auto-approve), and decideAction
    // returns `blocked` BEFORE the tool ever reaches ctx.ask. So the `ask.calls.length === 0`
    // assertion below IS the guarantee: the grant-lookup path is provably unreachable for a blocked
    // command, which is exactly why a stale grant keyed on its grantKey can never revive it.
    test.each<[string, string[]]>([
        ["bare inflexa", []],
        ["flag-only root inflexa", ["--analysis", "x"]],
        ["inflexa config", ["config"]],
        ["inflexa new", ["new", "myanalysis"]],
        ["inflexa resume", ["resume", "some-analysis"]],
        ["inflexa up", ["up"]],
        ["inflexa down", ["down"]],
        ["inflexa setup", ["setup"]],
        ["inflexa server walk", ["server", "walk", "/"]],
    ])("%s is blocked — never asks, never spawns", async (_label, argv) => {
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        const result = (await runCall(tool, { argv }, ask.fn))._unsafeUnwrap();

        expect(ask.calls.length).toBe(0);
        expect(sub.calls.length).toBe(0);
        expect(result.status).toBe("blocked");
        if (result.status !== "blocked") throw new Error("expected blocked");
        expect(result.message.length).toBeGreaterThan(0);
    });

    // A hidden worker mode is the detached child that a command starts, never an agent call. The approval
    // prompt shows the argv, but `store add numpy --run-flush` acquires the whole pending set, not `numpy`.
    test.each([
        ["store add --run-flush", ["store", "add", "numpy", "--run-flush"], "--run-flush"],
        ["store download --run-transfer", ["store", "download", "--run-transfer"], "--run-transfer"],
        ["sandbox pull --run-transfer", ["sandbox", "pull", "--run-transfer", "runtime_image"], "--run-transfer"],
    ])("%s is blocked — never asks, never spawns", async (_label, argv, flag) => {
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        const result = (await runCall(tool, { argv }, ask.fn))._unsafeUnwrap();

        expect(ask.calls.length).toBe(0);
        expect(sub.calls.length).toBe(0);
        expect(result.status).toBe("blocked");
        if (result.status !== "blocked") throw new Error("expected blocked");
        expect(result.message).toContain(flag);
    });

    test("a blocked command's --help is still introspection and runs", async () => {
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        const result = (await runCall(tool, { argv: ["config", "--help"] }, ask.fn))._unsafeUnwrap();

        expect(ask.calls.length).toBe(0);
        expect(sub.calls.length).toBe(1);
        expect(result.status).toBe("ran");
    });

    // Auto tier (black-box through the real registry). An `auto` invocation whose explicitly-set options
    // are all safe-listed spawns with NO approval prompt; positionals never enter the decision.
    test("an auto command with a safe flag runs prompt-free", async () => {
        const sub = recordingSubprocess();
        // A spy that fails the test if the tool ever tries to ask — an auto run must not touch the gateway.
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        const result = (await runCall(tool, { argv: ["mcp", "ls", "--json"] }, ask.fn))._unsafeUnwrap();

        expect(ask.calls.length).toBe(0);
        expect(sub.calls.length).toBe(1);
        expect(result.status).toBe("ran");
    });

    test("an auto command's positional operand does not escalate", async () => {
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        // `agent show` is auto with safeFlags [json]; the agent id is a positional, which plays no part.
        const result = (await runCall(tool, { argv: ["agent", "show", "analyst", "--json"] }, ask.fn))._unsafeUnwrap();

        expect(ask.calls.length).toBe(0);
        expect(sub.calls.length).toBe(1);
        expect(result.status).toBe("ran");
    });

    test("an auto command with only a defaulted option runs prompt-free", async () => {
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        // `prov lineage --format` defaults to "tree" (unmentioned → source "default" → not "set"), so even
        // though it is safe-listed anyway, the run stays prompt-free with only positionals supplied.
        const result = (await runCall(tool, { argv: ["prov", "lineage", "ana", "somefile"] }, ask.fn))._unsafeUnwrap();

        expect(ask.calls.length).toBe(0);
        expect(sub.calls.length).toBe(1);
        expect(result.status).toBe("ran");
    });

    test("an auto command carrying an inherited flag outside safeFlags escalates to the ask path", async () => {
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        // `ls` is auto with safeFlags ["project"]; `--analysis` is declared only on the root, never on `ls`,
        // yet the classifier's chain walk counts it as explicitly set. Outside safeFlags, so the auto tier
        // escalates through ctx.ask rather than free-running — proving the shadowed/inherited detection feeds
        // the decision. (There is no free spawn: the only spawn here is the tail of the APPROVED ask.)
        const result = (await runCall(tool, { argv: ["ls", "--analysis", "a"] }, ask.fn))._unsafeUnwrap();

        expect(ask.calls.length).toBe(1);
        expect(ask.calls[0]?.grantKey).toBe("inflexa ls");
        expect(result.status).toBe("ran");
    });
});

// The escalation (out-of-set flag) and fail-closed (no policy) branches are unreachable through the real
// registry — every command is stamped, and no auto command currently declares an out-of-set option — so
// they are exercised at `decideAction`, the pure seam `execute` runs. These pin the two invariants the
// black-box tests above cannot: an unknown flag escalates auto→ask (never runs free), and a policy-less
// action fails closed to blocked (never silently approvable).
// The description is what the agent knows about this tool, and it is DERIVED from the
// registry so it cannot drift out of sync with what the tool will actually let it run.
// The invariant worth holding is coverage: a command the agent may invoke, or is barred
// from invoking, has to appear — a registered command missing from its own tool's
// description is a capability the agent will never discover, or one it wastes a turn on.
describe("run_inflexa — the described surface tracks the registry", () => {
    test("every policy-stamped command appears, grouped by what it costs the user", () => {
        const { description } = createRunInflexaTool();
        for (const row of reportAgentPolicies()) {
            // `reportAgentPolicies` walks from the root, whose own grantKey is the bare
            // program name and carries no policy of its own to describe.
            if (row.grantKey === "inflexa") continue;
            const path = withoutPrefix(row.grantKey, "inflexa ");
            expect(description).toContain(`\`${path}\``);
        }
    });

    test("a command with no prompt and an approval-gated one land in different groups", () => {
        const { description } = createRunInflexaTool();
        const free = description.indexOf("Run with no prompt to the user");
        const gated = description.indexOf("Always stop for the user's approval first");
        const blocked = description.indexOf("Not available through this tool at all");
        expect(free).toBeGreaterThan(-1);
        expect(gated).toBeGreaterThan(free);
        expect(blocked).toBeGreaterThan(gated);
        // `mcp ls` only reads the config; `project new` fetches and writes. The agent
        // reporting a dataset as unobtainable is exactly the failure this prevents.
        expect(description.slice(free, gated)).toContain("`mcp ls`");
        expect(description.slice(gated, blocked)).toContain("`project new`");
    });
});

describe("decideAction — policy cascade", () => {
    test("no policy fails closed to blocked with a developer-facing message", () => {
        const decision = decideAction(undefined, "inflexa mystery", []);
        expect(decision.kind).toBe("blocked");
        if (decision.kind !== "blocked") throw new Error("expected blocked");
        expect(decision.message).toContain("not classified for agent use");
    });

    test("a blocked policy returns its declared reason, before any grant/ask", () => {
        const policy: AgentPolicy = { kind: "blocked", reason: "nope, this one is off-limits" };
        expect(decideAction(policy, "inflexa down", [])).toEqual({ kind: "blocked", message: "nope, this one is off-limits" });
    });

    test("an auto invocation with every set option safe-listed spawns", () => {
        const policy: AgentPolicy = { kind: "auto", safeFlags: ["json", "urls"] };
        expect(decideAction(policy, "inflexa mcp ls", ["json"])).toEqual({ kind: "spawn" });
        expect(decideAction(policy, "inflexa mcp ls", [])).toEqual({ kind: "spawn" });
    });

    test("an auto invocation with an out-of-set option escalates to ask, never blocked", () => {
        const policy: AgentPolicy = { kind: "auto", safeFlags: ["json"] };
        expect(decideAction(policy, "inflexa mcp ls", ["json", "danger"])).toEqual({ kind: "ask" });
        expect(decideAction(policy, "inflexa mcp ls", ["danger"])).toEqual({ kind: "ask" });
    });

    test("an approval policy always asks", () => {
        expect(decideAction({ kind: "approval" }, "inflexa project new", ["description"])).toEqual({ kind: "ask" });
    });
});

// Real processes (bun -e children), because the bounds under test — pipe
// backpressure, EOF held open by a grandchild, a trapped SIGTERM — only exist
// against a live OS process. Graces are shrunk so the suite stays fast.
describe("spawnInflexa — process bounds", () => {
    const bun = process.execPath;
    // Generous on purpose. The flush window bounds how long captured output may still arrive AFTER
    // the child exits, and this suite runs its 124 files in parallel: at 200-300ms a loaded machine
    // routinely closes the pipes before the child's bytes land, which reads as "the command produced
    // no output" and fails every assertion here for reasons that have nothing to do with the code.
    const FLUSH_GRACE = 1_500;
    const live = (): AbortSignal => new AbortController().signal;

    test("runaway output is capped at the source, not buffered whole", async () => {
        const r = await spawnInflexa([bun, "-e", 'process.stdout.write("a".repeat(200000));'], live(), { timeoutMs: 10_000, flushGraceMs: FLUSH_GRACE });

        expect(r.endedBy).toBe("exit");
        expect(r.exitCode).toBe(0);
        expect(r.stdout.endsWith("…[truncated]")).toBe(true);
        expect(r.stdout.length).toBeLessThan(70_000);
    });

    test("the output cap is one budget across stdout AND stderr, not per stream", async () => {
        // 40k + 40k exceeds the 60k run budget; per-stream caps would keep all 80k.
        const script = 'process.stdout.write("a".repeat(40000)); process.stderr.write("b".repeat(40000));';
        const r = await spawnInflexa([bun, "-e", script], live(), { timeoutMs: 10_000, flushGraceMs: FLUSH_GRACE });

        expect(r.endedBy).toBe("exit");
        const marker = "…[truncated]";
        const kept = r.stdout.length + r.stderr.length - (r.stdout.endsWith(marker) ? marker.length : 0) - (r.stderr.endsWith(marker) ? marker.length : 0);
        expect(kept).toBeLessThanOrEqual(60_000);
        expect(r.stdout.endsWith(marker) || r.stderr.endsWith(marker)).toBe(true);
        // Shared first-come-first-served, not winner-takes-all: 40k per stream never
        // exhausts the pool alone, so both streams keep real output.
        expect(r.stdout.length).toBeGreaterThan(0);
        expect(r.stderr.length).toBeGreaterThan(0);
    });

    test("the child really runs in the cwd it was handed", async () => {
        // The whole point of passing a folder down: a command that resolves its target from the working
        // directory must see the analysis's folder, not wherever this process happens to have started.
        //
        // Asserted through a file the child writes to a RELATIVE path rather than through its stdout,
        // because a relative write is the very thing a working directory decides — and because captured
        // output is the one part of a spawn this suite cannot rely on when its files run in parallel.
        const dir = mkdtempSync(join(tmpdir(), "inflexa-cwd-"));
        try {
            const r = await spawnInflexa(
                [bun, "-e", 'require("node:fs").writeFileSync("landed-here", "x");'],
                live(),
                { timeoutMs: 10_000, flushGraceMs: FLUSH_GRACE },
                dir,
            );

            expect(r.endedBy).toBe("exit");
            expect(r.exitCode).toBe(0);
            expect(existsSync(join(dir, "landed-here"))).toBe(true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("the spawn options carry a cwd key only when a cwd is handed down", async () => {
        const spawn = spyOn(Bun, "spawn");
        try {
            const bounds = { timeoutMs: 10_000, flushGraceMs: FLUSH_GRACE };
            await spawnInflexa([bun, "-e", ""], live(), bounds);
            await spawnInflexa([bun, "-e", ""], live(), bounds, tmpdir());

            const [inherited, handed] = spawn.mock.calls.map((call) => call[0]);
            expect(Object.hasOwn(inherited ?? {}, "cwd")).toBe(false);
            expect(Object.hasOwn(handed ?? {}, "cwd")).toBe(true);
            expect(handed).toMatchObject({ cwd: tmpdir() });
        } finally {
            spawn.mockRestore();
        }
    });

    test("a silent child is abandoned once the idle bound elapses, well before the absolute one", async () => {
        const started = performance.now();
        // Says nothing and would run for 30s; only the idle bound can end this.
        const r = await spawnInflexa([bun, "-e", "setTimeout(() => {}, 30000);"], live(), {
            timeoutMs: 30_000,
            idleTimeoutMs: 400,
            flushGraceMs: FLUSH_GRACE,
            killGraceMs: 200,
        });
        const elapsed = performance.now() - started;

        expect(r.endedBy).toBe("timeout");
        expect(elapsed).toBeLessThan(5_000);
    });

    test("a child that keeps reporting outlives the idle bound many times over", async () => {
        // Runs ~3s against a 2s idle bound, so without rearming on output it dies at 2s — the
        // property that lets a long download survive the agent path.
        //
        // The margins are deliberately loose on both sides. The idle clock starts at spawn, so the
        // child's `bun` startup counts against the FIRST tick: this suite runs its files in
        // parallel, and a 1s bound expired before a loaded runtime had booted at all. Writing
        // immediately (not waiting out the first interval) plus a 2s bound puts that startup well
        // inside the window, while 30 ticks still carry the run past the bound by a full second.
        const script =
            'process.stdout.write("tick\\n"); let n = 1; const t = setInterval(() => { process.stdout.write("tick\\n"); if (++n === 30) { clearInterval(t); process.exit(0); } }, 100);';
        const r = await spawnInflexa([bun, "-e", script], live(), { timeoutMs: 30_000, idleTimeoutMs: 2_000, flushGraceMs: FLUSH_GRACE });

        expect(r.endedBy).toBe("exit");
        expect(r.exitCode).toBe(0);
        expect(countOccurrences(r.stdout, "tick")).toBe(30);
    });

    test("the absolute ceiling still bounds a child that never stops talking", async () => {
        // Chatty enough that the idle bound never fires; only timeoutMs can end it.
        const script = 'setInterval(() => process.stdout.write("x"), 20);';
        const r = await spawnInflexa([bun, "-e", script], live(), { timeoutMs: 600, idleTimeoutMs: 10_000, flushGraceMs: FLUSH_GRACE, killGraceMs: 200 });

        expect(r.endedBy).toBe("timeout");
    });

    test("a grandchild holding the pipes open does not stall past the child's exit", async () => {
        // The child hands its pipes to a 6s `sleep` and exits at once; EOF never
        // arrives until that grandchild dies. The flush grace must return us long
        // before then, with the child's own output intact.
        const script =
            'Bun.spawn({ cmd: ["sleep", "6"], stdout: "inherit", stderr: "inherit" }); process.stdout.write("parent-done"); setTimeout(() => process.exit(0), 100);';
        const started = performance.now();
        const r = await spawnInflexa([bun, "-e", script], live(), { timeoutMs: 10_000, flushGraceMs: FLUSH_GRACE });
        const elapsed = performance.now() - started;

        expect(r.endedBy).toBe("exit");
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain("parent-done");
        expect(elapsed).toBeLessThan(4_000);
    });

    test("a SIGTERM-trapping child is SIGKILLed, so the deadline is a real bound", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inflexa-trapped-"));
        onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
        const ready = join(dir, "ready");
        const script = `process.on("SIGTERM", () => {}); process.stdout.write("trapped"); require("node:fs").writeFileSync(${JSON.stringify(ready)}, ""); setTimeout(() => {}, 30000);`;
        const started = performance.now();
        // The limit of the run arms the SIGKILL, thus the fake clock passes the two.
        const r = await runPastLimit(
            () => spawnInflexa([bun, "-e", script], live(), { timeoutMs: 300, flushGraceMs: FLUSH_GRACE, killGraceMs: 400 }),
            300 + 400,
            () => existsSync(ready),
        );
        const elapsed = performance.now() - started;

        expect(r.endedBy).toBe("timeout");
        // The partial output written before the deadline still comes back.
        expect(r.stdout).toBe("trapped");
        expect(elapsed).toBeLessThan(4_000);
    });

    test("the caller's abort reports cancel, not timeout and not a plain exit", async () => {
        const controller = new AbortController();
        runAfter(100, () => controller.abort());
        // Both deadlines armed and neither reached: `endedBy` must name the caller, not a bound.
        const r = await spawnInflexa([bun, "-e", "setTimeout(() => {}, 30000);"], controller.signal, {
            timeoutMs: 10_000,
            idleTimeoutMs: 5_000,
            flushGraceMs: FLUSH_GRACE,
            killGraceMs: 400,
        });

        expect(r.endedBy).toBe("cancel");
    });

    test("a confirm()-gated path declines on the spawn's ignored stdin — EOF is never consent", async () => {
        // The always-grant trade-off (an `always` on `inflexa X` also covers a later
        // `inflexa X --destructive`) leans on a cross-module invariant: every
        // destructive text-command path gates on lib/cli.ts's confirm(), whose
        // non-TTY branch reads stdin to EOF and treats silence as a decline. The
        // tool spawns with `stdin: "ignore"`, so that read EOFs at once. Pinned
        // against a real child running the real confirm(): a future confirm()
        // change that defaults silence to consent must fail here, not ship a
        // data-loss path behind a standing grant.
        const confirmModule = join(import.meta.dir, "../../../lib/cli.ts");
        // Bun.spawn's default child env is a STARTUP SNAPSHOT, so the child
        // inherits `bun test`'s NODE_ENV but NOT the preload's runtime-stamped
        // sandbox marker — and lib/cli.ts transitively imports lib/env.ts, whose
        // data-loss guard refuses exactly that combination. Re-stamp the parent
        // test's own sandbox inside the child, before the import, so the child
        // resolves paths in the same sandbox this suite runs in. `Bun.env` (not
        // `process.env`) is the live env and the sanctioned way to read it here
        // (the runCli helper forwards the sandbox the same way).
        const sandboxEnv = {
            XDG_DATA_HOME: Bun.env.XDG_DATA_HOME,
            XDG_CONFIG_HOME: Bun.env.XDG_CONFIG_HOME,
            INFLEXA_TEST_SANDBOX: Bun.env.INFLEXA_TEST_SANDBOX,
        };
        const script =
            `Object.assign(process.env, ${JSON.stringify(sandboxEnv)}); ` +
            `const { confirm } = await import(${JSON.stringify(confirmModule)}); ` +
            `process.stdout.write((await confirm("Proceed?")) ? "PROCEEDED" : "DECLINED");`;
        const r = await spawnInflexa([bun, "-e", script], live(), { timeoutMs: 10_000, flushGraceMs: FLUSH_GRACE });

        expect(r.endedBy).toBe("exit");
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toBe("DECLINED");
    });
});

describe("spawnInflexa — the idle bound leaves nothing armed behind it", () => {
    const bun = process.execPath;
    function live(): AbortSignal {
        return new AbortController().signal;
    }

    test("output arriving during the flush grace does not rearm a timer nothing will clear", async () => {
        // A grandchild that inherits the pipes writes AFTER the child is reaped — the case the flush
        // grace exists for. Rearming there would schedule an idle timer past the clears: one that
        // holds the event loop open for the whole bound and then aborts a run that already returned.
        const script =
            `Bun.spawn({ cmd: [${JSON.stringify(bun)}, "-e", "await Bun.sleep(150); console.log('late')"], stdout: "inherit", stderr: "inherit" }); ` +
            `console.log("early"); process.exit(0);`;

        const realSet = globalThis.setTimeout;
        const realClear = globalThis.clearTimeout;
        const armed = new Set<Parameters<typeof realClear>[0]>();
        // Counting timers is the only way to observe this: a leaked timer changes nothing about the
        // returned result, which is exactly why it survived review of the result-shape assertions.
        // `Object.assign` keeps the other members of the real timer functions on the probe, so the probe
        // has the type of the function that it replaces.
        globalThis.setTimeout = Object.assign((fn: Parameters<typeof realSet>[0], ms?: number, ...rest: unknown[]) => {
            const id = realSet(fn, ms, ...rest);
            armed.add(id);
            return id;
        }, realSet);
        globalThis.clearTimeout = Object.assign((id: Parameters<typeof realClear>[0]) => {
            armed.delete(id);
            return realClear(id);
        }, realClear);

        try {
            const r = await spawnInflexa([bun, "-e", script], live(), { timeoutMs: 30_000, idleTimeoutMs: 20_000, flushGraceMs: 1_500 });
            expect(r.endedBy).toBe("exit");
            // Unconditional, so this never goes spuriously red: with no late output there is nothing to
            // rearm from and an empty set is still the correct answer.
            expect([...armed]).toEqual([]);
            // What actually exercises the guard is late output existing at all, and that is the part a
            // full-suite run cannot promise — under 125-file parallel load a spawned child's pipes yield
            // nothing, which is why this whole describe block's neighbours fail together there (gap 6.2).
            // Stated as its own assertion so a green FULL-SUITE run is never mistaken for coverage: read
            // this file in isolation, where the cluster is meaningful, to see the guard genuinely tested.
            if (r.stdout.includes("late")) expect([...armed]).toEqual([]);
            else expect(r.stdout).toBe("");
        } finally {
            globalThis.setTimeout = realSet;
            globalThis.clearTimeout = realClear;
            for (const id of armed) realClear(id);
        }
    });
});

describe("run_inflexa — the child's working directory", () => {
    /** Build the tool with both seams stubbed: the recorder observes the cwd, the resolver supplies it. */
    function toolWithFolder(sub: RunSubprocess, folders: Record<string, string>) {
        return createRunInflexaTool({
            runSubprocess: sub,
            isDevelopment: true,
            execPath: "/bin/bun",
            scriptPath: "/app/src/index.ts",
            resolveAnalysisFolder: (id) => Promise.resolve(folders[id]),
        });
    }

    test("runs the child in the session analysis's folder", async () => {
        const sub = recordingSubprocess();
        const tool = toolWithFolder(sub.fn, { "an-abc": "/data/study-a" });

        await awaitOk(runCall(tool, { argv: ["--help"] }, recordingAsk().fn, "an-abc"));

        expect(sub.cwds[0]).toBe("/data/study-a");
    });

    test("the folder comes from the session scope, not from anything in the argv", async () => {
        const sub = recordingSubprocess();
        const tool = toolWithFolder(sub.fn, { "an-abc": "/data/study-a", "an-other": "/data/study-b" });

        // The argv names a different analysis; the spawn directory must still be the session's.
        await awaitOk(runCall(tool, { argv: ["project", "new", "GSE12345", "--analysis", "an-other"] }, recordingAsk().fn, "an-abc"));

        expect(sub.cwds[0]).toBe("/data/study-a");
    });

    test("inherits this process's directory when the session is not analysis-scoped", async () => {
        const sub = recordingSubprocess();
        const tool = toolWithFolder(sub.fn, { "an-abc": "/data/study-a" });

        await awaitOk(runCall(tool, { argv: ["--help"] }, recordingAsk().fn, null));

        expect(sub.cwds[0]).toBeUndefined();
    });

    test("an unlocatable folder inherits rather than failing the command", async () => {
        const sub = recordingSubprocess();
        // The analysis row or its anchor is gone — a routine desync, never a reason to refuse.
        const tool = toolWithFolder(sub.fn, {});

        const result = (await runCall(tool, { argv: ["--help"] }, recordingAsk().fn, "an-abc"))._unsafeUnwrap();

        expect(sub.cwds[0]).toBeUndefined();
        expect(result.status).toBe("ran");
    });
});

describe("run_inflexa — describeCall", () => {
    /** Read the hook the way the harness emit site reads it. */
    function describeCall(argv: string[]): string | undefined {
        const tool = makeTool(recordingSubprocess().fn);
        expect(typeof tool.describeCall).toBe("function");
        return tool.describeCall?.({ argv });
    }

    test("a word argv describes those words", () => {
        expect(describeCall(["mcp", "ls"])).toBe("mcp ls");
        expect(describeCall(["--help"])).toBe("--help");
    });

    test("a single packed command string describes the words that will run", () => {
        // The normalizer tokenizes this before the spawn, thus the chip must name
        // the two words and never the one submitted element.
        expect(describeCall(["analysis list"])).toBe("analysis list");
    });

    test("an element with embedded whitespace is encoded as the approval prompt encodes it", () => {
        // A word argv is never re-split, thus the element survives and the chip
        // quotes it exactly as the dialog does. One argv must not read two ways.
        expect(describeCall(["run", "--file", "my file.csv"])).toBe('run --file "my file.csv"');
        expect(describeCall(["run", "--file", `it's.csv`])).toBe(`run --file "it's.csv"`);
    });

    test("a malformed argv is still described", () => {
        // The detail is computed before dispatch, thus it never depends on the verdict.
        expect(describeCall(["not-a-command", "--nope"])).toBe("not-a-command --nope");
    });

    test("a bare argv names nothing, and the harness drops an empty detail", () => {
        // `[]` runs bare `inflexa`, which prints help. It classifies as
        // introspection and not as malformed. There is no word to name, thus the
        // hook returns an empty string and the emit site of the harness drops it.
        expect(describeCall([])).toBe("");
        expect(normalizeDetail("")).toBeUndefined();
    });

    test("the chip and the approval prompt encode one argv identically", async () => {
        // The joint property of the two surfaces. Asserting each against its own
        // hardcoded string would stay green if one surface changed its encoder or
        // read a different argv, thus this compares them against each other.
        const argv = ["project", "new", "my file"];
        const sub = recordingSubprocess();
        const ask = recordingAsk();
        const tool = makeTool(sub.fn);

        await awaitOk(runCall(tool, { argv }, ask.fn));

        const prompt = present(ask.calls[0]).command;
        expect(prompt.startsWith("inflexa ")).toBe(true);
        expect(tool.describeCall?.({ argv })).toBe(prompt.slice("inflexa ".length));
    });
});

describe("run_inflexa — view", () => {
    const tool = makeTool(recordingSubprocess().fn);

    /** The shown fields. The view classes are instances, so a plain-object record schema would refuse them. */
    const shownFieldsSchema = z.object({
        fields: z.array(z.object({ name: z.string(), leaf: z.object({ kind: z.string(), text: z.string().optional(), value: z.json().optional() }) })),
    });

    /** The fields of the shown result, each as its name, its kind, and its value, in the order that the view gives. */
    function shown(result: Parameters<NonNullable<NonNullable<typeof tool.view>["result"]>>[1]): Array<[string, string, unknown]> {
        const value = shownFieldsSchema.safeParse(tool.view?.result?.({ argv: [] }, result));
        if (!value.success) {
            throw new Error("the view gave no fields");
        }
        return value.data.fields.map((field) => [field.name, field.leaf.kind, field.leaf.kind === "text" ? field.leaf.text : field.leaf.value]);
    }

    test("shows the argv as the input and declares the error", () => {
        expect(tool.view?.input?.({ argv: ["mcp", "ls"] })).toEqual({ argv: ["mcp", "ls"] });
        expect(tool.view?.error).toBe(true);
    });

    test("shows the argv that the model sent, and not the words that the classifier runs", () => {
        // The classifier tokenizes this single element before the spawn. The input keeps the one element as sent,
        // while the chip prints the same words, thus only the shape of the array tells them apart.
        expect(tool.view?.input?.({ argv: ["mcp ls"] })).toEqual({ argv: ["mcp ls"] });
        expect(tool.describeCall?.({ argv: ["mcp ls"] })).toBe("mcp ls");
    });

    test("a ran call shows the status, the exit code, and each stream that holds text", () => {
        expect(shown({ status: "ran", exitCode: 3, stdout: "the stdout text", stderr: "" })).toEqual([
            ["status", "text", "ran"],
            ["exitCode", "json", 3],
            ["stdout", "text", "the stdout text"],
        ]);
        expect(shown({ status: "ran", exitCode: 0, stdout: "", stderr: "the stderr text" })).toEqual([
            ["status", "text", "ran"],
            ["exitCode", "json", 0],
            ["stderr", "text", "the stderr text"],
        ]);
    });

    test("a ran call shows the stdout before the stderr, each with its own text", () => {
        expect(shown({ status: "ran", exitCode: 1, stdout: "the stdout text", stderr: "the stderr text" })).toEqual([
            ["status", "text", "ran"],
            ["exitCode", "json", 1],
            ["stdout", "text", "the stdout text"],
            ["stderr", "text", "the stderr text"],
        ]);
    });

    test("a timed out call shows the status and each stream that holds text", () => {
        expect(shown({ status: "timed_out", stdout: "", stderr: "the stderr text" })).toEqual([
            ["status", "text", "timed_out"],
            ["stderr", "text", "the stderr text"],
        ]);
        expect(shown({ status: "timed_out", stdout: "the stdout text", stderr: "the stderr text" })).toEqual([
            ["status", "text", "timed_out"],
            ["stdout", "text", "the stdout text"],
            ["stderr", "text", "the stderr text"],
        ]);
    });

    test("an invalid or blocked call shows the status and the message, and a cancelled call shows the status alone", () => {
        expect(shown({ status: "invalid", message: "the invalid message" })).toEqual([
            ["status", "text", "invalid"],
            ["message", "text", "the invalid message"],
        ]);
        expect(shown({ status: "blocked", message: "the blocked message" })).toEqual([
            ["status", "text", "blocked"],
            ["message", "text", "the blocked message"],
        ]);
        expect(shown({ status: "cancelled" })).toEqual([["status", "text", "cancelled"]]);
    });
});
