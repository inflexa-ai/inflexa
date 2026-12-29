/**
 * Exec contract tests — the submit, the poll loop, the liveness escalation, and
 * the cancel read. Every effect is injected, thus no test touches DBOS or a socket.
 */

import { requestUrlText } from "../../lib/test/request-url.js";
import { Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { EXEC_STREAM_BYTE_CAP } from "../../tools/workspace/result-bounds.js";
import { ExecTimeoutError, hasCommandStarted, runExec, type ExecAccess, type ExecDeps } from "../exec.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { toThrowable } from "../../lib/result.js";
import { errorMessageOf } from "../../lib/thrown.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { PROBE_AFTER_UNAVAILABLE_POLLS } from "../liveness.js";
import type { ExecResult, SandboxLiveness, SandboxRef } from "../types.js";
import { presentAt, presentFind, presentLast } from "../../lib/present.js";

const EXEC_ID = "an-1:run-1-0:7";
const NOW_MS = 1_700_000_000_000;
const DEADLINE = NOW_MS + 60_000;

const EXEC_TOKEN = "a".repeat(64);

const REF: SandboxRef = {
    sandboxId: "sb-1",
    host: "127.0.0.1",
    port: 8765,
    backend: "docker",
    execToken: EXEC_TOKEN,
};

const REQUEST = { command: ["echo", "hi"] } as const;

const okResult: ExecResult = {
    execId: EXEC_ID,
    exitCode: 0,
    stdout: "hello\n",
    stderr: "",
    durationMs: 12,
    timedOut: false,
};

/** A poll response, mirroring the Go server's `pollResponseBody`. */
function pollResponse(body: Record<string, unknown>): Response {
    return new Response(JSON.stringify(body), { status: 200 });
}

type SeenRequest = {
    readonly url: string;
    readonly init?: RequestInit;
};

/** The JSON body the test wrote on the request; the fakes only ever write string bodies. */
function seenBody(request: SeenRequest): Record<string, unknown> {
    const raw = request.init?.body;
    if (typeof raw !== "string") throw new Error("the test writes only string bodies");
    return parseUnknownRecord(parseJsonAs(raw, z.json())) ?? {};
}

/**
 * A sandbox: a POST to `/exec` gets a 202, and each poll gets the next item,
 * latching on the last. `"unavailable"` answers a poll with a 404.
 */
function sandbox(polls: (Record<string, unknown> | "unavailable")[], seen: SeenRequest[] = []): typeof fetch {
    let i = 0;
    const double = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        seen.push({ url: requestUrlText(input), init });
        if (init?.method === "POST") return Promise.resolve(new Response(JSON.stringify({ status: "started" }), { status: 202 }));
        const item = i < polls.length ? presentAt(polls, i++) : presentLast(polls);
        return Promise.resolve(item === "unavailable" ? new Response("unknown execId", { status: 404 }) : pollResponse(item));
    };
    return Object.assign(double, { preconnect: fetch.preconnect });
}

/** Deps that never really sleep and never see a cancel. */
const BASE: ExecDeps = { clock: { now: () => NOW_MS, wait: async () => {} }, isCancelled: () => Promise.resolve(false) };

/** A clock whose wait advances the mock time, thus a deadline-bounded loop ends. */
function tickingClock(stepMs = 1000) {
    const clock = { nowMs: NOW_MS };
    return {
        clock,
        execDeps: {
            clock: {
                now: () => clock.nowMs,
                wait: () => {
                    clock.nowMs += stepMs;

                    return Promise.resolve();
                },
            },
        } satisfies ExecDeps,
    };
}

const completed = { status: "completed", events: [], cursor: 0, result: okResult };

/** The error that an exec ends with. */
function failureOf(run: Promise<ExecResult>): Promise<Error> {
    return run.then(() => {
        throw new Error("the exec ended with a result");
    }, toThrowable);
}

const MIB = 1024 * 1024;

/** A sandbox whose poll streams `head`, then `entry` up to `entries` times, then `tail`. It counts the bytes that the host took. */
function streamingSandbox(head: string, entry: string, entries: number, tail: string): { fetch: typeof fetch; taken: () => number } {
    let taken = 0;
    const perChunk = 5_000;
    const double = (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        if (init?.method === "POST") return Promise.resolve(new Response("{}", { status: 202 }));
        let sent = -1;
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                const text = sent === -1 ? head : `${entry},`.repeat(Math.max(0, Math.min(perChunk, entries - 1 - sent)));
                if (text !== "") {
                    const bytes = encoder.encode(text);
                    taken += bytes.length;
                    controller.enqueue(bytes);
                    sent = sent === -1 ? 0 : sent + perChunk;
                    return;
                }
                controller.enqueue(encoder.encode(`${entry}${tail}`));
                controller.close();
            },
        });
        return Promise.resolve(new Response(body, { status: 200 }));
    };
    return { fetch: Object.assign(double, { preconnect: fetch.preconnect }), taken: () => taken };
}

/** The answer of a finished command up to its list of writes, as the Go server orders its fields. The output holds the name of the field. */
const HEAD =
    `{"status":"completed","events":[],"cursor":0,"result":{"execId":"${EXEC_ID}","exitCode":3,"stdout":${JSON.stringify('a ,"provenance":{ in the output')},` +
    `"stderr":"","durationMs":12,"provenance":{"writes":[`;
const ENTRY = `{"path":"/an-1/runs/run-1/T1S1/output/sample_of_a_long_enough_name/counts_table.tsv","layers":["inotify","ldpreload","python_audit"]}`;

describe("the size of an answer", () => {
    test("gives the whole list of a command that wrote 100,000 files", async () => {
        const { fetch } = streamingSandbox(HEAD, ENTRY, 100_000, "]}}}");
        const result = await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, { ...BASE, fetch });

        expect(result.provenance?.writes).toHaveLength(100_000);
        expect(result.provenance?.truncated).toBeUndefined();
    });

    test("reads at most 64 MiB, and keeps the exit code and the output without the list of files", async () => {
        const warnings: string[] = [];
        const { fetch, taken } = streamingSandbox(HEAD, ENTRY, 1_000_000, "]}}}");
        const result = await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, { ...BASE, fetch, warn: (message) => warnings.push(message) });

        // The second poll asks for no event.
        expect(taken()).toBeLessThan(2 * 66 * MIB);
        expect(result).toMatchObject({ exitCode: 3, stdout: 'a ,"provenance":{ in the output', provenance: { truncated: true, reads: [], writes: [] } });
        expect(warnings.at(-1)).toBe(`exec[${EXEC_ID}]: the list of the files of the command passed 64 MiB and is dropped`);
    });

    test("skips the events that pass 64 MiB, and gives the result and the later events", async () => {
        const asked: string[] = [];
        const answers = [
            `{"status":"running","events":[{"seq":1,"payload":"${"a".repeat(65 * MIB)}"}],"cursor":300}`,
            JSON.stringify({ status: "running", events: [], cursor: 300 }),
            JSON.stringify({ status: "completed", events: [{ seq: 301, payload: "late" }], cursor: 301, result: okResult }),
        ];
        const double = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
            if (init?.method === "POST") return Promise.resolve(new Response("{}", { status: 202 }));
            asked.push(new URL(input instanceof Request ? input.url : input).searchParams.get("since") ?? "");
            return Promise.resolve(new Response(presentAt(answers, asked.length - 1)));
        };
        const warnings: string[] = [];
        const events: unknown[] = [];
        const result = await runExec(REF, EXEC_ID, REQUEST, (event) => void events.push(event), DEADLINE, {
            ...BASE,
            fetch: Object.assign(double, { preconnect: fetch.preconnect }),
            warn: (message) => warnings.push(message),
        });

        expect(result.exitCode).toBe(okResult.exitCode);
        expect(events).toEqual(["late"]);
        expect(asked).toEqual(["0", String(Number.MAX_SAFE_INTEGER), "300"]);
        expect(warnings).toEqual([`exec[${EXEC_ID}]: 300 progress event(s) (seq 1-300) lost before delivery; the terminal result is unaffected`]);
    });

    test("keeps a list of files that passes 64 MiB only together with the events, also at the deadline", async () => {
        const frame = `{"writes":[{"path":"${"b".repeat(40 * MIB)}"}]}`;
        const result = `${JSON.stringify(okResult).slice(0, -1)},"provenance":${frame}}`;
        const double = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
            if (init?.method === "POST") return Promise.resolve(new Response("{}", { status: 202 }));
            const isFirst = new URL(input instanceof Request ? input.url : input).searchParams.get("since") === "0";
            const events = isFirst ? `{"seq":1,"payload":"${"a".repeat(40 * MIB)}"}` : "";
            return Promise.resolve(new Response(`{"status":"completed","events":[${events}],"cursor":1,"result":${result}}`));
        };

        const ended = await runExec(REF, EXEC_ID, REQUEST, () => {}, NOW_MS - 1, {
            ...BASE,
            warn: () => {},
            fetch: Object.assign(double, { preconnect: fetch.preconnect }),
        });

        expect(ended.provenance?.truncated).toBeUndefined();
        expect(ended.provenance?.writes).toHaveLength(1);
    });

    test("fails the command when an answer passes 64 MiB before its result", async () => {
        const { fetch, taken } = streamingSandbox('{"status":"running","events":[', ENTRY, 1_000_000, "]}");

        const failure = await failureOf(runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, { ...BASE, fetch }));
        expect(failure.message).toContain("passed 64 MiB");
        expect(hasCommandStarted(failure)).toBe(true);
        // The second poll asks for no event.
        expect(taken()).toBeLessThan(2 * 66 * MIB);
    });
});

describe("the submit", () => {
    test("POSTs the request with the exec id and the default retention budget", async () => {
        const seen: SeenRequest[] = [];
        await runExec(REF, EXEC_ID, { command: ["echo", "hi"], cwd: "/an-1" }, () => {}, DEADLINE, { ...BASE, fetch: sandbox([completed], seen) });

        const post = presentFind(seen, (r) => r.init?.method === "POST");
        expect(post.url).toBe("http://127.0.0.1:8765/exec");
        expect(seenBody(post)).toEqual({
            command: ["echo", "hi"],
            execId: EXEC_ID,
            cwd: "/an-1",
            stdoutByteCap: EXEC_STREAM_BYTE_CAP,
            stderrByteCap: EXEC_STREAM_BYTE_CAP,
        });
    });

    test("attaches a budget of 1 MiB for each stream to a body that carries none", async () => {
        const seen: SeenRequest[] = [];
        await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, { ...BASE, fetch: sandbox([completed], seen) });

        const body = seenBody(presentAt(seen, 0));
        expect(body.stdoutByteCap).toBe(1_048_576);
        expect(body.stderrByteCap).toBe(1_048_576);
    });

    test("sends the configured retention budget", async () => {
        const seen: SeenRequest[] = [];
        await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, { ...BASE, execStreamByteCap: 1234, fetch: sandbox([completed], seen) });

        const body = seenBody(presentAt(seen, 0));
        expect(body.stdoutByteCap).toBe(1234);
        expect(body.stderrByteCap).toBe(1234);
    });

    test("a non-202 throws, and no poll follows", async () => {
        const seen: SeenRequest[] = [];
        const failing = Object.assign(
            (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
                seen.push({ url: requestUrlText(input), init });
                return Promise.resolve(new Response("boom", { status: 503 }));
            },
            { preconnect: fetch.preconnect },
        );
        const failure = await failureOf(runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, { ...BASE, fetch: failing }));
        expect(failure.message).toContain("503");
        expect(hasCommandStarted(failure)).toBe(false);
        expect(seen).toHaveLength(1);
    });

    /** A sandbox whose port refuses each request, as a container does after a restart of the engine. */
    const refusing = Object.assign((): Promise<Response> => Promise.reject(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } })), {
        preconnect: fetch.preconnect,
    });

    test("a submit that a dead machine refuses gives the synthetic failure of a dead machine", async () => {
        const result = await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            fetch: refusing,
            isAlive: () => Promise.resolve({ alive: false }),
        });

        expect(result.syntheticFailure?.reason).toBe("sandbox-dead");
        expect(result.hasStarted).toBe(false);
        expect(result.execId).toBe(EXEC_ID);
    });

    test("a refused submit reports a dead machine, not an OOM kill, also when an earlier command left the OOM flag", async () => {
        const result = await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            fetch: refusing,
            isAlive: () => Promise.resolve({ alive: false, passedLimit: "memory" }),
        });

        expect(result.syntheticFailure?.reason).toBe("sandbox-dead");
    });

    test("a submit that a live machine refuses throws the failure of the network", async () => {
        const run = runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            fetch: refusing,
            isAlive: () => Promise.resolve({ alive: true }),
        });

        const failure = await failureOf(run);
        expect(failure.message).toContain("fetch failed");
        expect(hasCommandStarted(failure)).toBe(false);
    });

    test("the poll URL escapes the colons of the exec id", async () => {
        const seen: SeenRequest[] = [];
        await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, { ...BASE, fetch: sandbox([completed], seen) });

        expect(presentAt(seen, 1).url).toBe(`http://127.0.0.1:8765/exec/${encodeURIComponent(EXEC_ID)}?since=0`);
    });
});

describe("the exec token", () => {
    test("the submit and each poll carry the token of the machine", async () => {
        const seen: SeenRequest[] = [];
        await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            fetch: sandbox(
                [
                    { status: "running", events: [], cursor: 0 },
                    { status: "completed", events: [], cursor: 0, result: okResult },
                ],
                seen,
            ),
        });

        expect(seen.length).toBeGreaterThanOrEqual(3);
        for (const request of seen) expect(new Headers(request.init?.headers).get("authorization")).toBe(`Bearer ${EXEC_TOKEN}`);
    });

    test("a machine with no token fails the exec with its own reason, and no request leaves the host", async () => {
        const seen: SeenRequest[] = [];
        const { execToken: _dropped, ...untokened } = REF;
        const { execDeps } = tickingClock();
        const result = await runExec(untokened, EXEC_ID, REQUEST, () => {}, DEADLINE, { ...execDeps, fetch: sandbox(["unavailable"], seen) });

        expect(result.syntheticFailure).toEqual({ reason: "sandbox-no-exec-token" });
        expect(result.hasStarted).toBe(false);
        expect(result.exitCode).toBeNull();
        expect(seen).toEqual([]);
    });

    test("a poll that the server refuses with 401 ends the exec with an error that names the token", async () => {
        const refusing = Object.assign(
            (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
                Promise.resolve(init?.method === "POST" ? new Response("{}", { status: 202 }) : new Response("unauthorized", { status: 401 })),
            { preconnect: fetch.preconnect },
        );

        // The ticking clock bounds the loop, thus the test ends on a timeout if the refusal does not end the exec.
        const { execDeps } = tickingClock();
        const failure = await failureOf(runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, { ...execDeps, fetch: refusing }));
        expect(failure.message).toContain("exec token");
        expect(hasCommandStarted(failure)).toBe(true);
    });
});

describe("the poll loop", () => {
    test("returns the terminal result once the poll carries one", async () => {
        const result = await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            fetch: sandbox([{ status: "running", events: [], cursor: 0 }, completed]),
        });
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe("hello\n");
    });

    test("a record that a restart of the machine cut gives a synthetic failure with the reason sandbox-replaced", async () => {
        // The lost completion body of sandbox-server: no exit code, no streams, and the reason of the loss.
        const lost = {
            status: "failed",
            events: [],
            cursor: 0,
            result: { execId: EXEC_ID, exitCode: null, stdout: "", stderr: "", durationMs: null, lost: { reason: "sandbox-replaced" } },
        };
        const result = await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, { ...BASE, fetch: sandbox([lost]) });
        expect(result.exitCode).toBeNull();
        expect(result.syntheticFailure?.reason).toBe("sandbox-replaced");
    });

    test("forwards incremental events once and advances the cursor", async () => {
        const emitted: unknown[] = [];
        const seen: SeenRequest[] = [];
        await runExec(
            REF,
            EXEC_ID,
            REQUEST,
            (e) => {
                emitted.push(e);
            },
            DEADLINE,
            {
                ...BASE,
                fetch: sandbox(
                    [
                        {
                            status: "running",
                            events: [
                                { seq: 1, payload: { kind: "file-tree", added: ["/x"] } },
                                { seq: 2, payload: { kind: "phase", phase: "run" } },
                            ],
                            cursor: 2,
                        },
                        { status: "completed", events: [{ seq: 3, payload: { kind: "phase", phase: "done" } }], cursor: 3, result: okResult },
                    ],
                    seen,
                ),
            },
        );
        expect(emitted).toHaveLength(3);
        expect(presentAt(seen, 1).url).toContain("?since=0");
        expect(presentAt(seen, 2).url).toContain("?since=2");
    });

    test("events at or below the local cursor are never emitted again", async () => {
        const emitted: unknown[] = [];
        await runExec(
            REF,
            EXEC_ID,
            REQUEST,
            (e) => {
                emitted.push(e);
            },
            DEADLINE,
            {
                ...BASE,
                fetch: sandbox([
                    {
                        status: "running",
                        events: [
                            { seq: 1, payload: { phase: "setup" } },
                            { seq: 2, payload: { phase: "run" } },
                        ],
                        cursor: 2,
                    },
                    {
                        status: "completed",
                        events: [
                            { seq: 1, payload: { phase: "setup" } },
                            { seq: 2, payload: { phase: "run" } },
                            { seq: 3, payload: { phase: "done" } },
                        ],
                        cursor: 3,
                        result: okResult,
                    },
                ]),
            },
        );
        expect(emitted).toEqual([{ phase: "setup" }, { phase: "run" }, { phase: "done" }]);
    });

    test("the cadence backs off after the fast-phase attempts are spent", async () => {
        const waits: number[] = [];
        const running = { status: "running", events: [], cursor: 0 };
        await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            clock: {
                now: () => NOW_MS,
                wait: (ms) => {
                    waits.push(ms);

                    return Promise.resolve();
                },
            },
            fetch: sandbox([...Array.from({ length: 41 }, () => running), completed]),
        });
        expect(waits).toHaveLength(41);
        expect(waits.slice(0, 40)).toEqual(Array.from({ length: 40 }, () => 1_500));
        expect(waits[40]).toBe(10_000);
    });

    test("a seq gap above the cursor — events that the ring shed — is surfaced through warn", async () => {
        const warnings: string[] = [];
        await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            warn: (m) => warnings.push(m),
            fetch: sandbox([
                { status: "running", events: [{ seq: 41, payload: { phase: "run" } }], cursor: 41, truncated: true },
                { status: "completed", events: [], cursor: 41, result: okResult },
            ]),
        });
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("40");
    });

    test("a fully shed ring — a cursor past events never served — is surfaced through warn", async () => {
        const warnings: string[] = [];
        await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            warn: (m) => warnings.push(m),
            fetch: sandbox([
                { status: "running", events: [], cursor: 7, truncated: true },
                { status: "completed", events: [], cursor: 7, result: okResult },
            ]),
        });
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("7");
    });

    test("contiguous events never warn", async () => {
        const warnings: string[] = [];
        await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            warn: (m) => warnings.push(m),
            fetch: sandbox([
                { status: "running", events: [{ seq: 1, payload: { phase: "setup" } }], cursor: 1 },
                { status: "completed", events: [{ seq: 2, payload: { phase: "done" } }], cursor: 2, result: okResult },
            ]),
        });
        expect(warnings).toEqual([]);
    });

    test("a deadline already crossed still polls once — a finished exec is returned, not timed out", async () => {
        const result = await runExec(REF, EXEC_ID, REQUEST, () => {}, NOW_MS - 1, { ...BASE, fetch: sandbox([completed]) });
        expect(result.exitCode).toBe(0);
    });

    test("an unreachable sandbox keeps polling until the deadline, then times out", async () => {
        const { execDeps } = tickingClock();
        const failure = await failureOf(runExec(REF, EXEC_ID, REQUEST, () => {}, NOW_MS + 3000, { ...BASE, ...execDeps, fetch: sandbox(["unavailable"]) }));
        expect(failure).toBeInstanceOf(ExecTimeoutError);
        expect(hasCommandStarted(failure)).toBe(true);
    });
});

describe("the liveness escalation", () => {
    const T = PROBE_AFTER_UNAVAILABLE_POLLS;

    test("a dead machine fast-fails with a synthetic failure instead of waiting out the deadline", async () => {
        const { clock, execDeps } = tickingClock();
        let probes = 0;
        const result = await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            ...execDeps,
            fetch: sandbox(["unavailable"]),
            isAlive: () => {
                probes++;
                return Promise.resolve({ alive: false });
            },
        });
        expect(result.syntheticFailure?.reason).toBe("sandbox-dead");
        expect(result.hasStarted).toBeUndefined();
        expect(result.execId).toBe(EXEC_ID);
        expect(probes).toBe(1);
        expect(clock.nowMs).toBeLessThan(DEADLINE - 30_000);
    });

    test("an OOM-killed machine carries the OOM reason", async () => {
        const { execDeps } = tickingClock();
        const result = await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            ...execDeps,
            fetch: sandbox(["unavailable"]),
            isAlive: () => Promise.resolve({ alive: false, passedLimit: "memory" }),
        });
        expect(result.syntheticFailure?.reason).toBe("sandbox-oom-killed");
    });

    test("a live but slow machine never escalates to failure — the deadline still bounds", async () => {
        const { execDeps } = tickingClock();
        let probes = 0;
        await expect(
            runExec(REF, EXEC_ID, REQUEST, () => {}, NOW_MS + 6000, {
                ...BASE,
                ...execDeps,
                fetch: sandbox(["unavailable"]),
                isAlive: () => {
                    probes++;
                    return Promise.resolve({ alive: true });
                },
            }),
        ).rejects.toBeInstanceOf(ExecTimeoutError);
        expect(probes).toBe(1);
    });

    test("an ok poll resets the streak — no probe ever runs", async () => {
        let probes = 0;
        const result = await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            fetch: sandbox([
                ...Array.from({ length: T - 1 }, () => "unavailable" as const),
                { status: "running", events: [], cursor: 0 },
                ...Array.from({ length: T - 1 }, () => "unavailable" as const),
                completed,
            ]),
            isAlive: () => {
                probes++;
                return Promise.resolve({ alive: true });
            },
        });
        expect(result.exitCode).toBe(0);
        expect(probes).toBe(0);
    });

    test("a thrown probe is inconclusive — the loop resumes and the deadline bounds", async () => {
        const { execDeps } = tickingClock();
        let probes = 0;
        await expect(
            runExec(REF, EXEC_ID, REQUEST, () => {}, NOW_MS + 6000, {
                ...BASE,
                ...execDeps,
                fetch: sandbox(["unavailable"]),
                isAlive: () => {
                    probes++;
                    return Promise.reject(new Error("docker daemon unreachable"));
                },
            }),
        ).rejects.toBeInstanceOf(ExecTimeoutError);
        expect(probes).toBe(1);
    });

    test("a probe that finds the machine alive re-arms, and a later dead verdict ends the exec", async () => {
        const { execDeps } = tickingClock();
        const verdicts: SandboxLiveness[] = [{ alive: true }, { alive: false }];
        let probe = 0;
        const result = await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            ...execDeps,
            fetch: sandbox(["unavailable"]),
            isAlive: () => {
                try {
                    return Promise.resolve(presentAt(verdicts, probe++));
                } catch (err) {
                    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the rejection reason is the thrown value itself; the awaiter reads its identity, and a wrapper would erase it.
                    return Promise.reject(err);
                }
            },
        });
        expect(result.syntheticFailure?.reason).toBe("sandbox-dead");
        expect(probe).toBe(2);
    });
});

describe("the cancel read", () => {
    const running = { status: "running", events: [], cursor: 0 };

    test("a cancelled workflow stops the exec with the DBOS cancel error", async () => {
        const { execDeps } = tickingClock(5_000);
        await expect(
            runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
                ...BASE,
                ...execDeps,
                fetch: sandbox([running]),
                isCancelled: () => Promise.resolve(true),
            }),
        ).rejects.toBeInstanceOf(DBOSErrors.DBOSWorkflowCancelledError);
    });

    test("the workflow status is read at most once for each interval", async () => {
        const { execDeps } = tickingClock(1_500);
        let reads = 0;
        await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            ...execDeps,
            // 20 running polls at 1.5 s each span 28.5 s of the clock: reads at 10.5 s and at 21 s.
            fetch: sandbox([...Array.from({ length: 20 }, () => running), completed]),
            isCancelled: () => {
                reads++;
                return Promise.resolve(false);
            },
        });
        expect(reads).toBe(2);
    });

    test("a short exec never reads the workflow status", async () => {
        let reads = 0;
        await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
            ...BASE,
            fetch: sandbox([running, completed]),
            isCancelled: () => {
                reads++;
                return Promise.resolve(false);
            },
        });
        expect(reads).toBe(0);
    });
});

describe("the resource usage frame", () => {
    async function pollTo(result: Record<string, unknown>): Promise<ExecResult> {
        return runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, { ...BASE, fetch: sandbox([{ status: "completed", events: [], cursor: 0, result }]) });
    }

    test("a reported frame reaches the caller", async () => {
        const returned = await pollTo({ ...okResult, usage: { peakMemoryBytes: 3_221_225_472, cpuMillis: 7_500 } });
        expect(returned.usage).toEqual({ peakMemoryBytes: 3_221_225_472, cpuMillis: 7_500 });
    });

    // The sandbox image is versioned and promoted apart from the host, thus a
    // new host runs against an image that reports no accounting at all.
    test("an image that reports no frame still returns its result", async () => {
        const returned = await pollTo(okResult);
        expect(returned.exitCode).toBe(0);
        expect(returned.usage).toBeUndefined();
    });

    test("a malformed frame degrades to absent rather than failing the parse", async () => {
        const returned = await pollTo({ ...okResult, usage: "not-a-frame" });
        expect(returned.exitCode).toBe(0);
        expect(returned.usage).toBeUndefined();
    });
});

test("a path with a NUL in the list of files costs only its own entry (scenario: A path with a NUL)", async () => {
    const entries = ["/a/x\0.csv", "/a/y.csv"].map((path) => ({ path, layers: ["python"] }));
    const result = { ...okResult, provenance: { disabled: false, reads: entries, writes: entries, deletes: entries } };
    const { provenance } = await runExec(REF, EXEC_ID, REQUEST, () => {}, DEADLINE, {
        ...BASE,
        fetch: sandbox([{ status: "completed", events: [], cursor: 0, result }]),
    });

    const kept = [{ path: "/a/y.csv", layers: ["python"] }];
    expect(provenance).toEqual({ disabled: false, reads: kept, writes: kept, deletes: kept });
});

describe("the access of the host", () => {
    type Answer = "confirms" | "outage" | "refuses";
    type Outcome = { readonly result?: ExecResult; readonly error?: unknown };
    const REFUSED = new Error("the host refused");
    const HOUR_MS = 3_600_000;

    const running = (events: readonly Record<string, unknown>[] = [], cursor = 0) => ({ status: "running", events, cursor });
    const event = (seq: number) => ({ seq, payload: { n: seq } });

    /**
     * An exec on a clock that moves only in its waits. `answerAt` gives the answer of the host at a time after the start, and
     * the wait of the exec asks again each minute.
     */
    async function execUnder(
        answerAt: (elapsedMs: number) => Answer,
        polls: (elapsedMs: number) => Record<string, unknown> | "unavailable" | "refused",
        opts: { readonly deps?: ExecDeps; readonly deadlineMs?: number; readonly cancelledAtMs?: number } = {},
    ) {
        let elapsed = 0;
        const asked: number[] = [];
        const emitted: { readonly n: unknown; readonly atMs: number }[] = [];
        const warnings: string[] = [];
        const check = (): Promise<boolean> => {
            asked.push(elapsed);
            const answer = answerAt(elapsed);
            return answer === "refuses" ? Promise.reject(REFUSED) : Promise.resolve(answer === "confirms");
        };
        const access: ExecAccess = {
            confirmedAtMs: NOW_MS,
            check,
            wait: async () => {
                while (!(await check())) elapsed += 60_000;
            },
        };
        const answer = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
            if (init?.method === "POST") return Promise.resolve(new Response("{}", { status: 202 }));
            const poll = polls(elapsed);
            if (poll === "refused") return Promise.resolve(new Response("no", { status: 401 }));
            if (poll === "unavailable") return Promise.resolve(new Response("unknown execId", { status: 404 }));
            // The server gives each event past the cursor again, as the ring does.
            void input;
            return Promise.resolve(pollResponse(poll));
        };
        const outcome = await runExec(
            REF,
            EXEC_ID,
            REQUEST,
            (payload) => {
                emitted.push({ n: parseUnknownRecord(payload)?.n, atMs: elapsed });
            },
            NOW_MS + (opts.deadlineMs ?? HOUR_MS),
            {
                fetch: Object.assign(answer, { preconnect: fetch.preconnect }),
                clock: {
                    now: () => NOW_MS + elapsed,
                    wait: (ms) => {
                        elapsed += ms;
                        return Promise.resolve();
                    },
                },
                isCancelled: () => Promise.resolve(opts.cancelledAtMs !== undefined && elapsed >= opts.cancelledAtMs),
                warn: (message) => warnings.push(message),
                ...opts.deps,
            },
            access,
        ).then(
            (result): Outcome => ({ result }),
            (error: unknown): Outcome => ({ error }),
        );
        return { outcome, asked, emitted, warnings, endedAtMs: elapsed };
    }

    test("asks each 30 s while the command runs, also when the polls are slow", async () => {
        const { outcome, asked } = await execUnder(
            () => "confirms",
            (elapsed) => (elapsed < 200_000 ? running() : completed),
        );
        expect(outcome).toEqual({ result: okResult });
        expect(asked).toEqual([30_000, 60_000, 90_000, 120_000, 150_000, 180_000]);
    });

    test("a command that ends before the next question asks nothing", async () => {
        const { outcome, asked } = await execUnder(
            () => "refuses",
            (elapsed) => (elapsed < 20_000 ? running() : completed),
        );
        expect(outcome).toEqual({ result: okResult });
        expect(asked).toEqual([]);
    });

    test("a refusal ends the exec at the next question, and gives nothing that came with its poll", async () => {
        const { outcome, emitted, endedAtMs } = await execUnder(
            () => "refuses",
            (elapsed) => (elapsed < 30_000 ? running([event(1)], 1) : { ...completed, events: [event(1), event(2)], cursor: 2 }),
        );
        expect(outcome).toEqual({ error: REFUSED });
        expect(hasCommandStarted(REFUSED)).toBe(true);
        expect(endedAtMs).toBe(30_000);
        expect(emitted).toEqual([{ n: 1, atMs: 0 }]);
    });

    test("holds the events and the result of an outage, and gives each one time after the host confirms", async () => {
        const outageEndsAt = 400_000;
        const { outcome, emitted, asked } = await execUnder(
            (elapsed) => (elapsed < outageEndsAt ? "outage" : "confirms"),
            (elapsed) => {
                if (elapsed < 60_000) return running(elapsed < 30_000 ? [] : [event(1)], elapsed < 30_000 ? 0 : 1);
                return { ...completed, events: [event(1), event(2)], cursor: 2 };
            },
        );
        expect(outcome).toEqual({ result: okResult });
        expect(emitted.map(({ n }) => n)).toEqual([1, 2]);
        for (const { atMs } of emitted) expect(atMs).toBeGreaterThanOrEqual(outageEndsAt);
        expect(asked.slice(0, 2)).toEqual([30_000, 60_000]);
    });

    test("gives nothing of an outage that ends with a refusal", async () => {
        const { outcome, emitted } = await execUnder(
            (elapsed) => (elapsed < 400_000 ? "outage" : "refuses"),
            (elapsed) => (elapsed < 60_000 ? running([event(1)].slice(elapsed < 30_000 ? 1 : 0), elapsed < 30_000 ? 0 : 1) : completed),
        );
        expect(outcome).toEqual({ error: REFUSED });
        expect(emitted).toEqual([]);
    });

    test("gives the held events while the command runs, when the host confirms before its end", async () => {
        const { outcome, emitted } = await execUnder(
            (elapsed) => (elapsed < 90_000 ? "outage" : "confirms"),
            (elapsed) => {
                if (elapsed < 30_000) return running();
                if (elapsed < 100_000) return running([event(1)], 1);
                return elapsed < 200_000 ? running([event(1), event(2)], 2) : { ...completed, cursor: 2 };
            },
        );
        expect(outcome).toEqual({ result: okResult });
        expect(emitted).toEqual([
            { n: 1, atMs: 90_000 },
            { n: 2, atMs: 100_000 },
        ]);
    });

    const ends: {
        readonly name: string;
        readonly deadlineMs?: number;
        readonly poll: "unavailable" | "refused" | "running";
        readonly seen: (outcome: Outcome) => void;
    }[] = [
        {
            name: "a machine that died",
            poll: "unavailable",
            seen: ({ result }) => expect(result?.syntheticFailure?.reason).toBe("sandbox-dead"),
        },
        { name: "a passed deadline", deadlineMs: 50_000, poll: "running", seen: ({ error }) => expect(error).toBeInstanceOf(ExecTimeoutError) },
        {
            name: "a refused exec token",
            poll: "refused",
            seen: ({ error }) => expect(errorMessageOf(error)).toContain("refused the exec token"),
        },
    ];
    for (const { name, deadlineMs, poll, seen } of ends) {
        const end = (elapsed: number) => (elapsed < 40_000 || poll === "running" ? running() : poll);
        const deps: ExecDeps = { isAlive: () => Promise.resolve({ alive: false }) };

        test(`holds ${name} until the host confirms`, async () => {
            const { outcome, endedAtMs } = await execUnder((elapsed) => (elapsed < 400_000 ? "outage" : "confirms"), end, { deadlineMs, deps });
            seen(outcome);
            expect(endedAtMs).toBeGreaterThanOrEqual(400_000);
        });

        test(`gives the refusal in place of ${name}`, async () => {
            const { outcome } = await execUnder((elapsed) => (elapsed < 400_000 ? "outage" : "refuses"), end, { deadlineMs, deps });
            expect(outcome).toEqual({ error: REFUSED });
        });
    }

    test("a cancel ends the exec during an outage, with no output", async () => {
        const { outcome, emitted, endedAtMs } = await execUnder(
            () => "outage",
            (elapsed) => running(elapsed < 30_000 ? [] : [event(1)], elapsed < 30_000 ? 0 : 1),
            { cancelledAtMs: 60_000 },
        );
        expect(outcome.error).toBeInstanceOf(DBOSErrors.DBOSWorkflowCancelledError);
        expect(endedAtMs).toBeLessThan(80_000);
        expect(emitted).toEqual([]);
    });

    /** A running answer of exactly `length` characters that brings the events `seqs`. */
    function answerOf({ seqs, length }: { readonly seqs: readonly number[]; readonly length: number }): Record<string, unknown> {
        const body = (pad: string) =>
            running(
                seqs.map((n) => ({ seq: n, payload: { n, pad: n === seqs[0] ? pad : "" } })),
                seqs.at(-1),
            );
        return body("x".repeat(length - JSON.stringify(body("")).length));
    }
    const HALF_OF_THE_CAP = 8 * 1024 * 1024;
    const half = (...seqs: number[]) => ({ seqs, length: HALF_OF_THE_CAP });

    for (const { name, answers, kept, dropped } of [
        { name: "all events at the cap", answers: [half(1), half(2)], kept: [1, 2], dropped: 0 },
        { name: "no oldest answer past the cap", answers: [half(1, 2), { seqs: [3], length: HALF_OF_THE_CAP + 1 }], kept: [3], dropped: 2 },
        {
            name: "no answer that passes the cap alone",
            answers: [
                { seqs: [1], length: 100 },
                { seqs: [2], length: 2 * HALF_OF_THE_CAP + 1 },
                { seqs: [3], length: 100 },
            ],
            kept: [3],
            dropped: 2,
        },
    ]) {
        test(`holds ${name}, and logs one warning when an event is lost`, async () => {
            const { outcome, emitted, warnings } = await execUnder(
                (elapsed) => (elapsed < 90_000 ? "outage" : "confirms"),
                (elapsed) => {
                    const past = Math.floor((elapsed - 30_000) / 3_000);
                    const last = answers.at(-1)?.seqs.at(-1) ?? 0;
                    if (elapsed >= 120_000) return { ...completed, cursor: last };
                    if (past < 0) return running();
                    const answer = answers[past];
                    return answer === undefined ? running([], last) : answerOf(answer);
                },
            );
            expect(outcome).toEqual({ result: okResult });
            expect(emitted.map(({ n }) => n)).toEqual(kept);
            expect(warnings).toEqual(
                dropped === 0 ? [] : [`exec[${EXEC_ID}]: ${dropped} progress event(s) dropped during an outage of the host; the terminal result is unaffected`],
            );
        });
    }
});
