import { afterEach, describe, expect, onTestFinished, test } from "bun:test";
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { err, ok, type Result } from "neverthrow";

import { noUpdateNoticeVar, processEnv, updateNoticeSuppressed } from "../../../lib/env.ts";
import { __setCompiledBinaryForTest } from "../../../lib/install_context.ts";
import { isPidAlive } from "../../../lib/lock.ts";
import { clearEnvVars } from "../../../test_support/env_vars.ts";
import { fetchInputUrl } from "../../../test_support/fake_fetch.ts";
import { manualTimer } from "../../../test_support/license.ts";
import { pidIn, scriptExited, watchNextPipe, writePid } from "../../../test_support/processes.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { runPastLimit, until } from "../../../test_support/until.ts";
import { fakeRelease, scriptBinary, writeScript } from "../../../test_support/updates.ts";
import type { GateState, StagedBundle } from "../../license/gate.ts";
import { createUpdateService, readLatestCli, stageCli, type CliStageOpts, type StagedCli, type UpdateOpts, type UpdateService } from "../service.ts";

const CURRENT = "0.29.5";
const NEWER = "0.30.0";
const SERVED = "v1.2.3";
const OFFERED = "v1.3.0";
const START = Date.parse("2026-12-15T10:00:00.000Z");
const MINUTE = 60_000;

/** The license gate as the service sees it: the served bundle, the license question, and the bundle offer. */
type FakeGate = {
    readonly bundle: Parameters<typeof createUpdateService>[0]["bundle"];
    /** The version that `/gui/` serves, or `null`. */
    served(): string | null;
    setState(next: GateState): void;
    /** The versions of each staged bundle that the update discarded. */
    discarded(): string[];
    rechecks(): number;
    stages(): number;
};

/**
 * A gate that serves `served`, answers the license question with `latest`, and offers `offer` at the bundle route. An
 * offer of the served version stages nothing, as the real gate does.
 */
function fakeGate(opts: {
    readonly served?: string | null;
    readonly latest?: () => Promise<string | null>;
    readonly offer?: () => Promise<Result<string, string>>;
}): FakeGate {
    const servedAtStart = opts.served === undefined ? SERVED : opts.served;
    let state: GateState = servedAtStart === null ? { state: "idle" } : { state: "ready", version: servedAtStart, root: `/gui/${servedAtStart}` };
    const discarded: string[] = [];
    let rechecks = 0;
    let stages = 0;
    const offer = opts.offer ?? (() => Promise.resolve(ok(OFFERED)));
    return {
        bundle: {
            state: () => state,
            recheck: () => {
                rechecks += 1;
                return opts.latest?.() ?? Promise.resolve(OFFERED);
            },
            stageLatestBundle: async (): Promise<Result<StagedBundle | null, string>> => {
                stages += 1;
                const offered = await offer();
                if (offered.isErr()) return err(offered.error);
                const version = offered.value;
                if (state.state === "ready" && state.version === version) return ok(null);
                return ok({
                    version,
                    serve: () => {
                        if (state.state === "ready") state = { ...state, version, root: `/gui/${version}`, previousRoot: state.root };
                    },
                    discard: () => {
                        discarded.push(version);
                        return Promise.resolve();
                    },
                });
            },
        },
        served: () => (state.state === "ready" ? state.version : null),
        setState: (next) => {
            state = next;
        },
        discarded: () => [...discarded],
        rechecks: () => rechecks,
        stages: () => stages,
    };
}

/** The CLI install as the service sees it: the version at the binary path. */
type FakeCli = {
    readonly stageCli: UpdateOpts["stageCli"];
    /** The version that the binary path runs. */
    binary(): string;
    /** The version of each stage that the service asked for. */
    asked(): string[];
};

/**
 * A CLI whose stage gives `stage`, whose install waits for `installing`, whose new binary runs with `run`, and which keeps
 * the old binary for a roll back when `keepsPrevious` (an `install.sh` install). A failed run puts the old binary back,
 * as the real install does.
 */
function fakeCli(
    opts: {
        readonly stage?: () => Promise<Result<void, string>>;
        readonly installing?: Promise<undefined>;
        readonly run?: (version: string) => Result<string, string>;
        readonly keepsPrevious?: boolean;
    } = {},
): FakeCli {
    let binary = CURRENT;
    const asked: string[] = [];
    return {
        stageCli: async (version): Promise<Result<StagedCli, string>> => {
            asked.push(version);
            const result = await (opts.stage?.() ?? Promise.resolve(ok(undefined)));
            if (result.isErr()) return err(result.error);
            return ok({
                install: async () => {
                    await opts.installing;
                    const previous = binary;
                    binary = version;
                    const ran = opts.run?.(version) ?? ok(version);
                    if (ran.isErr()) binary = previous;
                    return ran;
                },
                rollBack: () => {
                    if (opts.keepsPrevious === false) return false;
                    binary = CURRENT;
                    return true;
                },
            });
        },
        binary: () => binary,
        asked: () => [...asked],
    };
}

/** A service over `gate` and `cli`, with a clock and a timer that the test moves. */
function serviceWith(
    gate: FakeGate,
    cli: FakeCli,
    over: {
        readonly latestCli?: () => Promise<string | null>;
        readonly restart?: () => Result<void, string>;
        readonly hasSessions?: () => boolean;
    } = {},
): { service: UpdateService; clock: { now: number }; timer: ReturnType<typeof manualTimer>; restarts: () => number; latestReads: () => number } {
    const clock = { now: START };
    const timer = manualTimer();
    let restarts = 0;
    let latestReads = 0;
    const service = createUpdateService(
        {
            bundle: gate.bundle,
            hasSessions: over.hasSessions ?? (() => true),
            restart: () => {
                restarts += 1;
                return over.restart?.() ?? ok(undefined);
            },
        },
        {
            now: () => clock.now,
            every: timer.every,
            cliVersion: CURRENT,
            latestCli: () => {
                latestReads += 1;
                return over.latestCli?.() ?? Promise.resolve(NEWER);
            },
            stageCli: cli.stageCli,
        },
    );
    return { service, clock, timer, restarts: () => restarts, latestReads: () => latestReads };
}

/** Wait until the apply leaves its download and install phases: `idle`, `restarting`, or `failed`. */
async function settledApply(service: UpdateService): Promise<void> {
    await until(() => !["downloading", "installing"].includes(service.state().apply.state));
}

describe("the check", () => {
    test("a newer CLI and a license answer with no bundle version: only the CLI is available", async () => {
        const { service } = serviceWith(fakeGate({ latest: () => Promise.resolve(null) }), fakeCli());

        await service.check();

        expect(service.state()).toMatchObject({ cli: { current: CURRENT, latest: NEWER }, bundle: { current: "1.2.3", latest: null }, available: true });
    });

    test("a release read that fails, and a bundle version equal to the served one: nothing is available", async () => {
        const { service } = serviceWith(fakeGate({ latest: () => Promise.resolve(SERVED) }), fakeCli(), { latestCli: () => Promise.resolve(null) });

        await service.check();

        expect(service.state()).toStrictEqual({
            cli: { current: CURRENT, latest: null },
            bundle: { current: "1.2.3", latest: "1.2.3" },
            available: false,
            checkedAt: new Date(START).toISOString(),
            apply: { state: "idle", error: null },
        });
    });

    test("a bundle that is no longer served after the check is not available", async () => {
        const gate = fakeGate({});
        const { service } = serviceWith(gate, fakeCli(), { latestCli: () => Promise.resolve(CURRENT) });
        await service.check();
        expect(service.state().available).toBe(true);

        gate.setState({ state: "idle" });

        expect(service.state()).toMatchObject({ bundle: { current: null, latest: null }, available: false });
    });

    test("no served bundle: bundle.current and bundle.latest are null", async () => {
        const { service } = serviceWith(fakeGate({ served: null }), fakeCli(), { latestCli: () => Promise.resolve(CURRENT) });

        await service.check();

        expect(service.state()).toMatchObject({ bundle: { current: null, latest: null }, available: false });
    });

    test("a check while one runs joins it", async () => {
        const read = Promise.withResolvers<string | null>();
        const gate = fakeGate({});
        const { service, latestReads } = serviceWith(gate, fakeCli(), { latestCli: () => read.promise });

        const first = service.check();
        const second = service.check();
        read.resolve(NEWER);
        await Promise.all([first, second]);

        expect(latestReads()).toBe(1);
        expect(gate.rechecks()).toBe(1);
        expect(service.state().cli.latest).toBe(NEWER);
    });

    test("a check that throws keeps the values of the last check", async () => {
        let fault = false;
        const { service, clock } = serviceWith(fakeGate({}), fakeCli(), {
            latestCli: () => (fault ? Promise.reject(new Error("a fault")) : Promise.resolve(NEWER)),
        });
        await service.check();
        fault = true;
        clock.now = START + 40 * MINUTE;

        await service.check();

        expect(service.state()).toMatchObject({ cli: { latest: NEWER }, bundle: { latest: "1.3.0" }, checkedAt: new Date(START).toISOString() });
    });
});

describe("the look of the check", () => {
    test("no browser session: 30 minutes of looks read no release and ask Nexus nothing", async () => {
        const gate = fakeGate({});
        const { service, clock, timer, latestReads } = serviceWith(gate, fakeCli(), { hasSessions: () => false });

        service.watch();
        for (let minute = 1; minute <= 31; minute += 1) {
            clock.now = START + minute * MINUTE;
            await timer.tick();
        }

        expect(latestReads()).toBe(0);
        expect(gate.rechecks()).toBe(0);
        expect(service.state().checkedAt).toBeNull();
    });

    test("the first look runs at the first request, thus a successor checks at the first read of the tab", async () => {
        const { service } = serviceWith(fakeGate({}), fakeCli());

        service.watch();
        await until(() => service.state().checkedAt !== null);

        expect(service.state().checkedAt).toBe(new Date(START).toISOString());
    });

    test("a browser session and a check 30 minutes ago: the look checks again", async () => {
        const { service, clock, timer, latestReads } = serviceWith(fakeGate({}), fakeCli());
        service.watch();
        await until(() => service.state().checkedAt !== null);

        clock.now = START + 29 * MINUTE;
        await timer.tick();
        expect(latestReads()).toBe(1);

        clock.now = START + 30 * MINUTE;
        await timer.tick();
        expect(latestReads()).toBe(2);
        expect(service.state().checkedAt).toBe(new Date(START + 30 * MINUTE).toISOString());
    });

    test("each request starts the look once, with a look each minute", () => {
        const { service, timer } = serviceWith(fakeGate({}), fakeCli());

        service.watch();
        service.watch();

        expect(timer.intervals()).toEqual([MINUTE]);
    });
});

describe("the apply", () => {
    test("nothing to update: the apply is unavailable, and nothing downloads", async () => {
        const gate = fakeGate({ latest: () => Promise.resolve(SERVED) });
        const cli = fakeCli();
        const { service } = serviceWith(gate, cli, { latestCli: () => Promise.resolve(CURRENT) });
        await service.check();

        expect(service.apply()).toBe("unavailable");
        expect(gate.stages()).toBe(0);
        expect(cli.asked()).toEqual([]);
        expect(service.state().apply).toEqual({ state: "idle", error: null });
    });

    test("an update that runs: a second apply gets running, and the first continues", async () => {
        const download = Promise.withResolvers<undefined>();
        const cli = fakeCli({
            stage: async () => {
                await download.promise;
                return ok(undefined);
            },
        });
        const { service } = serviceWith(fakeGate({}), cli);
        await service.check();

        expect(service.apply()).toBe("started");
        expect(service.state().apply).toEqual({ state: "downloading", error: null });
        expect(service.apply()).toBe("running");

        download.resolve(undefined);
        await settledApply(service);
        expect(service.state().apply).toEqual({ state: "restarting", error: null });
        expect(cli.asked()).toEqual([NEWER]);
    });

    test("the apply is installing while the CLI goes in place", async () => {
        const installing = Promise.withResolvers<undefined>();
        const gate = fakeGate({});
        const cli = fakeCli({ installing: installing.promise });
        const { service, restarts } = serviceWith(gate, cli);
        await service.check();

        service.apply();
        await until(() => service.state().apply.state !== "downloading");

        expect(service.state().apply).toEqual({ state: "installing", error: null });
        expect(service.apply()).toBe("running");
        expect(cli.binary()).toBe(CURRENT);
        expect(gate.served()).toBe(SERVED);
        installing.resolve(undefined);
        await settledApply(service);
        expect(service.state().apply).toEqual({ state: "restarting", error: null });
        expect(restarts()).toBe(1);
    });

    test("a bundle-only update serves the new bundle in the same process and ends idle", async () => {
        const gate = fakeGate({});
        const cli = fakeCli();
        const { service, restarts } = serviceWith(gate, cli, { latestCli: () => Promise.resolve(CURRENT) });
        await service.check();

        expect(service.apply()).toBe("started");
        await settledApply(service);

        expect(gate.served()).toBe(OFFERED);
        expect(service.state()).toMatchObject({ bundle: { current: "1.3.0", latest: "1.3.0" }, available: false, apply: { state: "idle", error: null } });
        expect(restarts()).toBe(0);
        expect(cli.asked()).toEqual([]);
    });

    test("a CLI and bundle update installs the CLI, restarts in the same apply, and serves the bundle", async () => {
        const gate = fakeGate({});
        const cli = fakeCli();
        const { service, restarts } = serviceWith(gate, cli);
        await service.check();

        service.apply();
        await settledApply(service);

        expect(cli.binary()).toBe(NEWER);
        expect(gate.served()).toBe(OFFERED);
        expect(restarts()).toBe(1);
        expect(service.state().apply).toEqual({ state: "restarting", error: null });
    });

    test("a CLI-only update asks no bundle", async () => {
        const gate = fakeGate({ latest: () => Promise.resolve(SERVED) });
        const cli = fakeCli();
        const { service, restarts } = serviceWith(gate, cli);
        await service.check();

        service.apply();
        await settledApply(service);

        expect(gate.stages()).toBe(0);
        expect(gate.served()).toBe(SERVED);
        expect(cli.binary()).toBe(NEWER);
        expect(restarts()).toBe(1);
    });

    test("a failed CLI download changes nothing and removes the staged bundle", async () => {
        const gate = fakeGate({});
        const cli = fakeCli({ stage: () => Promise.resolve(err("The download of the release failed: HTTP 500.")) });
        const { service, restarts } = serviceWith(gate, cli);
        await service.check();

        service.apply();
        await settledApply(service);

        expect(service.state().apply).toEqual({ state: "failed", error: { message: "The download of the release failed: HTTP 500." } });
        expect(cli.binary()).toBe(CURRENT);
        expect(gate.served()).toBe(SERVED);
        expect(gate.discarded()).toEqual([OFFERED]);
        expect(restarts()).toBe(0);
    });

    test("a bundle with a wrong digest changes nothing, and the CLI does not download", async () => {
        const gate = fakeGate({ offer: () => Promise.resolve(err("The bundle archive does not match its SHA-256.")) });
        const cli = fakeCli();
        const { service } = serviceWith(gate, cli);
        await service.check();

        service.apply();
        await settledApply(service);

        expect(service.state().apply).toEqual({ state: "failed", error: { message: "The bundle archive does not match its SHA-256." } });
        expect(gate.served()).toBe(SERVED);
        expect(cli.asked()).toEqual([]);
        expect(cli.binary()).toBe(CURRENT);
    });

    test("a new binary that does not run: no restart, the served bundle stays, and the staged bundle goes", async () => {
        const gate = fakeGate({});
        const cli = fakeCli({ run: () => err("The new Inflexa does not start: inflexa --version ended with the status 1.") });
        const { service, restarts } = serviceWith(gate, cli);
        await service.check();

        service.apply();
        await settledApply(service);

        expect(service.state().apply).toEqual({
            state: "failed",
            error: { message: "The new Inflexa does not start: inflexa --version ended with the status 1." },
        });
        expect(cli.binary()).toBe(CURRENT);
        expect(gate.served()).toBe(SERVED);
        expect(gate.discarded()).toEqual([OFFERED]);
        expect(restarts()).toBe(0);
    });

    test("a successor that does not start: the old binary goes back, and the served bundle stays", async () => {
        const gate = fakeGate({});
        const cli = fakeCli();
        const { service } = serviceWith(gate, cli, { restart: () => err("spawn ENOENT") });
        await service.check();

        service.apply();
        await settledApply(service);

        expect(service.state().apply).toEqual({
            state: "failed",
            error: { message: "The server could not start its successor (spawn ENOENT). Inflexa put back the binary that ran before." },
        });
        expect(cli.binary()).toBe(CURRENT);
        expect(gate.served()).toBe(SERVED);
        expect(gate.discarded()).toEqual([OFFERED]);
    });

    test("a successor that does not start after a package manager install: the new version runs at the next start", async () => {
        const cli = fakeCli({ keepsPrevious: false });
        const { service } = serviceWith(fakeGate({}), cli, { restart: () => err("spawn ENOENT") });
        await service.check();

        service.apply();
        await settledApply(service);

        expect(service.state().apply).toEqual({
            state: "failed",
            error: { message: `The server could not start its successor (spawn ENOENT). Inflexa ${NEWER} runs at the next start of Inflexa.` },
        });
        expect(cli.binary()).toBe(NEWER);
    });

    test("a failed apply lets a new apply start", async () => {
        let attempt = 0;
        const cli = fakeCli({ stage: () => Promise.resolve(attempt++ === 0 ? err("The download of the release failed.") : ok(undefined)) });
        const { service } = serviceWith(fakeGate({}), cli);
        await service.check();
        service.apply();
        await settledApply(service);
        expect(service.state().apply.state).toBe("failed");

        expect(service.apply()).toBe("started");
        await settledApply(service);

        expect(service.state().apply).toEqual({ state: "restarting", error: null });
        expect(cli.binary()).toBe(NEWER);
    });

    test("an offer of the served version: the served bundle is the latest, and nothing changes", async () => {
        const gate = fakeGate({ offer: () => Promise.resolve(ok(SERVED)) });
        const { service, restarts } = serviceWith(gate, fakeCli(), { latestCli: () => Promise.resolve(CURRENT) });
        await service.check();

        service.apply();
        await settledApply(service);

        expect(service.state()).toMatchObject({ bundle: { current: "1.2.3", latest: "1.2.3" }, available: false, apply: { state: "idle", error: null } });
        expect(gate.discarded()).toEqual([]);
        expect(restarts()).toBe(0);
    });

    test("a check that asked before a bundle apply served its bundle keeps no bundle version", async () => {
        let answer: PromiseWithResolvers<string | null> | null = null;
        const gate = fakeGate({ latest: () => answer?.promise ?? Promise.resolve(OFFERED) });
        const { service } = serviceWith(gate, fakeCli(), { latestCli: () => Promise.resolve(CURRENT) });
        await service.check();
        const late = Promise.withResolvers<string | null>();
        answer = late;
        const check = service.check();

        service.apply();
        await settledApply(service);
        expect(gate.served()).toBe(OFFERED);
        late.resolve(SERVED);
        await check;

        expect(service.state()).toMatchObject({ bundle: { current: "1.3.0", latest: "1.3.0" }, available: false });
    });
});

describe("readLatestCli", () => {
    let restoreEnv: (() => void) | null = null;
    afterEach(() => {
        restoreEnv?.();
        restoreEnv = null;
    });

    const redirect = (urls: string[]) => (input: string | URL | Request) => {
        urls.push(fetchInputUrl(input));
        return Promise.resolve(new Response(null, { status: 302, headers: { location: `https://github.com/inflexa-ai/inflexa/releases/tag/v${NEWER}` } }));
    };

    test("a server that the launcher started reads the release redirect", async () => {
        restoreEnv = clearEnvVars(processEnv(), [noUpdateNoticeVar]);
        processEnv()[noUpdateNoticeVar] = "1";
        expect(updateNoticeSuppressed()).toBe(true);
        const urls: string[] = [];

        expect(await readLatestCli(redirect(urls), { compiled: true, development: false })).toBe(NEWER);
        expect(urls).toEqual(["https://github.com/inflexa-ai/inflexa/releases/latest"]);
    });

    test("a build from source and a development build read nothing", async () => {
        const urls: string[] = [];

        expect(await readLatestCli(redirect(urls), { compiled: false, development: false })).toBeNull();
        expect(await readLatestCli(redirect(urls), { compiled: true, development: true })).toBeNull();
        expect(urls).toEqual([]);
    });

    test("a release read that fails gives null", async () => {
        expect(await readLatestCli(() => Promise.reject(new Error("offline")), { compiled: true, development: false })).toBeNull();
    });
});

describe("stageCli", () => {
    const roots: string[] = [];
    function root(): string {
        const path = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-update-service-")));
        roots.push(path);
        return path;
    }

    afterEach(() => {
        __setCompiledBinaryForTest(null);
        for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
    });

    function stageOpts(execPath: string, over: Partial<CliStageOpts> = {}): CliStageOpts {
        return { execPath, currentVersion: CURRENT, installTimeoutMs: 10_000, versionTimeoutMs: 10_000, ...over };
    }

    /** Kill each process whose command line holds `dir` when the test ends, thus a child that a failed test leaves ends too. */
    function killAtEnd(dir: string): void {
        onTestFinished(() => void Bun.spawnSync(["pkill", "-KILL", "-f", dir]));
    }

    /** An `install.sh` binary at `<dir>/inflexa` that runs `CURRENT`. */
    function installerBinary(): { dir: string; binary: string } {
        const dir = root();
        const binary = join(dir, "inflexa");
        writeScript(binary, scriptBinary(CURRENT));
        return { dir, binary };
    }

    describe("an install.sh install", () => {
        test("a CLI update puts the release in place, keeps the old binary as .prev, and gives the new version", async () => {
            __setCompiledBinaryForTest(true);
            const { dir, binary } = installerBinary();

            const staged = await awaitOk(stageCli(NEWER, stageOpts(binary, { fetch: fakeRelease(scriptBinary(NEWER)).fetch })));
            expect(readFileSync(binary, "utf8")).toBe(scriptBinary(CURRENT));

            expect(await awaitOk(staged.install())).toBe(NEWER);
            expect(readFileSync(binary, "utf8")).toBe(scriptBinary(NEWER));
            expect(readFileSync(`${binary}.prev`, "utf8")).toBe(scriptBinary(CURRENT));
            expect(readdirSync(dir).toSorted()).toEqual(["inflexa", "inflexa.prev"]);
        });

        test("a roll back after the install puts the old binary back", async () => {
            __setCompiledBinaryForTest(true);
            const { dir, binary } = installerBinary();
            const staged = await awaitOk(stageCli(NEWER, stageOpts(binary, { fetch: fakeRelease(scriptBinary(NEWER)).fetch })));
            await awaitOk(staged.install());

            expect(staged.rollBack()).toBe(true);

            expect(readFileSync(binary, "utf8")).toBe(scriptBinary(CURRENT));
            expect(readdirSync(dir)).toEqual(["inflexa"]);
        });

        test("a binary that runs through a link keeps .prev beside the real file", async () => {
            __setCompiledBinaryForTest(true);
            const { dir, binary } = installerBinary();
            const links = join(root(), "bin");
            mkdirSync(links);
            symlinkSync(binary, join(links, "inflexa"));

            const staged = await awaitOk(stageCli(NEWER, stageOpts(join(links, "inflexa"), { fetch: fakeRelease(scriptBinary(NEWER)).fetch })));
            await awaitOk(staged.install());

            expect(readdirSync(dir).toSorted()).toEqual(["inflexa", "inflexa.prev"]);
            expect(readdirSync(links)).toEqual(["inflexa"]);
            expect(readFileSync(join(links, "inflexa"), "utf8")).toBe(scriptBinary(NEWER));
        });

        test("a new binary whose --version exits with 1 puts the old binary back", async () => {
            __setCompiledBinaryForTest(true);
            const { dir, binary } = installerBinary();
            const staged = await awaitOk(stageCli(NEWER, stageOpts(binary, { fetch: fakeRelease(scriptBinary(NEWER, 1)).fetch })));

            expect((await staged.install())._unsafeUnwrapErr()).toBe(
                `The new Inflexa does not start: ${binary} --version ended with the status 1. Inflexa put back the binary that ran before.`,
            );
            expect(readFileSync(binary, "utf8")).toBe(scriptBinary(CURRENT));
            expect(readdirSync(dir)).toEqual(["inflexa"]);
        });

        test("a release that runs the current version is not a new release", async () => {
            __setCompiledBinaryForTest(true);
            const { binary } = installerBinary();
            const staged = await awaitOk(stageCli(NEWER, stageOpts(binary, { fetch: fakeRelease(scriptBinary(CURRENT)).fetch })));

            expect((await staged.install())._unsafeUnwrapErr()).toBe(
                `The update put no new release in place: ${binary} still runs ${CURRENT}. Inflexa put back the binary that ran before.`,
            );
            expect(readFileSync(binary, "utf8")).toBe(scriptBinary(CURRENT));
        });

        test("a failed download changes nothing and leaves no staged file", async () => {
            __setCompiledBinaryForTest(true);
            const { dir, binary } = installerBinary();

            const staged = await stageCli(NEWER, stageOpts(binary, { fetch: fakeRelease(scriptBinary(NEWER), 500).fetch }));

            expect(staged._unsafeUnwrapErr()).toContain("500");
            expect(readFileSync(binary, "utf8")).toBe(scriptBinary(CURRENT));
            expect(readdirSync(dir)).toEqual(["inflexa"]);
        });

        test("a --version that runs past its limit fails, names the limit, and puts the old binary back", async () => {
            __setCompiledBinaryForTest(true);
            const { dir, binary } = installerBinary();
            killAtEnd(dir);
            const release = fakeRelease(`#!/bin/sh\nexec sleep 5\n`);
            const staged = await awaitOk(stageCli(NEWER, stageOpts(binary, { fetch: release.fetch, versionTimeoutMs: 500 })));

            expect((await staged.install())._unsafeUnwrapErr()).toBe(
                `The new Inflexa does not start: ${binary} --version did not end within 0.5 s. Inflexa put back the binary that ran before.`,
            );
            expect(readFileSync(binary, "utf8")).toBe(scriptBinary(CURRENT));
            expect(readdirSync(dir)).toEqual(["inflexa"]);
        });

        test("scenario: a new binary that ignores SIGTERM — the run ends at its limit, and the old binary goes back", async () => {
            __setCompiledBinaryForTest(true);
            const { dir, binary } = installerBinary();
            killAtEnd(dir);
            const pidFile = join(dir, "version-pid");
            const release = fakeRelease(`#!/bin/sh\ntrap '' TERM\n${writePid("$$", pidFile)}while :; do sleep 0.1; done\n`);
            const staged = await awaitOk(stageCli(NEWER, stageOpts(binary, { fetch: release.fetch, versionTimeoutMs: 500 })));

            const installed = await runPastLimit(
                () => staged.install(),
                500,
                () => existsSync(pidFile),
            );

            expect(installed._unsafeUnwrapErr()).toBe(
                `The new Inflexa does not start: ${binary} --version did not end within 0.5 s. Inflexa put back the binary that ran before.`,
            );
            expect(readFileSync(binary, "utf8")).toBe(scriptBinary(CURRENT));
            expect(isPidAlive(pidIn(pidFile))).toBe(false);
        });

        /**
         * A `--version` body that leaves a child on its output, prints `NEWER`, then ends with `end`. The run sends no signal
         * after the exit of its child, thus the child outlives the run and dies when the test ends.
         */
        function leavesChild(dir: string, end: string): { body: string; childPid: () => number; exited: () => boolean } {
            const childFile = join(dir, "child-pid");
            const ownFile = join(dir, "version-pid");
            const duration = `5.${randomInt(100_000)}`;
            onTestFinished(() => void Bun.spawnSync(["pkill", "-KILL", "-f", `sleep ${duration}`]));
            return {
                body: `#!/bin/sh\nsleep ${duration} &\n${writePid("$!", childFile)}echo ${NEWER}\n${writePid("$$", ownFile)}${end}\n`,
                childPid: () => pidIn(childFile),
                exited: () => scriptExited(ownFile),
            };
        }

        test("a new binary that exits 0 and leaves a child on its output gives the version that it printed before the limit", async () => {
            __setCompiledBinaryForTest(true);
            const { dir, binary } = installerBinary();
            const script = leavesChild(dir, "exit 0");
            const staged = await awaitOk(stageCli(NEWER, stageOpts(binary, { fetch: fakeRelease(script.body).fetch, versionTimeoutMs: 500 })));

            const stdout = watchNextPipe("stdout");

            const installed = await runPastLimit(
                () => staged.install(),
                500,
                () => stdout() === `${NEWER}\n` && script.exited(),
            );

            expect(installed._unsafeUnwrap()).toBe(NEWER);
            // The run ended at its limit, and it did not wait for the end of the child.
            expect(isPidAlive(script.childPid())).toBe(true);
            expect(readFileSync(binary, "utf8")).toBe(script.body);
        });

        test.each([
            ["exits with the status 3", "exit 3", "ended with the status 3."],
            ["a signal ends", "kill -9 $$", "ended with SIGKILL."],
        ])("a new binary that leaves a child on its output and %s fails with that reason, and the old binary goes back", async (_name, end, reason) => {
            __setCompiledBinaryForTest(true);
            const { dir, binary } = installerBinary();
            const script = leavesChild(dir, end);
            const staged = await awaitOk(stageCli(NEWER, stageOpts(binary, { fetch: fakeRelease(script.body).fetch, versionTimeoutMs: 500 })));

            const installed = await runPastLimit(() => staged.install(), 500, script.exited);

            expect(installed._unsafeUnwrapErr()).toBe(
                `The new Inflexa does not start: ${binary} --version ${reason} Inflexa put back the binary that ran before.`,
            );
            expect(readFileSync(binary, "utf8")).toBe(scriptBinary(CURRENT));
        });

        test("a --version that a signal ends, or that prints past its bound, fails with its reason, and the old binary goes back", async () => {
            __setCompiledBinaryForTest(true);
            const cases = [
                [`#!/bin/sh\nkill -9 $$\n`, "ended with SIGKILL."],
                [`#!/bin/sh\nhead -c 5000 /dev/zero | tr '\\0' x\n`, "printed more than 4096 bytes."],
            ] as const;
            for (const [body, reason] of cases) {
                const { binary } = installerBinary();
                const staged = await awaitOk(stageCli(NEWER, stageOpts(binary, { fetch: fakeRelease(body).fetch })));

                expect((await staged.install())._unsafeUnwrapErr()).toBe(
                    `The new Inflexa does not start: ${binary} --version ${reason} Inflexa put back the binary that ran before.`,
                );
                expect(readFileSync(binary, "utf8")).toBe(scriptBinary(CURRENT));
            }
        });

        test("a new binary that the system cannot start puts the old binary back", async () => {
            __setCompiledBinaryForTest(true);
            const { dir, binary } = installerBinary();
            const release = fakeRelease("\u0000not a program\n");
            const staged = await awaitOk(stageCli(NEWER, stageOpts(binary, { fetch: release.fetch })));

            const message = (await staged.install())._unsafeUnwrapErr();

            expect(message).toStartWith(`The new Inflexa does not start: Error: ENOEXEC`);
            expect(message).toEndWith(` Inflexa put back the binary that ran before.`);
            expect(readFileSync(binary, "utf8")).toBe(scriptBinary(CURRENT));
            expect(readdirSync(dir)).toEqual(["inflexa"]);
        });
    });

    describe("a Homebrew install", () => {
        /**
         * A Homebrew prefix with the keg of `CURRENT`, its `opt` link, and a `brew` script with `body`. The script writes
         * its arguments and `HOMEBREW_AUTO_UPDATE_SECS` to `<prefix>/brew-call`.
         */
        function homebrew(body: (prefix: string) => string): { prefix: string; execPath: string } {
            const prefix = root();
            const keg = join(prefix, "Cellar", "inflexa", CURRENT);
            mkdirSync(join(keg, "bin"), { recursive: true });
            writeScript(join(keg, "bin", "inflexa"), scriptBinary(CURRENT));
            mkdirSync(join(prefix, "opt"));
            symlinkSync(keg, join(prefix, "opt", "inflexa"));
            mkdirSync(join(prefix, "bin"));
            writeScript(join(prefix, "bin", "brew"), `#!/bin/sh\necho "$* $HOMEBREW_AUTO_UPDATE_SECS" > "${prefix}/brew-call"\n${body(prefix)}`);
            return { prefix, execPath: join(keg, "bin", "inflexa") };
        }

        /** The body of a `brew` that installs the keg of `NEWER` and moves the `opt` link to it, as `brew upgrade` does. */
        function upgradeTo(prefix: string): string {
            const keg = join(prefix, "Cellar", "inflexa", NEWER);
            return `mkdir -p "${keg}/bin"\nprintf '#!/bin/sh\\necho ${NEWER}\\n' > "${keg}/bin/inflexa"\nchmod 755 "${keg}/bin/inflexa"\nln -sfn "${keg}" "${prefix}/opt/inflexa"\n`;
        }

        test("the server runs the brew of its prefix with a fresh tap, then the opt path", async () => {
            __setCompiledBinaryForTest(true);
            const { prefix, execPath } = homebrew(upgradeTo);
            const staged = await awaitOk(stageCli(NEWER, stageOpts(execPath)));

            expect(await awaitOk(staged.install())).toBe(NEWER);
            expect(readFileSync(join(prefix, "brew-call"), "utf8")).toBe("upgrade inflexa-ai/tap/inflexa 0\n");
            expect(staged.rollBack()).toBe(false);
        });

        test("a brew upgrade that installs no new version fails", async () => {
            __setCompiledBinaryForTest(true);
            const { prefix, execPath } = homebrew(() => "exit 0\n");
            const staged = await awaitOk(stageCli(NEWER, stageOpts(execPath)));

            expect((await staged.install())._unsafeUnwrapErr()).toBe(
                `The update put no new release in place: ${join(prefix, "opt", "inflexa", "bin", "inflexa")} still runs ${CURRENT}.`,
            );
        });

        test("a brew that a signal ends names the signal and the server log", async () => {
            __setCompiledBinaryForTest(true);
            const { prefix, execPath } = homebrew(() => "kill -9 $$\n");
            const staged = await awaitOk(stageCli(NEWER, stageOpts(execPath)));

            expect((await staged.install())._unsafeUnwrapErr()).toStartWith(`${join(prefix, "bin", "brew")} upgrade ended with SIGKILL. The server log `);
        });

        test("a brew that ignores SIGTERM ends at its limit with each of its children", async () => {
            __setCompiledBinaryForTest(true);
            const { prefix, execPath } = homebrew((at) => `trap '' TERM\nsleep 30 &\n${writePid("$!", join(at, "child-pid"))}wait\n`);
            killAtEnd(prefix);
            const staged = await awaitOk(stageCli(NEWER, stageOpts(execPath, { installTimeoutMs: 500 })));

            const installed = await runPastLimit(
                () => staged.install(),
                500,
                () => existsSync(join(prefix, "child-pid")),
            );

            expect(installed._unsafeUnwrapErr()).toStartWith(`${join(prefix, "bin", "brew")} upgrade did not end within 0.5 s. The server log `);
            const child = pidIn(join(prefix, "child-pid"));
            await until(() => !isPidAlive(child));
            expect(isPidAlive(child)).toBe(false);
        });

        test("a brew upgrade that fails names the server log", async () => {
            __setCompiledBinaryForTest(true);
            const { prefix, execPath } = homebrew(() => "exit 1\n");
            const staged = await awaitOk(stageCli(NEWER, stageOpts(execPath)));

            const message = (await staged.install())._unsafeUnwrapErr();

            expect(message).toStartWith(`${join(prefix, "bin", "brew")} upgrade ended with the status 1. The server log `);
            expect(message).toEndWith(" holds its output.");
        });
    });

    describe("an npm install", () => {
        test("a global install runs npm with its prefix, then the binary path", async () => {
            __setCompiledBinaryForTest(true);
            const prefix = root();
            const bin = join(prefix, "lib", "node_modules", "@inflexa-ai", "inflexa-darwin-arm64", "bin");
            mkdirSync(bin, { recursive: true });
            writeScript(join(bin, "inflexa"), scriptBinary(CURRENT));
            const npm = join(prefix, "npm");
            writeScript(npm, `#!/bin/sh\necho "$*" > "${prefix}/npm-call"\nprintf '#!/bin/sh\\necho ${NEWER}\\n' > "${bin}/inflexa"\n`);

            const staged = await awaitOk(stageCli(NEWER, stageOpts(join(bin, "inflexa"), { which: (name) => (name === "npm" ? npm : null) })));

            expect(await awaitOk(staged.install())).toBe(NEWER);
            expect(readFileSync(join(prefix, "npm-call"), "utf8")).toBe(`install --global --prefix ${prefix} @inflexa-ai/inflexa@latest\n`);
        });

        test("an install outside the global folder changes nothing, and the message names the npm install", async () => {
            __setCompiledBinaryForTest(true);
            const execPath = join(root(), "node_modules", "@inflexa-ai", "inflexa-darwin-arm64", "bin", "inflexa");

            expect((await stageCli(NEWER, stageOpts(execPath)))._unsafeUnwrapErr()).toBe(
                `Inflexa cannot update ${execPath}: it is an npm install outside the global folder of npm. Update it with npm.`,
            );
        });

        test("a server with no npm on its PATH cannot update", async () => {
            __setCompiledBinaryForTest(true);
            const execPath = join(root(), "lib", "node_modules", "@inflexa-ai", "inflexa-darwin-arm64", "bin", "inflexa");

            expect((await stageCli(NEWER, stageOpts(execPath, { which: () => null })))._unsafeUnwrapErr()).toBe(
                "Inflexa cannot update its npm install: the server finds no npm on its PATH.",
            );
        });
    });

    test("a build from source has no release", async () => {
        __setCompiledBinaryForTest(false);

        expect((await stageCli(NEWER, stageOpts(join(root(), "inflexa"))))._unsafeUnwrapErr()).toBe(
            "This is a build from source, which no release replaces. Update the checkout.",
        );
    });
});
