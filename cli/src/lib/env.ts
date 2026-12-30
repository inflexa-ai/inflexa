import { readFileSync } from "node:fs";
import { availableParallelism, cpus, homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { err, ok, Result } from "neverthrow";
import { z } from "zod";

import type { ServerBootError } from "../api/server.ts";
import { ASCII_DIGITS, ASCII_LOWERCASE, consistsOf, isAsciiDigits, isHeaderToken, isPrintableAscii } from "./text.ts";

/**
 * True when this process is a `bun test` run whose sandbox preload never executed — the one condition
 * under which importing this module is a data-loss hazard rather than ordinary configuration.
 *
 * Split out from the import-time guard below purely so the truth table is unit-testable: the guard
 * reads `process.env` during module evaluation, so within a test process it has already run (or not)
 * and cannot be re-driven.
 */
export function isUnsandboxedTestRun(nodeEnv: string | undefined, sandboxMarker: string | undefined): boolean {
    return nodeEnv === "test" && !sandboxMarker;
}

// DATA-LOSS GUARD. A `bun test` process that reaches this module without the sandbox marker resolves
// every `env.*` path against the developer's REAL ~/.local/share/inflexa and ~/.config/inflexa — two
// live incidents began exactly there (full story: src/test_support/sandbox.ts). Bun reads bunfig from
// the cwd only, so `cli/bunfig.toml`'s preload (which redirects XDG_* and stamps INFLEXA_TEST_SANDBOX)
// covers only runs started in `cli/`; the root bunfig refuses the root run; this refuses every other
// cwd. Deny the PATHS, not each destructive call: a test cannot reach a `rmSync` with a real path in
// hand if the path never resolved. `assertTestSandbox` remains the per-site check for the one case
// this cannot see — a test that unsets the marker after this module is already imported.
//
// Inert outside `bun test`: a built binary has NODE_ENV --defined to its channel (scripts/build.ts),
// folding the comparison to a compile-time false; `bun run dev` leaves NODE_ENV unset; `runCli`
// forwards the parent's whole environment, marker included, so its subprocess passes.
//
// `throw`, not Result: module evaluation has no error channel, and a test-harness boundary's failure
// must stop the suite loudly. NODE_ENV is read here and in `isTestRun` below, and nowhere else: it asks "is this a
// `bun test` process?", which only NODE_ENV can answer (the build channel is unset in both a source
// run and a test run) — and the literal dot access is what lets the build's --define eliminate the
// branch in a shipped binary.
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a sanctioned NODE_ENV read; see above
if (isUnsandboxedTestRun(process.env.NODE_ENV, process.env.INFLEXA_TEST_SANDBOX)) {
    throw new Error(
        "refusing to resolve inflexa paths: test sandbox not active — NODE_ENV=test but INFLEXA_TEST_SANDBOX is unset, so env.* would point at your real data. Run `bun test` from cli/ so bunfig's preload redirects XDG_* and stamps the marker.",
    );
}

// Defined in a compiled binary only (scripts/build.ts, lib/install_context.ts), where the marker below then folds away.
declare const __INFLEXA_COMPILED__: boolean | undefined;

// The marker counts too, because a shell can export another NODE_ENV and `bun test` keeps it. Such a run with no preload has
// neither, and this process cannot tell it from `bun run dev`.
const isTestRun =
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- a sanctioned NODE_ENV read: is this process a test?
    process.env.NODE_ENV === "test" || (typeof __INFLEXA_COMPILED__ === "undefined" && Boolean(process.env.INFLEXA_TEST_SANDBOX));

const dataVar = process.platform === "win32" ? "LOCALAPPDATA" : "XDG_DATA_HOME";
const configVar = process.platform === "win32" ? "APPDATA" : "XDG_CONFIG_HOME";
const logLevelVar = "INFLEXA_LOG_LEVEL";
const otelEndpointVar = "OTEL_EXPORTER_OTLP_ENDPOINT";
const modelApiKeyVar = "INFLEXA_MODEL_API_KEY";
// The ecosystem-conventional provider variables a `direct` connection can read/adopt. The API-key vars
// are the provider-derived FALLBACK for the direct-mode secret (after INFLEXA_MODEL_API_KEY); the
// *_BASE_URL vars are read ONLY for one-time setup detection (never a runtime endpoint binding). Homed
// here because env.ts is the sole `process.env` reader — see resolveModelApiKey / detectProviderEnv.
const anthropicApiKeyVar = "ANTHROPIC_API_KEY";
const openaiApiKeyVar = "OPENAI_API_KEY";
const anthropicBaseUrlVar = "ANTHROPIC_BASE_URL";
const openaiBaseUrlVar = "OPENAI_BASE_URL";
// The Anthropic-wire BEARER token variable. A short-lived first-party token (WIF / gateway / enterprise
// credential) rather than a static `x-api-key`; consumed as a `direct`-mode credential source via a
// configured `{ kind: "env", var: "ANTHROPIC_AUTH_TOKEN", scheme: "bearer" }` auth block, and detected by
// setup. Read here (the sole `process.env` reader) — see {@link anthropicAuthTokenSet}.
const anthropicAuthTokenVar = "ANTHROPIC_AUTH_TOKEN";
// The two variables that silence the new-release notice. `CI` is the ecosystem's own signal and every
// major runner sets it; a build log is nobody's terminal, so a notice there is pure noise. Read here (the
// sole `process.env` reader) — see {@link updateNoticeSuppressed}.
/** The variable that silences the new-release notice. A child that the server runs for its own read sets it. */
export const noUpdateNoticeVar = "INFLEXA_NO_UPDATE_NOTIFIER";
const browserVar = "INFLEXA_BROWSER";
const ciVar = "CI";
// The discovery file of a local server that a different owner starts, for example a test server on a free
// port. A client never starts a server for it. Not in --help: no user flow needs it.
const serverFileVar = "INFLEXA_SERVER_FILE";
// The pid of the local server that starts a walk child. The child compares its parent pid with this value, because
// its own first read of the parent pid can already name the new parent of a child whose server died.
const walkParentPidVar = "INFLEXA_WALK_PARENT_PID";

/**
 * The api-key embedding secret's variable NAME. Unlike this file's other variable names it is EXPORTED,
 * because setup's answers layer both reads the value ({@link resolveEmbeddingApiKey}) and must NAME the
 * variable in its batch error when api-key embeddings are answered without it — one home for the literal
 * beats a display copy drifting from the read (contrast `modelApiKeyVar`, whose display copy in
 * modules/infra/setup.ts exists precisely because nothing outside this file may READ that secret).
 */
export const EMBEDDING_API_KEY_VAR = "INFLEXA_EMBEDDING_API_KEY";

/**
 * The knowledge service secret's variable NAME. The key is the license of the knowledge plane: the
 * config names the endpoint (`knowledge.baseUrl`), and the key comes from the environment only, never
 * from config, telemetry, logs, or provenance. Exported for the same reason as {@link EMBEDDING_API_KEY_VAR}:
 * the boot names the variable in its message when the endpoint is configured without a key.
 */
export const KNOWLEDGE_API_KEY_VAR = "INFLEXA_KNOWLEDGE_API_KEY";

/** Read the knowledge service key from the environment at call time (env.ts is the sole `process.env` reader). */
export function resolveKnowledgeApiKey(): string | undefined {
    return process.env[KNOWLEDGE_API_KEY_VAR];
}

/**
 * The pid of the server that started this walk child, read from the environment at call time, or `null` when the
 * variable is absent or holds no pid.
 */
export function walkParentPid(): number | null {
    const value = process.env[walkParentPidVar];
    return value !== undefined && isAsciiDigits(value) ? Number(value) : null;
}

/**
 * The environment of a walk child: `base`, or the environment of this process when `base` is undefined, plus the pid
 * of this process as the server pid that {@link walkParentPid} reads in the child.
 *
 * The result never holds {@link fsPoolVar}, also when the person set it: the walk keeps the default file pool. A
 * walk with a large pool measured about two times slower, and the variable targets the server, not the walk. A person
 * thus cannot size the pool of a walk child. The result never holds `GOMAXPROCS` either: Bun reads it after
 * {@link fsPoolVar} for the pool size, thus an inherited value would also widen the pool of the walk.
 */
export function walkChildEnv(base: Record<string, string | undefined> | undefined): Record<string, string | undefined> {
    const childEnv: Record<string, string | undefined> = { ...(base ?? process.env), [walkParentPidVar]: String(process.pid) };
    return Object.fromEntries(Object.entries(childEnv).filter(([name]) => name !== fsPoolVar && name !== "GOMAXPROCS"));
}

/**
 * The variable that sizes the pool of blocking threads that runs each async `node:fs` call of a Bun process. Bun reads
 * it through `getenv` at the first use of the pool, then `GOMAXPROCS`, then the core count, and clamps it to 2 to
 * 1024. On Windows the libuv pool, which runs `open`, `read`, and `write`, reads it too. An assignment to
 * `process.env` inside a running process does not reach the pool, thus only the environment of a new process sets it.
 */
export const fsPoolVar = "UV_THREADPOOL_SIZE";

/**
 * The file pool that the server requests for `cores` cores. A call on a hung mount holds its thread forever, and one
 * request can hold 16 calls (a staging walk, a folder list), thus the floor of 64 leaves threads for the other
 * requests. Four threads for each core keeps that reserve on a large machine. An idle thread costs only its stack
 * address space.
 */
export function serverFsPoolSize(cores: number): number {
    return Math.max(64, 4 * cores);
}

/** The value of {@link fsPoolVar} in the environment of this process, read at call time, or `null` when it is absent. */
export function fsPoolSize(): string | null {
    return process.env[fsPoolVar] ?? null;
}

/**
 * The whole environment of this process, for a caller that hands it on unchanged to a new process. A caller that wants
 * one variable reads it through its own reader in this file.
 */
export function processEnv(): Record<string, string | undefined> {
    return process.env;
}

/**
 * The environment of a server process: `base`, or the environment of this process when `base` is undefined, plus
 * {@link fsPoolVar} at {@link serverFsPoolSize} when the base has no such variable. A value in the base stays: the
 * person who set it wins, also when it is small.
 */
export function serverChildEnv(base: Record<string, string | undefined> | undefined): Record<string, string | undefined> {
    const source = base ?? process.env;
    if (source[fsPoolVar] !== undefined) return { ...source };
    // `availableParallelism` is younger than `cpus`, and a runtime without it still reports the cores through `cpus`.
    const cores = typeof availableParallelism === "function" ? availableParallelism() : cpus().length;
    return { ...source, [fsPoolVar]: String(serverFsPoolSize(cores)) };
}

// The XDG Base Directory specification makes a program ignore a relative value. Each process resolves a
// relative value against its own cwd, thus a client and the detached server would resolve different folders.
function dataDir(): string {
    const base = process.env[dataVar];
    if (base && isAbsolute(base)) return base;
    return process.platform === "win32" ? join(homedir(), "AppData", "Local") : join(homedir(), ".local", "share");
}

/**
 * The variable that names the data root. It wins over the `dataDir` key of the config file, because a variable is the
 * choice of one shell and the file is the choice of the machine. Its value is the data root itself, not a base folder,
 * thus `/scratch/$USER/inflexa` holds the database directly.
 */
const dataRootVar = "INFLEXA_DATA_DIR";

/** The key of the config file that names the data root. The schema of `lib/config.ts` declares the same key, thus a write of the config keeps it. */
const dataRootConfigKey = "dataDir";

/** Where the data root came from: {@link dataRootVar}, the config file, or the platform data home. */
export type DataRootSource = "env" | "config" | "default";

/** The resolved data root of Inflexa, with its origin. See {@link resolveDataRoot}. */
export type DataRoot = {
    /** The absolute data root. Each data path of {@link env} is under it. The default root when {@link DataRoot.error} is set. */
    readonly path: string;
    readonly source: DataRootSource;
    /**
     * `<data home>/inflexa`: the root when nothing names a different one. It also holds the files that each process of
     * the user must find whatever its root: the discovery file, the server log, and the locks.
     */
    readonly defaultPath: string;
    /** Why the setting that names the root is refused, or `null`. The entry point prints it and runs no command. */
    readonly error: string | null;
};

/** The inputs of {@link resolveDataRoot}, which {@link dataRoot} reads from the process at import. */
export type DataRootInputs = {
    readonly envValue: string | undefined;
    readonly configValue: string | undefined;
    readonly defaultPath: string;
    readonly home: string;
    readonly platform: NodeJS.Platform;
    /** The config file, which an error about the `dataDir` key names. */
    readonly configPath: string;
};

/**
 * The data root from the variable, the config value, and the default, in that order. The first value that is not empty
 * decides: a bad value is an error, never a fall back to the next source, because a silent fall back puts the data on
 * the disk that the user tried to leave. A leading `~` is the home folder, because no shell expands it in a JSON file.
 * A relative value is an error for the same reason as a relative `XDG_DATA_HOME` is ignored: a client and the detached
 * server have different working folders.
 *
 * Windows refuses a custom root. The container engine keeps the Postgres data of Windows in a named volume, not in the
 * root (see `postgresDataLocation` in modules/infra/compose.ts), thus a second root on Windows pairs its database with
 * the Postgres data of the first. The hosts that need a different root (an NFS home, an HPC login node) are not Windows.
 */
export function resolveDataRoot(inputs: DataRootInputs): DataRoot {
    const { defaultPath } = inputs;
    for (const [source, value] of [
        ["env", inputs.envValue],
        ["config", inputs.configValue],
    ] as const) {
        if (!value) continue;
        const setting = source === "env" ? dataRootVar : `The "${dataRootConfigKey}" key of ${inputs.configPath}`;
        const remedy = source === "env" ? "unset it" : "remove the key";
        const refused = (error: string): DataRoot => ({ path: defaultPath, source, defaultPath, error });
        if (inputs.platform === "win32")
            return refused(
                `Windows does not support a custom data root: the container engine keeps the Postgres data in a named volume, not in the data root. ${setting} is "${value}". To use the default root, ${remedy}.`,
            );
        const expanded = value === "~" ? inputs.home : value.startsWith("~/") ? join(inputs.home, value.slice(2)) : value;
        if (!isAbsolute(expanded))
            return refused(
                `${setting} is "${value}", which is not an absolute path. Set it to an absolute path, for example /scratch/$USER/inflexa, or ${remedy}.`,
            );
        return { path: expanded, source, defaultPath, error: null };
    }
    return { path: defaultPath, source: "default", defaultPath, error: null };
}

function configDir(): string {
    const base = process.env[configVar];
    if (base && isAbsolute(base)) return base;
    return process.platform === "win32" ? join(homedir(), "AppData", "Roaming") : join(homedir(), ".config");
}

/** The one key of the config file that this module reads. A malformed value names no root, the same as an absent one. */
const configDataRootSchema = z.object({ [dataRootConfigKey]: z.string().optional().catch(undefined) });

/**
 * The `dataDir` string of the config file at `configPath`, or `undefined`. This module cannot import `lib/config.ts`,
 * because that module imports this one, thus it reads the one key from the raw file. A missing, unreadable, or
 * malformed file names no root, the same as a missing key.
 */
function configuredDataRoot(configPath: string): string | undefined {
    return Result.fromThrowable(
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- a script or a test can import this module before src/extensions installs `JSON.parseWith`; the schema parses the value
        () => configDataRootSchema.safeParse(JSON.parse(readFileSync(configPath, "utf8"))),
        () => undefined,
    )()
        .map((parsed) => (parsed.success ? parsed.data[dataRootConfigKey] : undefined))
        .unwrapOr(undefined);
}

/**
 * Internal configuration baked into release binaries: `bun run build` inlines
 * each value via --define, so the compiled executable never consults the
 * runtime environment for them — end users cannot override them, and they are
 * deliberately absent from envDoc/--help. Dev runs (`bun run dev`) fall back
 * to runtime env/.env through these same expressions. The literal dot access
 * is load-bearing: the bundler only inlines static `process.env.X` member
 * expressions, never dynamic `process.env[name]` reads. To bake a new value,
 * just add its dot access here — scripts/build.ts derives the baked-var list
 * from this block, so there is nothing else to keep in sync.
 */
// Deferred so the spawnSync only runs when the value is first read (provenance actor, --version), not
// on every CLI startup. INFLEXA_GIT_COMMIT is NOT in the bakedEnv block below — its requirement is
// channel-conditional, and that block's scanner would demand it of every build — so scripts/build.ts
// emits its --define explicitly, gated on a production channel. In a production binary that --define
// makes the first read a string literal and the rest of this function unreachable.
let _gitCommit: string | undefined;
function resolveGitCommit(): string {
    if (process.env.INFLEXA_GIT_COMMIT) return process.env.INFLEXA_GIT_COMMIT;
    // Reaching here in a production build means the artifact bypassed scripts/build.ts (a hand-rolled
    // `bun build`, a patched script). Its own gate already refuses that combination, so this is a
    // backstop, not the enforcement point — but the failure it guards against is silently stamping
    // provenance with a commit resolved from whatever tree the USER happens to be standing in, so it
    // must still crash rather than shell out. Keyed on the baked channel, NOT NODE_ENV: the same
    // --define makes this literal "production" === "production" in a shipped binary, whereas NODE_ENV
    // would be an unguarded runtime read.
    if (process.env.INFLEXA_BUILD_CHANNEL === "production")
        throw new Error("INFLEXA_GIT_COMMIT is not set in a production build. This means the binary was not built correctly.");

    // Dev-only path: resolve the HEAD of the checkout that holds this source, never of the process cwd. A
    // detached server runs in the home directory, and a user's cwd is a different repository or none.
    const sha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: import.meta.dir })
        .stdout.toString()
        .trim();
    if (!sha) throw new Error("Could not resolve git HEAD — are you running outside a git checkout?");
    return sha;
}

export const bakedEnv = Object.freeze({
    auth0Domain: process.env.INFLEXA_AUTH0_DOMAIN,
    auth0ClientId: process.env.INFLEXA_AUTH0_CLIENT_ID,
    auth0Audience: process.env.INFLEXA_AUTH0_AUDIENCE,
    /** The origin of Nexus, which answers the license of a caller and gives the download URL of Inflexa Pro. See modules/license/. */
    nexusUrl: process.env.INFLEXA_API_ORIGIN,
    // Build channel — `production` | `development` — baked at build time so a shipped binary's
    // identity is fixed at compile and cannot be swayed by the user's runtime environment. The literal
    // `process.env.INFLEXA_BUILD_CHANNEL` dot access is load-bearing: scripts/build.ts scans this block
    // for exactly that pattern to learn which vars to --define, and its missing-var guard rejects an
    // empty/unset value — so a build MUST declare the channel. `bun run dev` leaves it unset (→ undefined
    // → development). This is the ONE signal both `env.isDevelopment` (via isDevelopmentBuild) and
    // `devCommandsEnabled` derive from. We deliberately do NOT read NODE_ENV here: it is the ecosystem's
    // signal for how BUNDLED DEPENDENCIES compile, a separate axis. scripts/build.ts --defines NODE_ENV
    // from this same channel value, so the two are coupled at the single build authority and cannot drift
    // (a `production` binary with a `development` NODE_ENV would ship prod-gated code atop dev-mode deps).
    buildChannel: process.env.INFLEXA_BUILD_CHANNEL,
    get gitCommit(): string {
        if (_gitCommit === undefined) _gitCommit = resolveGitCommit();
        return _gitCommit;
    },
});

/**
 * The pure decision behind `env.isDevelopment`, split out so its truth table is unit-testable: `env`
 * freezes its `bakedEnv.buildChannel` read at import, so the flag's own input cannot be varied within
 * a test process. A build is development unless the `production` channel was baked in — the source-run
 * default (unset channel) is development. Deliberately does NOT honor the `INFLEXA_DEV=1` escape hatch
 * that {@link devCommandsActive} adds: that re-enables dev *commands* on a shipped binary for support,
 * but must not also repoint container names / harness skills+templates dirs at the dev repo checkout.
 */
export function isDevelopmentBuild(channel: string | undefined): boolean {
    return channel !== "production";
}

/**
 * The idle period of a sandbox lease from `INFLEXA_SANDBOX_IDLE_MS`, in a development build only, so that an e2e run
 * can see an idle removal in a minute instead of the 15-minute default of the harness. A production build ignores the
 * variable. A value that is not a positive whole number gives `undefined`, and the harness default applies.
 */
export function sandboxIdlePeriodMs(channel: string | undefined, raw: string | undefined): number | undefined {
    if (!isDevelopmentBuild(channel) || raw === undefined) return undefined;
    const ms = Number(raw);
    return raw.trim() !== "" && Number.isInteger(ms) && ms > 0 ? ms : undefined;
}

/** The image of the data reader from `INFLEXA_DATA_READER_IMAGE`, in a development build only. A production build runs only its pinned image. */
export function devReaderImage(channel: string | undefined, raw: string | undefined): string | undefined {
    return isDevelopmentBuild(channel) ? raw || undefined : undefined;
}

/**
 * The one address on which a program of ours listens on this machine, and by which we reach it: the server, the
 * containers, the local embedding server. Never the name `localhost`, which can resolve to an address on which
 * nothing of ours listens.
 */
export const LOOPBACK_HOST = "127.0.0.1";

/**
 * The host ports the stack binds and the host-side mount/compose paths it binds — split into pure
 * helpers so the whole stack identity derives from ONE channel signal ({@link isDevelopmentBuild} over the
 * baked build channel, never NODE_ENV), the same signal `compose.ts` names its containers/networks from.
 * The container-published ports (proxy, Postgres, SearXNG) sit beside the port of the local server, which
 * is bound by `inflexa server start`, not a container, yet lives in this same table because this helper is the
 * SINGLE place a channel's owned host-port allocation is decided, so cross-channel collision avoidance is
 * provable in one spot. Exported
 * (rather than folded into `env`) because the frozen `env` reads the channel once at import and cannot be
 * re-driven inside a test process — the file's established testability pattern (see {@link isDevelopmentBuild}).
 *
 * WHY the entire stack — not just container names — must fork by channel: on a dual-build machine (every
 * developer runs `bun run dev` beside an installed binary) the two stacks share exactly these resources,
 * and each shared one is a collision:
 *   - a HOST PORT bind — the loser's container sits dead in `Created` while the winner holds the port;
 *   - the COMPOSE FILE — every entry point regenerates it from the running channel's config, so one build
 *     silently rewrites the file the other executes (cross-regeneration);
 *   - the POSTGRES DATA DIR — one shared PGDATA means two engines racing the same on-disk cluster;
 *   - and most dangerously the CLIProxyAPI CREDENTIAL DIR — two independently-refreshing proxies pointed
 *     at ONE rotating OAuth refresh-token credential corrupt it: each rotation invalidates the other's
 *     copy, tripping provider reuse-detection and killing the grant (the forced-relogin symptom the
 *     launch gate was built to remove). Dev therefore signs in once into its OWN credential dir and never
 *     reads or writes the production one.
 *
 * Production takes one block, 2843x (server 28431, Postgres 28432, proxy 28433, SearXNG 28437): the IANA
 * registry assigns nothing in 28400-28499, no common development tool listens there, and the block is below
 * each ephemeral range (Linux 32768, macOS and Windows 49152), so an outbound socket never takes a port. An
 * installed binary must not fight the 8xxx development servers of the person who runs it. Dev keeps fixed
 * sibling ports (proxy 8318, postgres 8434, server 8436, SearXNG 28438) and sibling paths (`cliproxy-dev/`,
 * `postgres-dev/`, `docker-compose.dev.yml`). Dev Postgres deliberately avoids 5432 (system PG) and 5433
 * (the harness testcontainer). No two listeners of the two channels share a port.
 */
export type StackPorts = {
    /** Host port the CLIProxyAPI container publishes (also the URL the chat backend connects to). */
    readonly cliproxy: number;
    /** Default host port the Postgres container publishes — the channel-aware default for `postgres.port`. */
    readonly postgres: number;
    /** Host port the SearXNG metasearch container publishes over its container port 8080. */
    readonly searxng: number;
    /**
     * Host port the local Inflexa server (`inflexa server start`, src/server/) binds on `127.0.0.1`. The server also
     * writes it to its discovery file, which is where each client reads it.
     */
    readonly server: number;
};

/** Channel-aware host ports for the stack — dev siblings (8318/8434/8436/28438) off the production block (28433/28432/28431/28437). See {@link StackPorts}. */
export function stackPorts(channel: string | undefined): StackPorts {
    return isDevelopmentBuild(channel)
        ? { cliproxy: 8318, postgres: 8434, searxng: 28438, server: 8436 }
        : { cliproxy: 28433, postgres: 28432, searxng: 28437, server: 28431 };
}

/** The variables that move a dev stack. A production build never reads them. */
const stackPortVars: readonly (readonly [keyof StackPorts, string])[] = [
    ["cliproxy", "INFLEXA_CLIPROXY_PORT"],
    ["postgres", "INFLEXA_POSTGRES_PORT"],
    ["searxng", "INFLEXA_SEARXNG_PORT"],
    ["server", "INFLEXA_SERVER_PORT"],
];

/** The variable that names a dev stack: the compose project, the prefix of the containers, the network, and the Postgres volume. */
const stackNameVar = "INFLEXA_STACK_NAME";

/** The name of the stack of a production build. A dev variable cannot take it, nor a port of {@link stackPorts} for production. */
const PRODUCTION_STACK_NAME = "inflexa";

/** The name of the stack of a build that sets no {@link stackNameVar}. */
const DEFAULT_DEV_STACK_NAME = "inflexa-dev";

/** A bound on a value of the environment. Each container, network, and volume name carries the name, thus 64 is ample. */
const STACK_NAME_MAX_LENGTH = 64;

/** The compose project name rule, which also holds for a container, a network, and a volume name. */
export function isStackName(text: string): boolean {
    return text.length <= STACK_NAME_MAX_LENGTH && consistsOf(text, ASCII_LOWERCASE + ASCII_DIGITS + "-_", ASCII_LOWERCASE + ASCII_DIGITS);
}

/**
 * `value` as a JSON string with each character outside printable ASCII written as `\u{hex}`. The value comes from the
 * environment or a `cli/.env`, and a terminal acts on DEL, a C1 control such as CSI, and a bidi mark in an error line.
 */
export function printable(value: string): string {
    let out = "";
    for (const char of JSON.stringify(value)) {
        out += isPrintableAscii(char) ? char : `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`;
    }
    return out;
}

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- The Unicode categories Cf, Zl, and Zp have no string API: a property escape is the only test of a category.
const INVISIBLE_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * `text` from outside this process, for example the answer of a model endpoint, with each character removed that a
 * terminal acts on or does not show: each control character (an escape sequence starts with one), format character (a
 * bidi mark, a zero-width character), and line or paragraph separator. Each other character stays, thus a server
 * message keeps its em dash. A redaction of a token that other characters can divide must match across them.
 */
export function visibleText(text: string): string {
    return text.replace(INVISIBLE_CHARS, "");
}

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- The Unicode category Cc and the property Bidi_Control have no string API: a property escape is the only test of them.
const TERMINAL_CONTROLS = /(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- One pass over the text: an answer of the server can hold megabytes, and four `replaceAll` calls read it four times.
const OTHER_LINE_BREAKS = /\r\n?|[\u2028\u2029]/g;

/**
 * `text` of more than one line, with no character that a terminal acts on or that changes the order of the text: the
 * set of `isRemovedCodePoint`, without the line break and the tab. Each other break becomes a line break, so that the
 * words stay apart. A zero-width joiner stays, unlike in {@link visibleText}: it is a part of an emoji and of a Persian word.
 */
export function terminalText(text: string): string {
    return text.replace(OTHER_LINE_BREAKS, "\n").replace(TERMINAL_CONTROLS, "");
}

/** `text` as one row of a terminal: {@link visibleText}, with a space for each line break and each tab, so that the words stay apart. */
export function visibleRow(text: string): string {
    return visibleText(["\n", "\r", "\u2028", "\u2029", "\t"].reduce((row, char) => row.replaceAll(char, " "), text));
}

/**
 * `bootError` with its message and each detail line made visible by {@link visibleText}. A boot error can quote the body
 * of an endpoint answer. The message keeps its line breaks, because `describeBootError` writes a message of more than one line.
 */
export function visibleBootError(bootError: ServerBootError): ServerBootError {
    const message = bootError.message.split("\n").map(visibleText).join("\n");
    return { ...bootError, message, detailLines: bootError.detailLines.map(visibleText) };
}

/** The resolved stack of this process. See {@link stackSettings}. */
export type StackSettings = {
    /** The host ports of the stack: the channel defaults, with each valid variable of a dev build over them. */
    readonly ports: StackPorts;
    /** The compose project name, and the prefix of the container, the network, and the volume names. */
    readonly name: string;
    /** True when {@link stackPortVars} named the Postgres port, which then wins over `postgres.port` of the config file. */
    readonly postgresPortFromEnv: boolean;
    /** The first bad variable, or `null`. The entry point refuses each command when it is set. A field with a bad value holds its default. */
    readonly error: string | null;
};

/**
 * The stack of a process from the channel and the variables `vars`. A production build ignores `vars`, thus a stray
 * variable never stops or moves a release. A dev build takes each variable that is set and not empty.
 *
 * A bad value is an error and never a fall back to the default: the default name is the name of the base stack, and
 * `docker compose up` with that name replaces its containers. The entry point reports {@link StackSettings.error}
 * before it runs a command, the same as for a bad data root.
 */
export function stackSettings(channel: string | undefined, vars: Record<string, string | undefined>): StackSettings {
    const defaults = stackPorts(channel);
    if (!isDevelopmentBuild(channel)) return { ports: defaults, name: PRODUCTION_STACK_NAME, postgresPortFromEnv: false, error: null };

    const errors: string[] = [];
    const bad = (name: string, value: string, rule: string): void => {
        const shown =
            value.length > STACK_NAME_MAX_LENGTH ? `${printable(value.slice(0, STACK_NAME_MAX_LENGTH))} (${value.length} characters)` : printable(value);
        errors.push(`${name} is ${shown}, which is ${rule}. Set it to a valid value, or unset it.`);
    };
    const ports: Record<keyof StackPorts, number> = { ...defaults };
    let postgresPortFromEnv = false;
    const productionPorts = Object.values(stackPorts("production"));
    for (const [key, name] of stackPortVars) {
        const value = vars[name];
        if (value === undefined || value === "") continue;
        const port = isAsciiDigits(value) ? Number(value) : NaN;
        if (!(port >= 1 && port <= 65535)) {
            bad(name, value, "not a port number from 1 to 65535");
            continue;
        }
        if (productionPorts.includes(port)) {
            bad(name, value, "a port of the production stack");
            continue;
        }
        ports[key] = port;
        if (key === "postgres") postgresPortFromEnv = true;
    }
    let name = DEFAULT_DEV_STACK_NAME;
    const nameValue = vars[stackNameVar];
    if (nameValue !== undefined && nameValue !== "") {
        if (nameValue === PRODUCTION_STACK_NAME) bad(stackNameVar, nameValue, "the name of the production stack");
        else if (isStackName(nameValue)) name = nameValue;
        else
            bad(
                stackNameVar,
                nameValue,
                `not a compose project name (at most ${STACK_NAME_MAX_LENGTH} lowercase letters, digits, \`-\`, and \`_\`, starting with a letter or a digit)`,
            );
    }
    return { ports, name, postgresPortFromEnv, error: errors[0] ?? null };
}

/**
 * Why this process must run no engine command, or `null`. The containers, the network, and the volume of a stack have its name,
 * and the two default names are the stacks of the person. A test on one of them stopped and removed running containers.
 * `composeProject` is `COMPOSE_PROJECT_NAME`, which compose takes before the name of the compose file.
 */
export function engineRefusal(testRun: boolean, name: string, composeProject: string | undefined): string | null {
    if (!testRun) return null;
    const isDefault = name === PRODUCTION_STACK_NAME || name === DEFAULT_DEV_STACK_NAME;
    const project = isDefault ? name : composeProject || name;
    if (project === name && !isDefault) return null;
    return (
        `refusing to run a container command in a test: the stack "${project}" belongs to the person. ` +
        `The test preload gives each test process a stack of its own. A child of a test needs its own INFLEXA_STACK_NAME, in a development build.`
    );
}

/**
 * The Postgres host ports RESERVED as defaults — the two values {@link stackPorts} hands out (production 28432,
 * dev 8434), and 8432, the production default before the move to the 2843x block. NONE may ever live in
 * `config.json` as an explicit choice. The file is shared by both build channels, so pinning either channel's
 * sibling default there overrides the OTHER channel's default and re-creates the very stack collision the
 * channel-aware defaults remove — and a pin cannot be healed from the channel whose default it does not equal
 * (that channel reads it back as a real choice). Older builds froze 8432 there; as a choice it would keep that
 * installation on the port it moves away from. So a port equal to a reserved value is treated as "no choice" on
 * BOTH sides of the boundary: `explicitPostgresFields` (setup.ts) never persists it, and `resolvePostgresAddress`
 * (config.ts) never honors it — falling back to THIS channel's sibling default, which self-heals a pin an older
 * build froze, on the first resolve, from either channel. Any OTHER value is a genuine user choice that
 * deliberately applies to both channels per the per-field override contract.
 */
export const reservedPostgresPorts: readonly number[] = [stackPorts("production").postgres, stackPorts("development").postgres, 8432];

/** True when `port` is one of the {@link reservedPostgresPorts} defaults — never persisted or honored as an explicit choice. */
export function isReservedPostgresPort(port: number): boolean {
    return reservedPostgresPorts.includes(port);
}

/** The host-side stack paths that must not be shared across build channels. See {@link stackPaths}. */
export type StackPaths = {
    /** CLIProxyAPI config file, bind-mounted into the proxy container. */
    readonly cliproxyConfigPath: string;
    /** CLIProxyAPI provider-credential dir, bind-mounted into the proxy container. */
    readonly cliproxyAuthDir: string;
    /** Postgres data dir, bind-mounted into the Postgres container. */
    readonly postgresDataDir: string;
    /** The root of the staged copy of each source of a project, one folder for each source. */
    readonly sourcesDir: string;
    /** The private copies of the documents of an agent that a client opens, one folder for each copy. */
    readonly previewsDir: string;
    /** SearXNG settings file, bind-mounted read-only into the SearXNG container. */
    readonly searxngSettingsPath: string;
    /** Generated Docker Compose file orchestrating the stack. */
    readonly composeFilePath: string;
    /**
     * Where a failed `inflexa setup` records the step it stopped at, so the next run can offer to
     * continue there. Channel-aware with the rest: a dev run's failure must never redirect the wizard of
     * an installed production binary, whose step list can differ.
     */
    readonly setupStatePath: string;
    /**
     * The folder of the markers of Postgres runs that started and did not finish, one file for each run. Channel-aware,
     * because a dev run that fails must not make the setup of an installed production binary incomplete, and the reverse.
     */
    readonly postgresPendingDir: string;
    /**
     * The discovery file of the local Inflexa server: its pid, port, bearer token, and versions, written with
     * mode 0600 after the bind and removed at its stop. Channel-aware, because a dev client must never send
     * its requests with the token of a production server, or the reverse.
     */
    readonly serverFilePath: string;
    /** The output of a background server (`inflexa server start`). Channel-aware, because two servers must not rotate one file. */
    readonly serverLogPath: string;
    /**
     * The time of the last licensed answer of Nexus, and the bundle of Inflexa Pro that the server serves. Channel-aware,
     * because the record names the CLI version that selected the bundle, and two versions would each get it again.
     */
    readonly licenseRecordPath: string;
    /** The bundles of Inflexa Pro: `<root>/gui/<version>/`. Channel-aware, because a server deletes each bundle that it does not serve. */
    readonly guiDir: string;
    /**
     * The SQLite database. Channel-aware, because a source row names a staged tree in the sources dir of one channel, and
     * because a dev build must never migrate the database of an installed binary.
     */
    readonly dbPath: string;
};

/**
 * Channel-aware stack paths. Dev derives sibling names so a dev stack never shares a mount source or compose file with
 * an installed production stack (see {@link StackPorts} for the collision surface). Production names are
 * byte-identical to their pre-change form.
 *
 * The files of the server are under `fixedRoot`, the default data root, and each other path is under `root`. The port
 * of the server is per machine, but the root is per process: a client of a different root must still find the
 * discovery file and the log of the one server.
 */
export function stackPaths(root: string, fixedRoot: string, channel: string | undefined): StackPaths {
    const dev = isDevelopmentBuild(channel);
    const proxyDir = dev ? "cliproxy-dev" : "cliproxy";
    const postgresDir = dev ? "postgres-dev" : "postgres";
    const sourcesDirName = dev ? "sources-dev" : "sources";
    const previewsDirName = dev ? "previews-dev" : "previews";
    const searxngDir = dev ? "searxng-dev" : "searxng";
    const composeFile = dev ? "docker-compose.dev.yml" : "docker-compose.yml";
    const setupStateFile = dev ? "setup-state.dev.json" : "setup-state.json";
    const postgresPendingDirName = dev ? "postgres-pending-dev" : "postgres-pending";
    const serverFile = dev ? "server.dev.json" : "server.json";
    const serverLogFile = dev ? "server.dev.log" : "server.log";
    const licenseRecordFile = dev ? "license.dev.json" : "license.json";
    const guiDirName = dev ? "gui-dev" : "gui";
    const dbFile = dev ? "agent.dev.db" : "agent.db";
    return {
        cliproxyConfigPath: join(root, proxyDir, "config.yaml"),
        cliproxyAuthDir: join(root, proxyDir, "auth"),
        postgresDataDir: join(root, postgresDir),
        sourcesDir: join(root, sourcesDirName),
        previewsDir: join(root, previewsDirName),
        searxngSettingsPath: join(root, searxngDir, "settings.yml"),
        composeFilePath: join(root, composeFile),
        setupStatePath: join(root, setupStateFile),
        postgresPendingDir: join(root, postgresPendingDirName),
        serverFilePath: join(fixedRoot, serverFile),
        serverLogPath: join(fixedRoot, "logs", serverLogFile),
        licenseRecordPath: join(root, licenseRecordFile),
        guiDir: join(root, guiDirName),
        dbPath: join(root, dbFile),
    };
}

// The config file stays under the config home: it can name the data root, thus it cannot live under that root.
const configPath = join(configDir(), "inflexa", "config.json");

/**
 * The data root of this process, resolved ONCE at import from {@link dataRootVar}, the config file, and the platform
 * data home. Each data path of {@link env} derives from it, thus no path can stay behind when the root moves. The entry
 * point refuses each command when {@link DataRoot.error} is set, and setup reads the source to report it.
 */
export const dataRoot: DataRoot = Object.freeze(
    resolveDataRoot({
        envValue: process.env[dataRootVar],
        configValue: configuredDataRoot(configPath),
        defaultPath: join(dataDir(), "inflexa"),
        home: homedir(),
        platform: process.platform,
        configPath,
    }),
);

// The stack's ports, name, and paths, each derived ONCE from the baked channel for the frozen env below.
const stackConfig = stackSettings(bakedEnv.buildChannel, process.env);
const stack = stackConfig.ports;
const stackDirs = stackPaths(dataRoot.path, dataRoot.defaultPath, bakedEnv.buildChannel);

/** Why a variable of the stack is refused, or `null`. The entry point refuses each command when it is set. See {@link stackSettings}. */
export const stackError: string | null = stackConfig.error;

export const env = Object.freeze({
    /** The data root of Inflexa (see {@link dataRoot}): the database, the logs, the package store, and the server files are in it. */
    dataDir: dataRoot.path,
    dbPath: stackDirs.dbPath,
    logDir: join(dataRoot.path, "logs"),
    /** The OAuth tokens of the MCP servers when the macOS Keychain is not available: a `0600` file, keyed by endpoint. */
    mcpTokensPath: join(dataRoot.path, "mcp-tokens.json"),
    credentialsPath: join(dataRoot.path, "credentials.json"),
    /** The license key that a person entered on the activation page of `inflexa gui`: a `0600` file. See modules/license/store.ts. */
    licenseKeyPath: join(dataRoot.path, "license-key"),
    /** The install ID that each call to Nexus sends: a random UUID, made one time. */
    installIdPath: join(dataRoot.path, "install-id"),
    licenseRecordPath: stackDirs.licenseRecordPath,
    guiDir: stackDirs.guiDir,
    /**
     * Host package-store root: `<data root>/package-store`. The ONE location, a CLI-owned path,
     * with no config key and no user override. The store commands make the store
     * here and the catalog download installs it here, so the writers and the reader cannot disagree.
     * The harness bind-mounts this root read-only at the sandbox's `/mnt/libs` for every sandbox,
     * because the runtime image bakes no R library and no Python library.
     */
    packageStoreDir: join(dataRoot.path, "package-store"),
    /**
     * Materialized skills/templates content: `<data root>/content/<contentHash>/{skills,templates}`.
     * A peer of `modelDir` — a runtime asset tree, not config — but sourced from the binary's
     * OWN embedded archive rather than a network download (see modules/harness/content.ts). The
     * `<contentHash>` segment (see {@link env.contentHash}) makes a new binary version extract a fresh
     * tree on first run, so updates ride the install. Only ever written/read in a release build; a dev
     * run points skills/templates at the repo checkout and never touches this path.
     */
    contentDir: join(dataRoot.path, "content"),
    /**
     * Advisory instance locks: `<default root>/locks/<key>.lock`, keyed by an analysis id (one
     * inflexa process may have an analysis open at a time) or a fixed sentinel for the embedded harness
     * runtime (one DBOS engine per machine). The lock files coordinate that across instances.
     * See src/lib/lock.ts.
     *
     * Under the default root, not the data root: two processes with different roots share the machine, its ports,
     * and its containers, thus they must see the same locks.
     */
    locksDir: join(dataRoot.defaultPath, "locks"),
    /** The last copy of each custom agent and skill that an import with `--replace` overwrote. An import of the copy restores it. */
    replacedDir: join(dataRoot.path, "replaced"),
    /**
     * The record of the last shown update ask: when it showed, and the release it named. See
     * src/modules/update/notice.ts, which reads it to hold the ask to one time a day.
     *
     * Deliberately NOT channel-forked, unlike the stack paths above: a development build never reads for
     * a new release, so a production binary is the only writer this file can have and the two channels
     * cannot collide here. Losing it costs one extra ask, so nothing downstream treats an unreadable
     * file as an error.
     */
    updateStatePath: join(dataRoot.path, "update-state.json"),
    /**
     * Local embedding model storage: `<data root>/models/`. The GGUF for
     * `bge-small-en-v1.5` (q8_0, 384-dim) is downloaded here on `inflexa setup --embeddings`
     * opt-in. See src/modules/embedding/setup.ts.
     */
    modelDir: join(dataRoot.path, "models"),
    /** The local embedding GGUF path — `<modelDir>/bge-small-en-v1.5-q8_0.gguf`. */
    embeddingModelPath: join(dataRoot.path, "models", "bge-small-en-v1.5-q8_0.gguf"),
    /**
     * Local embedding sidecar runtime: `<data root>/llama-server/`. The pinned `llama.cpp`
     * release (the `llama-server` binary + its shared libraries) is materialized into a tag-named
     * subdirectory here on `inflexa setup --embeddings local` opt-in — extracted from a build-time
     * embedded asset in the compiled binary, downloaded from source. See
     * src/modules/embedding/llama_runtime.ts.
     */
    llamaServerDir: join(dataRoot.path, "llama-server"),
    /**
     * CLIProxyAPI runs in a container (Docker or Podman, see
     * src/modules/infra/setup.ts). The config and the provider-credential dir are
     * state we own, so they live under our data dir and are bind-mounted into the
     * container.
     */
    cliproxyConfigPath: stackDirs.cliproxyConfigPath,
    cliproxyAuthDir: stackDirs.cliproxyAuthDir,
    /**
     * Postgres data directory — bind-mounted into the inflexa-postgres container at
     * `/var/lib/postgresql` (the PG 18+ parent mount) so DB state persists across CLI restarts. See
     * src/modules/infra/postgres.ts.
     */
    postgresDataDir: stackDirs.postgresDataDir,
    /** The staged copies of the sources of the projects (mode `0700`): each channel has its own, because each keeps its own state of a source. */
    sourcesDir: stackDirs.sourcesDir,
    /** The private copies of the documents of an agent that a client opens (mode `0700`). The server removes each copy after 24 hours. */
    previewsDir: stackDirs.previewsDir,
    /**
     * SearXNG settings file — bind-mounted read-only into the searxng container at
     * `/etc/searxng/settings.yml`. Provisioned with a one-time random secret key by
     * `writeSearxngSettings` (src/modules/infra/searxng_config.ts) through the mount-source guard, so
     * an existing file is never rewritten.
     */
    searxngSettingsPath: stackDirs.searxngSettingsPath,
    /**
     * Docker Compose file — generated by `inflexa setup` to orchestrate both the
     * proxy and Postgres containers on a shared network. Regenerated on every setup
     * run; the launch-time gate generates it if missing.
     */
    composeFilePath: stackDirs.composeFilePath,
    /**
     * The checkpoint of a failed `inflexa setup` — the name of the step that stopped, plus the version
     * of the binary that wrote it. A complete run deletes the file, thus its presence alone means "the
     * last run failed". See src/modules/infra/setup.ts.
     */
    setupStatePath: stackDirs.setupStatePath,
    /**
     * The folder of the markers of Postgres runs that did not finish. A run of the Postgres steps (`inflexa setup`, or the
     * Postgres route of the server) writes its own marker before the compose file, and removes it only when it succeeds.
     * `inflexa up` and the boot remove no marker. See src/modules/infra/setup.ts.
     */
    postgresPendingDir: stackDirs.postgresPendingDir,
    /**
     * The discovery file of the local Inflexa server: `INFLEXA_SERVER_FILE` when it is set, else the channel
     * default of {@link StackPaths.serverFilePath}. The server writes it and each client reads it.
     */
    serverFilePath: process.env[serverFileVar] || stackDirs.serverFilePath,
    /**
     * True when a client can start a server in the background. False under `INFLEXA_SERVER_FILE`: that file
     * names a server that a different owner starts and stops, for example a test.
     */
    serverAutoStart: !process.env[serverFileVar],
    /** The output of a background server. See {@link StackPaths.serverLogPath}. */
    serverLogPath: stackDirs.serverLogPath,
    configPath,
    authPath: join(configDir(), "inflexa", "auth.json"),
    provKeyPath: join(configDir(), "inflexa", "prov_key.json"),
    /** Not in the data root: a restore of that folder must not take the anchors back with the database. See src/modules/prov/log_store.ts. */
    provAnchorDir: join(configDir(), "inflexa", "prov_anchors"),
    /** The custom agents of the user: one `<id>.md` file for each agent. A release never writes here. */
    agentsDir: join(configDir(), "inflexa", "agents"),
    /** The custom skills of the user: one directory with a `SKILL.md` for each skill. A release never writes here. */
    userSkillsDir: join(configDir(), "inflexa", "skills"),
    /** The custom templates of the user: `<id>/<version>/` directories with a `TEMPLATE.md` and script. A release never writes here. */
    templatesDir: join(configDir(), "inflexa", "templates"),
    logLevel: process.env[logLevelVar],
    otelEndpoint: process.env[otelEndpointVar],
    /**
     * CLIProxyAPI networking — channel-aware ports from {@link stackPorts}, deliberately excluded from
     * envDoc/--help (see the Exclude on envDoc below). We own the container, so the endpoint is NOT
     * user-overridable; the URLs interpolate the derived port so a channel switch moves all three together.
     */
    cliproxyPort: stack.cliproxy,
    /**
     * The port that the proxy listens on inside its container, whatever the host port is. The config file of the
     * proxy is written one time and holds this port, thus a move of the host port, by a variable or by a new
     * production default, must not move it. The values are the historical host ports of the channels.
     */
    cliproxyContainerPort: isDevelopmentBuild(bakedEnv.buildChannel) ? 8318 : 8317,
    cliproxyBaseUrl: `http://${LOOPBACK_HOST}:${stack.cliproxy}`, // human-facing, no /v1
    cliproxyApiUrl: `http://${LOOPBACK_HOST}:${stack.cliproxy}/v1`, // chat backend endpoint
    postgresPort: stack.postgres,
    /** True when `INFLEXA_POSTGRES_PORT` names {@link env.postgresPort}. See {@link StackSettings.postgresPortFromEnv}. */
    postgresPortFromEnv: stackConfig.postgresPortFromEnv,
    /** The compose project name and the prefix of the container, the network, and the volume names. See {@link StackSettings.name}. */
    stackName: stackConfig.name,
    /**
     * SearXNG networking — the channel-aware port of {@link StackPorts.searxng} and the base URL the
     * harness conversation deps receive (`web_search` reads it). Excluded from envDoc/--help like the
     * other derived ports: the CLI owns the container, so the endpoint is NOT user-overridable — the
     * same rule as the proxy endpoint.
     */
    searxngPort: stack.searxng,
    searxngBaseUrl: `http://${LOOPBACK_HOST}:${stack.searxng}`,
    /** Host port that the local Inflexa server binds: the channel default of {@link StackPorts.server}. */
    serverPort: stack.server,
    /**
     * The build-baked identity of the embedded skills/templates archive — a short hash over the
     * archived file set (see scripts/build.ts), naming the {@link env.contentDir} subdirectory the
     * release binary extracts into. `--define`d at build time exactly like `INFLEXA_GIT_COMMIT` (an
     * EXPLICIT define, deliberately NOT in the {@link bakedEnv} scanner block — that block's missing-var
     * guard applies to every channel and would reject a development build, which legitimately has no
     * archive). Hence `string | undefined`: a `bun run dev` process has no baked value, and the dev
     * skills/templates resolution never reads this.
     */
    contentHash: process.env.INFLEXA_CONTENT_HASH,
    /**
     * The Docker daemon address that the user set, for the sandbox client and the engine-API image pull (`resolveEngineSocket` of
     * lib/container.ts). It is a variable of Docker, not of Inflexa, thus it is not in envDoc/--help.
     */
    dockerHost: process.env.DOCKER_HOST,
    /** The Podman service that the user set (`CONTAINER_HOST` of Podman). A variable of Podman, thus it is not in envDoc/--help. */
    containerHost: process.env.CONTAINER_HOST,
    /** The Podman connection that the user set (`CONTAINER_CONNECTION` of Podman). A variable of Podman, thus it is not in envDoc/--help. */
    containerConnection: process.env.CONTAINER_CONNECTION,
    /**
     * True unless the `production` channel was baked in — {@link isDevelopmentBuild} over
     * {@link bakedEnv.buildChannel}, never NODE_ENV (the buildChannel note above owns the
     * one-axis rationale). Governs dev-only runtime layout: the compose container/network prefix
     * (src/modules/infra/compose.ts) and the harness skills/templates dirs (src/modules/harness/config.ts).
     */
    isDevelopment: isDevelopmentBuild(bakedEnv.buildChannel),
    /** {@link sandboxIdlePeriodMs} of `INFLEXA_SANDBOX_IDLE_MS`. A dev-only variable, thus it is not in envDoc/--help. */
    sandboxIdlePeriodMs: sandboxIdlePeriodMs(bakedEnv.buildChannel, process.env.INFLEXA_SANDBOX_IDLE_MS),
    /** The local image of the data reader that a dev build runs. A production build ignores the variable, thus it is not in envDoc/--help. */
    dataReaderImage: devReaderImage(bakedEnv.buildChannel, process.env.INFLEXA_DATA_READER_IMAGE),
});

/** {@link engineRefusal} of this process now. It reads the variable of compose at each call, because an engine command inherits it at its spawn. */
export function currentEngineRefusal(): string | null {
    return engineRefusal(isTestRun, env.stackName, process.env.COMPOSE_PROJECT_NAME);
}

/**
 * The provider-conventional API-key variable NAME for `provider` — `ANTHROPIC_API_KEY` for `anthropic`,
 * `OPENAI_API_KEY` for every other provider. The name only, never the value: used to name the tried
 * fallback in the boot key-missing error and setup's guidance, so those messages stay honest without a
 * second `process.env` reader. See {@link resolveModelApiKey} for the resolution that consumes it.
 */
export function providerApiKeyVar(provider: string): string {
    return provider === "anthropic" ? anthropicApiKeyVar : openaiApiKeyVar;
}

/**
 * Resolve the `direct`-connection chat API key from the environment ONLY (env.ts is the sole `process.env`
 * reader), parameterized by the connection's `provider`. Precedence: `INFLEXA_MODEL_API_KEY` (the explicit
 * override), then the provider-conventional variable ({@link providerApiKeyVar}) so a machine already
 * provisioned for Claude Code / the SDKs works unchanged. An empty value counts as unset, as for
 * {@link readEnvCredentialVar}. Read at call time (not frozen at import) so it reflects the live environment.
 * The resolved value is NEVER written to config, telemetry, logs, or provenance — it READS an existing secret,
 * never copies it. Ignored in `cliproxy` mode (its own client key).
 *
 * The key goes into a request header, thus it obeys the rule of each credential source: the white space at its
 * ends goes, and a key that is not a header token ({@link isHeaderToken}) is refused with the name of its variable
 * and no text of it. `fetch` refuses such a value in an error that quotes the whole key. A refused override does not
 * fall back to the provider variable: the person named the override.
 *
 * This is the DEFAULT credential path; a configured `auth` block instead supplies a refreshing source that
 * supersedes it (including the `ANTHROPIC_AUTH_TOKEN` bearer case — see lib/credential.ts). Bedrock/Vertex
 * stay out of scope (no direct-mode HTTP `/v1` signer).
 */
export function resolveModelApiKey(provider: string): Result<string | undefined, ModelApiKeyRefusal> {
    const name = readEnvCredentialVar(modelApiKeyVar) !== undefined ? modelApiKeyVar : providerApiKeyVar(provider);
    const value = readEnvCredentialVar(name);
    if (value === undefined) return ok(undefined);
    const key = value.trim();
    return isHeaderToken(key) ? ok(key) : err({ type: "model_api_key_not_header_safe", var: name });
}

/** Why {@link resolveModelApiKey} refuses the key of `var`: a request header cannot carry it. It holds no text of the key. */
export type ModelApiKeyRefusal = { readonly type: "model_api_key_not_header_safe"; readonly var: string };

/** The reason of a {@link ModelApiKeyRefusal}, as one clause for each reader of the key: setup, the boot, and the listing. */
export function modelApiKeyRefusalReason(refusal: ModelApiKeyRefusal): string {
    return `the key in ${refusal.var} holds a space, a line break, or a character that is not visible ASCII, which a request header cannot carry`;
}

/**
 * True when {@link anthropicAuthTokenVar} (`ANTHROPIC_AUTH_TOKEN`) is set — the env signal of a bearer-token
 * Anthropic setup. Read here because env.ts is the sole `process.env` reader; setup consumes it (never the
 * value) to OFFER the `{ kind: "env", var: "ANTHROPIC_AUTH_TOKEN", scheme: "bearer" }` credential source.
 */
export function anthropicAuthTokenSet(): boolean {
    return Boolean(process.env[anthropicAuthTokenVar]);
}

/**
 * Read a single environment variable for the credential source's `env` kind (lib/credential.ts) — the sole
 * sanctioned `process.env` read behind it. A live read (not frozen at import) so a re-exported token is
 * picked up and a 401 can re-read it; an empty value counts as unset.
 */
export function readEnvCredentialVar(name: string): string | undefined {
    const value = process.env[name];
    return value === undefined || value === "" ? undefined : value;
}

/**
 * Resolve the api-key embedding secret from {@link EMBEDDING_API_KEY_VAR} — the ONLY channel that secret
 * travels on, since no answer (flag or config-file key) may carry one. Read at CALL time, not frozen at
 * import, so `inflexa setup` sees the live shell; an empty value counts as unset, matching
 * {@link readEnvCredentialVar}. Setup's answers resolver consumes it as a presence check (an api-key
 * embedding answer in a batch run without the variable fails upfront), and the embedding step persists
 * the value to `config.json` exactly as the interactive masked prompt does.
 */
export function resolveEmbeddingApiKey(): string | undefined {
    const value = process.env[EMBEDDING_API_KEY_VAR];
    return value === undefined || value === "" ? undefined : value;
}

/**
 * The presence + endpoint facts of the conventional provider environment, for `inflexa setup`'s
 * one-time direct-path adoption (see modules/infra/setup.ts). Deliberately reports only WHETHER each API
 * key is set — never its value — because setup copies only the non-secret `{ provider, baseURL, protocol }`
 * into config; the key stays an environment read via {@link resolveModelApiKey}. The `*_BASE_URL` values
 * are the RAW convention (asymmetric: `ANTHROPIC_BASE_URL` is a bare root, `OPENAI_BASE_URL` is usually
 * already `/v1`-terminated); setup normalizes them before offering the pre-fill.
 */
export type ProviderEnvSnapshot = {
    /** `ANTHROPIC_API_KEY` is set (value withheld — setup never copies the key). */
    readonly anthropicApiKeySet: boolean;
    /** `ANTHROPIC_BASE_URL` if set — a BARE root by convention (the Anthropic SDK appends `/v1/…`). */
    readonly anthropicBaseURL: string | undefined;
    /** `OPENAI_API_KEY` is set. */
    readonly openaiApiKeySet: boolean;
    /** `OPENAI_BASE_URL` if set — usually already `/v1`-terminated. */
    readonly openaiBaseURL: string | undefined;
};

/**
 * Snapshot the conventional provider environment for setup's direct-path detection. The SOLE reader of
 * the ecosystem `*_BASE_URL` variables — a one-time setup read, never a runtime endpoint binding (boot
 * resolves the endpoint from config only). Read at call time so `inflexa setup` sees the live shell.
 */
export function detectProviderEnv(): ProviderEnvSnapshot {
    return {
        anthropicApiKeySet: Boolean(process.env[anthropicApiKeyVar]),
        anthropicBaseURL: process.env[anthropicBaseUrlVar] || undefined,
        openaiApiKeySet: Boolean(process.env[openaiApiKeyVar]),
        openaiBaseURL: process.env[openaiBaseUrlVar] || undefined,
    };
}

/**
 * True when the dev/E2E command surface (`chat`, `profile`, `run`) should be registered.
 * A production build bakes `INFLEXA_BUILD_CHANNEL=production` and gets a product-only surface; any
 * other channel — notably the unset development default of `bun run dev` — enables them. `INFLEXA_DEV=1`
 * is a deliberate runtime escape hatch: it is intentionally NOT in `bakedEnv`, so it is never
 * --define-inlined and stays a live `process.env` read even inside a compiled production binary,
 * letting support re-enable the dev commands on a shipped build without a rebuild. See the
 * dev-commands spec.
 */
export function devCommandsEnabled(): boolean {
    return devCommandsActive(bakedEnv.buildChannel, process.env.INFLEXA_DEV);
}

/**
 * The pure decision behind {@link devCommandsEnabled}, split out only so its truth table is unit
 * testable: `env`/`bakedEnv` freeze their `process.env` reads at import, so the accessor's own
 * inputs cannot be varied within a test process. It is {@link isDevelopmentBuild} (the same
 * baked-channel axis `env.isDevelopment` uses) widened by the `INFLEXA_DEV=1` runtime escape hatch.
 */
export function devCommandsActive(channel: string | undefined, devOverride: string | undefined): boolean {
    return isDevelopmentBuild(channel) || devOverride === "1";
}

export type EnvDocEntry = { kind: "path"; label: string; description: string; baseVar: string } | { kind: "var"; name: string; description: string };

/** Rendered into the Paths/Environment sections of --help (src/cli/index.ts). */
export const envDoc: Readonly<
    Record<
        Exclude<
            keyof typeof env,
            | "cliproxyPort"
            | "cliproxyBaseUrl"
            | "cliproxyApiUrl"
            | "cliproxyContainerPort"
            | "postgresPort"
            | "postgresPortFromEnv"
            | "stackName"
            | "searxngPort"
            | "searxngBaseUrl"
            | "serverPort"
            | "serverFilePath"
            | "serverAutoStart"
            | "isDevelopment"
            | "contentHash"
            | "dockerHost"
            | "containerHost"
            | "containerConnection"
            | "dataDir"
            | "sandboxIdlePeriodMs"
            | "dataReaderImage"
        >,
        EnvDocEntry
    >
> = Object.freeze({
    dbPath: { kind: "path", label: "database", description: "anchors, analyses, projects, and their sources (SQLite)", baseVar: dataRootVar },
    logDir: { kind: "path", label: "logs", description: "one file per local day, 7-day retention", baseVar: dataRootVar },
    mcpTokensPath: {
        kind: "path",
        label: "MCP sign-ins",
        description: "MCP OAuth tokens when the macOS Keychain is not available (mode 0600)",
        baseVar: dataRootVar,
    },
    credentialsPath: {
        kind: "path",
        label: "stored credentials",
        description: "the values of stored credentials when the macOS Keychain is not available (mode 0600)",
        baseVar: dataRootVar,
    },
    licenseKeyPath: { kind: "path", label: "license key", description: "the license key of Inflexa Pro (mode 0600)", baseVar: dataRootVar },
    installIdPath: { kind: "path", label: "install ID", description: "the random ID that each license request to Nexus sends", baseVar: dataRootVar },
    licenseRecordPath: {
        kind: "path",
        label: "license record",
        description: "the time of the last license answer, and the bundle of Inflexa Pro that the server serves",
        baseVar: dataRootVar,
    },
    guiDir: { kind: "path", label: "Inflexa Pro", description: "the bundle of Inflexa Pro that the server serves at /gui/", baseVar: dataRootVar },
    packageStoreDir: {
        kind: "path",
        label: "package store",
        description: "the host package store mounted read-only in sandboxes at /mnt/libs",
        baseVar: dataRootVar,
    },
    contentDir: {
        kind: "path",
        label: "content",
        description: "skills/templates extracted from the binary on first run, keyed by content hash",
        baseVar: dataRootVar,
    },
    locksDir: { kind: "path", label: "locks", description: "advisory per-analysis instance locks", baseVar: dataVar },
    replacedDir: {
        kind: "path",
        label: "replaced",
        description: "the last copy of each custom agent and skill that an import with --replace overwrote",
        baseVar: dataRootVar,
    },
    updateStatePath: {
        kind: "path",
        label: "update state",
        description: "when inflexa last showed the update ask, and the release it named",
        baseVar: dataRootVar,
    },
    modelDir: { kind: "path", label: "models", description: "local embedding GGUF models, downloaded by `inflexa setup --embeddings`", baseVar: dataRootVar },
    embeddingModelPath: {
        kind: "path",
        label: "embedding model",
        description: "the bge-small-en-v1.5 GGUF used by the local embedding provider",
        baseVar: dataRootVar,
    },
    llamaServerDir: {
        kind: "path",
        label: "llama runtime",
        description: "pinned llama-server runtime for local embeddings, materialized by `inflexa setup --embeddings local`",
        baseVar: dataRootVar,
    },
    cliproxyConfigPath: { kind: "path", label: "proxy config", description: "CLIProxyAPI config, mounted into the proxy container", baseVar: dataRootVar },
    cliproxyAuthDir: { kind: "path", label: "proxy auth", description: "CLIProxyAPI provider credentials, created by `inflexa setup`", baseVar: dataRootVar },
    postgresDataDir: {
        kind: "path",
        label: "postgres data",
        // On Windows the infra module persists Postgres into an engine-held named volume (a Windows file
        // share refuses the `chmod` that `initdb` needs), so nothing mounts this directory there. The row
        // must say so rather than point a user at an empty path. The volume's name is NOT given: it
        // lives in modules/infra/compose.ts, and `lib/` must never import a module.
        description:
            process.platform === "win32"
                ? "not used on Windows: a named volume of the container engine holds the Postgres data"
                : "Postgres data dir, bind-mounted into the inflexa-postgres container",
        baseVar: dataRootVar,
    },
    sourcesDir: { kind: "path", label: "sources", description: "the staged copy of each source of a project (mode 0700)", baseVar: dataRootVar },
    previewsDir: {
        kind: "path",
        label: "previews",
        description: "the private copy of each document of an agent that a client opens (mode 0700)",
        baseVar: dataRootVar,
    },
    searxngSettingsPath: {
        kind: "path",
        label: "searxng settings",
        description: "SearXNG settings, written by `inflexa setup` and mounted read-only into the searxng container",
        baseVar: dataRootVar,
    },
    composeFilePath: {
        kind: "path",
        label: "compose file",
        description: "Docker Compose file orchestrating the proxy and Postgres containers",
        baseVar: dataRootVar,
    },
    setupStatePath: {
        kind: "path",
        label: "setup checkpoint",
        description: "the step a failed `inflexa setup` stopped at; deleted when a run completes",
        baseVar: dataRootVar,
    },
    postgresPendingDir: {
        kind: "path",
        label: "Postgres setup markers",
        description: "one marker for each Postgres setup run that did not finish; only a run that succeeds deletes its marker, not `inflexa up`",
        baseVar: dataRootVar,
    },
    serverLogPath: {
        kind: "path",
        label: "server log",
        description: "output of the background local server; it rotates at 10 MiB and keeps one old file (.1)",
        baseVar: dataVar,
    },
    configPath: { kind: "path", label: "config", description: "settings (telemetry consent)", baseVar: configVar },
    authPath: { kind: "path", label: "auth", description: "Auth0 session tokens, created by `inflexa auth login`", baseVar: configVar },
    provKeyPath: { kind: "path", label: "provenance key", description: "Ed25519 keypair for signing provenance chain hashes", baseVar: configVar },
    provAnchorDir: {
        kind: "path",
        label: "provenance anchors",
        description: "newest checkpoint of each provenance log, which shows if an older copy of the database came back",
        baseVar: configVar,
    },
    agentsDir: { kind: "path", label: "agents", description: "custom agents, one `<id>.md` file each", baseVar: configVar },
    userSkillsDir: { kind: "path", label: "skills", description: "custom skills, one directory with a SKILL.md each", baseVar: configVar },
    templatesDir: { kind: "path", label: "templates", description: "custom templates, versioned `<id>/<n>/` directories with TEMPLATE.md", baseVar: configVar },
    logLevel: { kind: "var", name: logLevelVar, description: "log verbosity: trace|debug|info|warn|error|fatal (default: info)" },
    otelEndpoint: { kind: "var", name: otelEndpointVar, description: "OTLP endpoint for log export; requires telemetry enabled via `inflexa config`" },
});

/**
 * `--help` documentation for the direct-connection secret channel — vars that are NOT backed by an `env`
 * field because they are resolved on demand by {@link resolveModelApiKey} (parameterized by provider),
 * not eagerly read into the frozen `env`. Kept separate from {@link envDoc} precisely because that record
 * is key-locked to `env`'s fields: surfacing these as `env` fields would widen the secret's surface for
 * no gain. Rendered alongside `envDoc`'s var rows by src/cli/index.ts.
 *
 * `ANTHROPIC_AUTH_TOKEN` is consumed not as a bare env fallback here but via a configured `direct`-mode
 * `auth` block (`{ kind: "env", var: "ANTHROPIC_AUTH_TOKEN", scheme: "bearer" }` — see lib/credential.ts);
 * setup offers it when detected. Bedrock/Vertex remain out of scope (no direct-mode HTTP signer).
 */
export const modelConnectionEnvDoc: readonly { readonly name: string; readonly description: string }[] = Object.freeze([
    {
        name: modelApiKeyVar,
        description:
            'API key for a direct model connection (config `models.connection.mode: "direct"`) — the explicit override, tried first; unused with the default managed proxy',
    },
    {
        name: `${anthropicApiKeyVar} / ${openaiApiKeyVar}`,
        description:
            "provider-conventional fallback for the direct-connection key when INFLEXA_MODEL_API_KEY is unset (ANTHROPIC_API_KEY for provider anthropic, OPENAI_API_KEY otherwise); read from the environment only, never persisted",
    },
]);

/**
 * `--help` documentation for the api-key embedding secret. A separate list from {@link envDoc} for the same
 * reason {@link modelConnectionEnvDoc} is one — that record is key-locked to `env`'s fields and this
 * variable is resolved on demand ({@link resolveEmbeddingApiKey}) — and separate from `modelConnectionEnvDoc`
 * because it is a different channel: the EMBEDDING endpoint's credential, never the chat connection's.
 * Rendered alongside `envDoc`'s var rows by src/cli/index.ts.
 */
/**
 * `--help` documentation for the knowledge service secret. Its own list for the same reason as
 * {@link embeddingEnvDoc}: the variable is resolved on demand ({@link resolveKnowledgeApiKey}), and it is
 * a different channel from the chat connection and from the embedding endpoint.
 */
export const knowledgeEnvDoc: readonly { readonly name: string; readonly description: string }[] = Object.freeze([
    {
        name: KNOWLEDGE_API_KEY_VAR,
        description:
            "the key of the Inflexa knowledge service, the license that attaches the knowledge tools when config `knowledge.baseUrl` names the endpoint; read from the environment only, never persisted",
    },
]);

export const embeddingEnvDoc: readonly { readonly name: string; readonly description: string }[] = Object.freeze([
    {
        name: EMBEDDING_API_KEY_VAR,
        description:
            "API key for api-key embeddings (`inflexa setup --embeddings api-key`) — the only channel that secret travels on, since setup answers never carry one; persisted to config.json by the embedding step",
    },
]);

/**
 * `--help` documentation for the new-release notice. A separate list from {@link envDoc} for the reason
 * {@link modelConnectionEnvDoc} is one: that record is key-locked to `env`'s fields, and this variable is
 * read on demand ({@link updateNoticeSuppressed}) so a test can vary it inside one process.
 * Rendered alongside `envDoc`'s var rows by src/cli/index.ts.
 */
export const updateEnvDoc: readonly { readonly name: string; readonly description: string }[] = Object.freeze([
    {
        name: noUpdateNoticeVar,
        description: "set to any value to silence the new-release notice; `inflexa upgrade` still works",
    },
]);

/**
 * `--help` documentation for the browser setting. Its own list for the reason {@link updateEnvDoc} is one: the
 * variable is read on demand ({@link browserEnvValue}), so a test can vary it inside one process.
 */
export const browserEnvDoc: readonly { readonly name: string; readonly description: string }[] = Object.freeze([
    {
        name: browserVar,
        description:
            "`auto` (default) or `never`: with `never`, inflexa launches no browser and no file manager, and prints each URL and path instead; wins over the config key `browser`",
    },
]);

/** The raw value of {@link browserVar}, or `undefined`. Read at CALL time; `browserModeOf` (lib/config.ts) decides what it means. */
export function browserEnvValue(): string | undefined {
    return process.env[browserVar];
}

/**
 * True when the new-release notice must stay silent: {@link noUpdateNoticeVar} is set, or this is a CI
 * run. Read at CALL time, not frozen at import, so a test can set either variable within one process.
 *
 * It governs the NOTICE only, never `inflexa upgrade`. The two are separate on purpose: silencing an
 * unasked-for message must not also take away the command that a person runs deliberately.
 */
export function updateNoticeSuppressed(): boolean {
    return Boolean(process.env[noUpdateNoticeVar]) || isCi();
}

/** Whether this is a CI run. */
export function isCi(): boolean {
    return Boolean(process.env[ciVar]);
}

// Dev-tooling paths for `bun run dev:install` (scripts/dev_install.ts): where the `inflexa`
// executable is placed on PATH, and where `wipe`'s `repo` target removes it. Homed here so the
// OS path logic lives beside the app's other path derivations, but deliberately OUT of
// `env`/`envDoc` — the compiled binary's users never install it, so it is not a runtime path.

/**
 * The directory `dev:install` puts `inflexa` in, defaulting to a no-sudo, user-writable dir:
 * - macOS/Linux: `~/.local/bin` — the XDG/freedesktop convention for user executables. We avoid
 *   `/usr/local/bin` because it is root-owned on Apple Silicon (Homebrew moved to `/opt/homebrew`),
 *   so a plain install there fails with EACCES.
 * - Windows: `%LOCALAPPDATA%\Microsoft\WindowsApps` — user-writable and on PATH by default.
 *
 * `INFLEXA_INSTALL_DIR` overrides it (e.g. `/usr/local/bin` with sudo, or a Homebrew prefix).
 */
export function installDir(): string {
    const override = process.env.INFLEXA_INSTALL_DIR;
    if (override) return override;
    if (process.platform === "win32") {
        const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
        return join(localAppData, "Microsoft", "WindowsApps");
    }
    return join(homedir(), ".local", "bin");
}

/** Absolute path of the dev-installed `inflexa` executable (`.exe` on Windows). See {@link installDir}. */
export function installedBinPath(): string {
    return join(installDir(), process.platform === "win32" ? "inflexa.exe" : "inflexa");
}

/**
 * Terminal-environment detection for the clipboard writer (src/lib/clipboard.ts) and the external opener
 * (src/lib/open_external.ts), homed here because
 * env.ts is the single sanctioned `process.env` reader. These are NOT inflexa configuration — they are
 * terminal-multiplexer / display-server facts (the same category as `process.stdout.isTTY`), so they
 * live OUTSIDE the `env`/`envDoc` config object and never appear in `--help`. Each of these vars is set
 * at process startup and stable for its lifetime, so reading them once at module load is correct.
 */
export const terminalEnv = Object.freeze({
    /** tmux or GNU screen is wrapping us — OSC 52 clipboard writes need DCS passthrough to escape it. */
    multiplexed: Boolean(process.env.TMUX || process.env.STY),
    /** Running under Wayland — the clipboard tool is `wl-copy` rather than X11's `xclip`. */
    wayland: Boolean(process.env.WAYLAND_DISPLAY),
    /** An X11 or a Wayland display is set — a browser or a file manager that a spawn opens can show. */
    display: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
    /** `SSH_CONNECTION` (`<client ip> <client port> <server ip> <server port>`) when the session runs through SSH, else `null`. */
    sshConnection: process.env.SSH_CONNECTION || null,
});
