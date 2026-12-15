import { err, ok, type Result } from "neverthrow";

import pkg from "../../../package.json";
import type { UpdateApply, UpdatesState } from "../../api/updates.ts";
import { runBounded } from "../../lib/bounded_run.ts";
import { describeCause } from "../../lib/cause.ts";
import type { FetchLike } from "../../lib/download.ts";
import { env, noUpdateNoticeVar, processEnv } from "../../lib/env.ts";
import { isCompiledBinary } from "../../lib/install_context.ts";
import { getLogger } from "../../lib/log.ts";
import { withoutPrefix } from "../../lib/text.ts";
import { runEvery } from "../../lib/timer.ts";
import type { LicenseGate } from "../license/gate.ts";
import { applyErrorMessage, installStaged, restorePrevious, stageUpdate } from "./apply.ts";
import { installChannel, managerCommand, resolvedPath, stableExecutable, type ManagerCommand } from "./channel.ts";
import { fetchLatestVersion, updateReadAllowed } from "./latest.ts";

/** How old the last check is when the next one runs, while a browser session exists. */
const CHECK_INTERVAL_MS = 30 * 60_000;

/** How often the server looks if a check is due. A look is a comparison, and it follows a sleep of the machine. */
const LOOK_INTERVAL_MS = 60_000;

/** The bytes of `--version` output that the server reads. A version is one short line. */
const VERSION_OUTPUT_MAX_BYTES = 4096;

/**
 * A CLI release that is ready to go in: the verified download of an `install.sh` install, or the command of a package
 * manager. Nothing on disk changed yet.
 */
export type StagedCli = {
    /** Put the release in place, and run `--version` of the stable path. Gives the version that it runs now. */
    install(): Promise<Result<string, string>>;
    /** Put back the binary that ran before `install()`. True when the old binary is back: only `install.sh` keeps it. */
    rollBack(): boolean;
};

/** What the service reads and runs. Tests replace each one. */
export type UpdateOpts = {
    readonly now: () => number;
    /** Run `fn` each `ms`, for the life of the process. */
    readonly every: (ms: number, fn: () => Promise<void>) => void;
    /** The version of the CLI that runs the server. */
    readonly cliVersion: string;
    /** The newest released CLI version, or `null` when the read failed or this build cannot update. */
    readonly latestCli: () => Promise<string | null>;
    /** Download and verify the CLI release `version`, or give the reason for the person that it cannot. */
    readonly stageCli: (version: string) => Promise<Result<StagedCli, string>>;
};

/** The parts of the server that an update uses. The composition root gives them. */
export type UpdateDeps = {
    /** The license gate: the served bundle, the license question of the check, and the bundle of an update. */
    readonly bundle: Pick<LicenseGate, "state" | "recheck" | "stageLatestBundle">;
    readonly hasSessions: () => boolean;
    /** Start the successor of the server and the drain stop. The error is the cause for the person. */
    readonly restart: () => Result<void, string>;
};

/** The updates of one server process, as the routes see them. */
export type UpdateService = {
    state(): UpdatesState;
    /** Read the newest CLI and ask the license question. A call while one runs joins it. */
    check(): Promise<void>;
    /** Start an apply. `unavailable` when no part has a different latest version, `running` while an apply runs. */
    apply(): "started" | "unavailable" | "running";
    /** Start the look of the check, once: each minute it checks when a browser session exists and the check is old. */
    watch(): void;
};

/** A version as the routes give it: the release tag of a bundle has a leading `v`. */
function plainVersion(version: string): string {
    return withoutPrefix(version, "v");
}

/** True when a part has a current and a latest version that are not equal: the latest pair is the rule, not "newer". */
function differs(part: { readonly current: string | null; readonly latest: string | null }): boolean {
    return part.current !== null && part.latest !== null && part.current !== part.latest;
}

/**
 * The updates of the CLI and of the bundle of Inflexa Pro. The service holds the result of the last check and the
 * phase of the apply. The gate holds the served bundle, thus `bundle.current` is read from it at each read.
 *
 * An apply stages each part before it changes one, thus a failed download changes nothing. Then it installs the CLI,
 * runs it, and starts the restart before it serves the bundle: a CLI that does not run, or a successor that does not
 * start, discards the bundle, and the served one stays.
 */
export function createUpdateService(deps: UpdateDeps, opts: UpdateOpts): UpdateService {
    const log = getLogger("update");
    let cliLatest: string | null = null;
    let bundleLatest: string | null = null;
    let checkedAt: number | null = null;
    let phase: UpdateApply = { state: "idle", error: null };
    let checking: Promise<void> | null = null;
    /** Counts the bundles that an apply served. A check that started before one keeps no bundle version. */
    let servedCount = 0;
    let watching = false;

    function bundleCurrent(): string | null {
        const gate = deps.bundle.state();
        return gate.state === "ready" ? plainVersion(gate.version) : null;
    }

    function state(): UpdatesState {
        const cli = { current: opts.cliVersion, latest: cliLatest };
        const current = bundleCurrent();
        // A server that serves no bundle has no bundle to update: the next activation gets the latest one.
        const bundle = { current, latest: current === null ? null : bundleLatest };
        return {
            cli,
            bundle,
            available: differs(cli) || differs(bundle),
            checkedAt: checkedAt === null ? null : new Date(checkedAt).toISOString(),
            apply: phase,
        };
    }

    function check(): Promise<void> {
        checking ??= (async () => {
            const servedAtStart = servedCount;
            const [cli, bundle] = await Promise.all([opts.latestCli(), deps.bundle.recheck()]);
            cliLatest = cli;
            // A check that asked before an apply served a bundle knows an older latest bundle than the served one.
            if (servedCount === servedAtStart) bundleLatest = bundle === null ? null : plainVersion(bundle);
            checkedAt = opts.now();
        })()
            .catch((cause: unknown) => {
                // Each read gives `null` for a failure, thus a throw is a fault that nobody expects. The last values stay.
                log.error({ err: cause }, "an update check failed");
            })
            .finally(() => {
                checking = null;
            });
        return checking;
    }

    function look(): Promise<void> {
        if (!deps.hasSessions() || checking !== null) return Promise.resolve();
        if (checkedAt !== null && opts.now() - checkedAt < CHECK_INTERVAL_MS) return Promise.resolve();
        return check();
    }

    function fail(message: string): void {
        log.warn({ message }, "an update failed");
        phase = { state: "failed", error: { message } };
    }

    async function run(cliVersion: string | null, bundleWanted: boolean): Promise<void> {
        const bundle = bundleWanted ? await deps.bundle.stageLatestBundle() : ok(null);
        if (bundle.isErr()) {
            fail(bundle.error);
            return;
        }
        const staged = bundle.value;
        const cli = cliVersion === null ? ok(null) : await opts.stageCli(cliVersion);
        if (cli.isErr()) {
            await staged?.discard();
            fail(cli.error);
            return;
        }

        phase = { state: "installing", error: null };
        if (cli.value !== null) {
            const installed = await cli.value.install();
            if (installed.isErr()) {
                await staged?.discard();
                fail(installed.error);
                return;
            }
            const restarted = deps.restart();
            if (restarted.isErr()) {
                const restored = cli.value.rollBack();
                await staged?.discard();
                fail(
                    `The server could not start its successor (${restarted.error}). ` +
                        (restored ? "Inflexa put back the binary that ran before." : `Inflexa ${installed.value} runs at the next start of Inflexa.`),
                );
                return;
            }
            phase = { state: "restarting", error: null };
        }
        // No await between the start of the restart and this line: the stop waits for a turn of the event loop, thus the
        // record of the bundle is written before the exit, and the successor serves it.
        if (staged !== null) {
            staged.serve();
            servedCount += 1;
            bundleLatest = plainVersion(staged.version);
        } else if (bundleWanted) {
            // Nexus offered the served version, thus the served bundle is the latest.
            bundleLatest = bundleCurrent();
        }
        if (cli.value === null) phase = { state: "idle", error: null };
    }

    return {
        state,
        check,
        apply() {
            if (phase.state === "downloading" || phase.state === "installing" || phase.state === "restarting") return "running";
            const now = state();
            if (!now.available) return "unavailable";
            phase = { state: "downloading", error: null };
            void run(differs(now.cli) ? now.cli.latest : null, differs(now.bundle)).catch((cause: unknown) => {
                log.error({ err: cause }, "an update apply threw");
                fail(`The update failed: ${describeCause(cause)}`);
            });
            return "started";
        },
        watch() {
            if (watching) return;
            watching = true;
            opts.every(LOOK_INTERVAL_MS, look);
            void look();
        },
    };
}

/**
 * The newest released CLI version for the update check, or `null`. Unlike the notice of `src/index.ts`, it does not obey
 * `INFLEXA_NO_UPDATE_NOTIFIER`: the macOS launcher sets it for each child, the server too, and the person asks for this
 * read through the app. A build from source and a development build have no release to compare.
 */
export async function readLatestCli(fetchImpl: FetchLike, build: { readonly compiled: boolean; readonly development: boolean }): Promise<string | null> {
    if (!updateReadAllowed(build.compiled, build.development, false)) return null;
    return (await fetchLatestVersion(fetchImpl)).unwrapOr(null);
}

/** What the CLI stage reads and runs. Tests give a binary path of their own, a fake release, and a fake `npm`. */
export type CliStageOpts = {
    /** The binary of the server, as `process.execPath` names it. */
    readonly execPath: string;
    readonly currentVersion: string;
    readonly fetch?: FetchLike;
    readonly which?: (name: string) => string | null;
    /** The limit of the command of a package manager, with its download. */
    readonly installTimeoutMs: number;
    /** The limit of `--version` of the new binary. The first run of a new binary can wait for a scan of the system. */
    readonly versionTimeoutMs: number;
};

/** The production {@link CliStageOpts}. The limit of the command is the limit of the launcher. */
export const DEFAULT_CLI_STAGE_OPTS: CliStageOpts = {
    execPath: process.execPath,
    currentVersion: pkg.version,
    installTimeoutMs: 900_000,
    versionTimeoutMs: 60_000,
};

/**
 * Stage the CLI release `version` for the install method of `opts.execPath`. An `install.sh` binary gets the verified
 * download beside it, and its install keeps `<binary>.prev`. A Homebrew or npm install gets the command of its manager,
 * which downloads at the install. A build from source has no release.
 */
export async function stageCli(version: string, opts: CliStageOpts): Promise<Result<StagedCli, string>> {
    const channel = installChannel(opts.execPath);
    switch (channel) {
        case "source":
            return err("This is a build from source, which no release replaces. Update the checkout.");
        case "installer": {
            const staged = await stageUpdate(version, { fetch: opts.fetch, targetPath: resolvedPath(opts.execPath) });
            if (staged.isErr()) return err(applyErrorMessage(staged.error));
            const binary = staged.value;
            return ok({
                install: async () => {
                    const swapped = installStaged(binary);
                    if (swapped.isErr()) return err(applyErrorMessage(swapped.error));
                    const ran = await newVersion(binary.target, opts);
                    if (ran.isOk()) return ran;
                    const restored = restorePrevious(binary.target);
                    return err(`${ran.error} ${restored.isOk() ? "Inflexa put back the binary that ran before." : applyErrorMessage(restored.error)}`);
                },
                rollBack: () => restorePrevious(binary.target).isOk(),
            });
        }
        case "homebrew":
        case "npm": {
            const command = managerCommand(channel, opts.execPath, opts.which);
            if (command.isErr()) return err(command.error);
            const manager = command.value;
            return ok({
                install: async () => {
                    const ran = await runManager(manager, opts.installTimeoutMs);
                    if (ran.isErr()) return err(ran.error);
                    return newVersion(stableExecutable(opts.execPath), opts);
                },
                rollBack: () => false,
            });
        }
        default: {
            const unreachable: never = channel;
            throw new Error(`unhandled install channel: ${String(unreachable)}`);
        }
    }
}

/**
 * Run the command of a package manager. Its output goes to the output of the server, which is the server log of a
 * detached server, thus the error names the log.
 */
async function runManager(manager: ManagerCommand, timeoutMs: number): Promise<Result<void, string>> {
    const name = manager.cmd.slice(0, 2).join(" ");
    const log = `The server log ${env.serverLogPath} holds its output.`;
    const run = await runBounded(manager.cmd, { env: { ...processEnv(), ...manager.env }, stdout: "inherit", stderr: "inherit", timeoutMs });
    if (run.isErr()) return err(`Inflexa could not run ${name}: ${describeCause(run.error.cause)}`);
    const ran = run.value;
    switch (ran.kind) {
        case "exited":
            if (ran.code === 0) return ok(undefined);
            return err(`${name} ended ${ran.signal === null ? `with the status ${ran.code}` : `with ${ran.signal}`}. ${log}`);
        case "timeout":
            return err(`${name} did not end within ${timeoutMs / 1000} s. ${log}`);
        case "overflow":
            return err(`The output of ${name} passed the bound of its read. ${log}`);
        default: {
            const exhaustive: never = ran;
            throw new Error(`unhandled run: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * The version that `executable --version` prints, when the run succeeds and the version is not the version that runs
 * the server. An equal version means that the install put no new release in place, for example a stale Homebrew tap. A
 * child that exits with 0 while a descendant holds its output open gives the text that it printed before the limit.
 */
async function newVersion(executable: string, opts: Pick<CliStageOpts, "currentVersion" | "versionTimeoutMs">): Promise<Result<string, string>> {
    const command = `${executable} --version`;
    const run = await runBounded([executable, "--version"], {
        env: { ...processEnv(), [noUpdateNoticeVar]: "1" },
        stdout: { maxBytes: VERSION_OUTPUT_MAX_BYTES },
        stderr: "inherit",
        timeoutMs: opts.versionTimeoutMs,
    });
    if (run.isErr()) return err(`The new Inflexa does not start: ${describeCause(run.error.cause)}.`);
    const ran = run.value;
    const output = ((): Result<string, string> => {
        switch (ran.kind) {
            case "exited":
            case "timeout":
                if (ran.signal !== null) return err(`${command} ended with ${ran.signal}.`);
                if (ran.code === null) return err(`${command} did not end within ${opts.versionTimeoutMs / 1000} s.`);
                if (ran.code !== 0) return err(`${command} ended with the status ${ran.code}.`);
                // The limit aborts the read of a run that a descendant held open, thus its text is what came before the limit.
                if (ran.kind === "exited" && ran.stdout.end === "fault") {
                    return err(`Inflexa could not read the output of ${command}: ${describeCause(ran.stdout.cause)}.`);
                }
                return ok(ran.stdout.text);
            case "overflow":
                return err(`${command} printed more than ${VERSION_OUTPUT_MAX_BYTES} bytes.`);
            default: {
                const exhaustive: never = ran;
                throw new Error(`unhandled run: ${JSON.stringify(exhaustive)}`);
            }
        }
    })();
    if (output.isErr()) return err(`The new Inflexa does not start: ${output.error}`);
    const version = output.value.trim().split("\n").at(-1)?.trim() ?? "";
    if (version === "") return err(`The new Inflexa does not start: ${command} printed no version.`);
    if (version === opts.currentVersion) return err(`The update put no new release in place: ${executable} still runs ${version}.`);
    return ok(version);
}

/** The production {@link UpdateOpts}. */
export const DEFAULT_UPDATE_OPTS: UpdateOpts = {
    now: Date.now,
    every: (ms, fn) => {
        runEvery(ms, () => void fn(), { unref: true });
    },
    cliVersion: pkg.version,
    latestCli: () => readLatestCli(fetch, { compiled: isCompiledBinary(), development: env.isDevelopment }),
    stageCli: (version) => stageCli(version, DEFAULT_CLI_STAGE_OPTS),
};
