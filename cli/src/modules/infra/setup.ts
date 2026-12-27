import { access, constants as fsConstants, lstat, opendir, readdir, readFile, realpath, stat, statfs } from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, type StatsFs } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import type { Writable } from "node:stream";

import pkg from "../../../package.json";

import { intro, outro, log, note, spinner as clackSpinner } from "@clack/prompts";
import { randomUUIDv7 } from "bun";
import { Result, ResultAsync, ok, err } from "neverthrow";
import { z } from "zod";
import type { BootPullProgress, BootStepId } from "../../api/server.ts";
import type { EngineConflict, PostgresJobReason, PostgresStepId } from "../../api/setup.ts";
import {
    modelConnectionSchema,
    postgresHostOf,
    readConfig,
    readConfigForWrite,
    resolveConnectionMode,
    resolvePostgresConfig,
    selectedRuntime,
    writeConfig,
    type BrowserMode,
    type Config,
    type ConfigError,
    type ModelAuthConfig,
} from "../../lib/config.ts";
import {
    assertOwnStack,
    engineCapacity,
    ensureReady,
    firstReadyRuntime,
    resolveSandboxExecutor,
    runtimeIds,
    runtimes,
    type ContainerRuntime,
    type EngineCapacity,
    type DetectedExecutor,
    capture,
    ENGINE_QUERY_TIMEOUT_MS,
} from "../../lib/container.ts";
import { readPrefix } from "../../lib/bytes.ts";
import {
    anthropicAuthTokenSet,
    browserEnvValue,
    dataRoot,
    detectProviderEnv,
    env,
    isReservedPostgresPort,
    reservedPostgresPorts,
    providerApiKeyVar,
    modelApiKeyRefusalReason,
    resolveModelApiKey,
    terminalEnv,
    visibleText,
    type DataRoot,
    type ProviderEnvSnapshot,
    LOOPBACK_HOST,
} from "../../lib/env.ts";
import { formatIecBytes } from "../../lib/bytes.ts";
import { createCredentialSource, credentialErrorMessage, type Credential, type CredentialScheme } from "../../lib/credential.ts";
import { exitOnNewerDatabase } from "../../db/guard.ts";
import { select, promptText, promptTextOptional, confirm, stdinIsTTY } from "../../lib/cli.ts";
import { recordOrEmpty, unknownRecordSchema } from "../../lib/json_record.ts";
import { isAsciiDigits, isHeaderToken, trimTrailing, withoutSuffix } from "../../lib/text.ts";
import { isMember } from "../../lib/types.ts";
import type { ModelList } from "../../api/machine.ts";
import type { ConnectionModelsBody, DirectConnectionBody, DirectCredentialBody } from "../../api/setup.ts";
import { createCredentialStore, MODEL_KEY_ACCOUNT, modelKeySourceOpts, modelKeyValue } from "../customization/credentials.ts";
import type { SecretStore } from "../customization/secret_store.ts";
import { errnoCode } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { acceptPastedCallbacks, deliverCallback, pasteCallbackHint } from "../../lib/oauth_callback.ts";
import { isWsl, noDisplayReason, sshForwardCommand, type DisplayFacts } from "../../lib/open_external.ts";
import {
    AGENT_NAMES,
    PINNED_AGENT_NAMES,
    detectedMachine,
    engineBudgetCeiling,
    ENGINE_MEMORY_RESERVE_GB,
    resolveHarnessConfig,
    resolveModelConnection,
    sameDirectEndpoint,
    writeAgentModel,
    type AgentName,
    type ResolvedModelConnection,
    agentsWithNoChoice,
    savedModelChoice,
} from "../harness/config.ts";
import { impliedWireProtocol, type ModelWireProtocol } from "../harness/config.ts";
import {
    contextWarning,
    LISTING_BODY_MAX_BYTES,
    listConnectionModels,
    listEndpointModels,
    modelListOf,
    readContextWindow,
    type ListedModel,
    type ListModelsError,
} from "../harness/model_listing.ts";
import { fetchModelEndpoint } from "../../lib/model_endpoint.ts";
import {
    checkModelAccess,
    conventionalDefaultModel,
    isProxyCooldown,
    listModelCandidates,
    modelMatchesProvider,
    rankModelCandidates,
    readApiKey,
    listedCandidates,
    resolveModelId,
    type ChatSetupError,
    type ModelAccess,
    type ModelCandidate,
} from "../proxy/models.ts";
import type { EmbeddingSetupAnswers } from "../embedding/setup.ts";
import { DEFAULT_DATABASE, DEFAULT_PASSWORD, DEFAULT_USER, type PostgresConnection } from "./postgres_types.ts";
import {
    writeComposeFile,
    composeUp,
    composePull,
    composePullIfMissing,
    composeAvailable,
    composeMissingMessage,
    composeMissingImages,
    composeProxyRunning,
    composeRestartProxy,
    composeFileConflict,
    postgresRootConflict,
    PROXY_IMAGE,
    type ConnectionMode,
} from "./compose.ts";
import { enforceClaudeCloak, isCredentialFileName, writeProxyConfig } from "./proxy_config.ts";
import { formatInfraStateError } from "./mount_source.ts";
import { readCredentialVerdict } from "./credential_state.ts";
import { answerOf, describeSetupAnswersError, isBatchRun, isVendorSlug, loadSetupAnswers, type SetupAnswerFlags, type SetupAnswers } from "./setup_answers.ts";
import { isOAuthAccountKind, OAUTH_ACCOUNT_KINDS, OAUTH_ACCOUNTS, type OAuthAccountKind } from "./oauth_accounts.ts";
import { messageOf, describeCause } from "../../lib/cause.ts";

// `inflexa setup` provisions the inflexa infrastructure stack: CLIProxyAPI (the
// local model proxy) and Postgres + pgvector (the harness substrate). Both run
// as Docker/Podman containers orchestrated via a generated Docker Compose file
// that places them on a shared `inflexa` network.
//
// State we own — the proxy config, provider credentials, postgres data — lives
// under our data dir and is bind-mounted into the containers. The compose file
// is generated into the data dir and regenerated on every setup run.
//
// The proxy lifecycle, auth plumbing, and the setup orchestrator live here (the
// `infra` module — infrastructure provisioning). The Postgres-specific readiness
// gate and vector self-install live in modules/infra/postgres.ts.

// --- command ---------------------------------------------------------------

type SetupOptions = {
    /** Whether the provider authentication step runs (default true; `--no-auth` sets false). */
    auth: boolean;
    start: boolean;
    force: boolean;
    /** Whether to provision Postgres (default true; `--no-postgres` sets false). */
    postgres: boolean;
    /** Batch mode: never prompt. */
    yes?: boolean;
    /** Whether the network validation probes run (`--no-validate` sets false); the offline local-GGUF verification is not one of them and always runs. */
    validate?: boolean;
    /**
     * The batch answer flags exactly as commander parsed them — the ONE source of every configuration
     * answer this command consumes. `loadSetupAnswers` (./setup_answers.ts) owns reading `--config`,
     * mapping the flags into the same schema the file parses into, merging them per question, and
     * validating the whole set before anything here mutates.
     *
     * WHY every answer arrives here rather than pre-parsed beside it: `--connection`, `--provider`,
     * `--embeddings`, and `--model` are answers, and an answer parsed twice is an answer that
     * can mean two things. The registry therefore hands the raw values over untouched and the fields
     * that survive on this type are exclusively EXECUTION MODIFIERS — how THIS invocation
     * behaves, never what the client should look like, which is exactly the line the `--config` file
     * cannot cross either.
     */
    flags?: SetupAnswerFlags;
};

// --- the data root ---------------------------------------------------------
//
// Setup shows where the data lives because a shared host often puts the home on a small NFS quota. The
// data root holds the package store, the Postgres data, and the SQLite database: each of them wants a
// local disk. Setup never moves data, thus it also names the data that an earlier root still holds.

/** The network filesystems by the `f_type` magic of Linux `statfs(2)` (linux/magic.h, and the Lustre and GPFS sources). */
const LINUX_NETWORK_FILESYSTEMS: ReadonlyMap<number, string> = new Map([
    [0x6969, "NFS"],
    [0x517b, "SMB"],
    [0xff534d42, "SMB"],
    [0xfe534d42, "SMB"],
    [0x0bd00bd0, "Lustre"],
    [0x47504653, "GPFS"],
    [0x00c36400, "CephFS"],
    [0x19830326, "BeeGFS"],
    [0x5346414f, "AFS"],
    [0x6b414653, "AFS"],
    [0x01021997, "9p"],
    // FUSE also carries local filesystems (ntfs-3g), but sshfs, s3fs, and the gateways of most cluster filesystems
    // are FUSE too, and a warning that is wrong for a local FUSE disk costs less than silence on a network one.
    [0x65735546, "FUSE"],
]);

/**
 * The network filesystems by their type name in the macOS `mount` table. macOS gives `statfs` a type number from
 * the order in which the kernel registered each filesystem, thus only the name is stable.
 */
const MACOS_NETWORK_FILESYSTEMS: ReadonlyMap<string, string> = new Map([
    ["nfs", "NFS"],
    ["smbfs", "SMB"],
    ["afpfs", "AFP"],
    ["webdav", "WebDAV"],
]);

/** The network filesystem that a Linux `statfs` type names, or `null` for a local or unknown one. */
export function networkFilesystemOfType(type: number): string | null {
    // A 32-bit kernel gives the magic as a signed long, thus the high magics of SMB arrive negative.
    return LINUX_NETWORK_FILESYSTEMS.get(type >>> 0) ?? null;
}

/**
 * The network filesystem that holds `path` in the output of the macOS `mount` command, or `null` for a local or unknown
 * one. Each line is `<device> on <mount point> (<type>, <flags>)`, and the longest mount point that holds the path wins.
 */
export function networkFilesystemInMountTable(table: string, path: string): string | null {
    let best: { point: string; type: string } | null = null;
    for (const line of table.split("\n")) {
        const on = line.indexOf(" on ");
        const open = line.lastIndexOf(" (");
        if (on < 0 || open < on) continue;
        const point = line.slice(on + " on ".length, open);
        const type = (line.slice(open + " (".length).split(",")[0] ?? "").replace(")", "").trim();
        const holds = point === "/" || path === point || path.startsWith(`${point}/`);
        if (holds && (best === null || point.length > best.point.length)) best = { point, type };
    }
    return best === null ? null : (MACOS_NETWORK_FILESYSTEMS.get(best.type) ?? null);
}

/** What setup reads from the filesystem of the data root. `null` is "unknown": the readout is advice, never a gate. */
export type DataRootFacts = {
    readonly freeBytes: number | null;
    /** The name of the network filesystem that holds the root, or `null` for a local or unknown one. */
    readonly networkFilesystem: string | null;
    /** True when the default root holds data and a different root is active. */
    readonly earlierData: boolean;
    /** True when the reads did not end in {@link DataRootProbeOpts.timeoutMs}. Each other fact is then unknown. */
    readonly timedOut: boolean;
};

/** How setup reads the filesystem of the data root. A test replaces the bound, the `statfs` call, or the local folders. */
export type DataRootProbeOpts = {
    /** The bound of all the reads together. A hung network mount blocks a read for ever, and setup must continue. */
    readonly timeoutMs: number;
    readonly statfs: (path: string) => Promise<StatsFs>;
    /** The folders of the user on the local disks of a shared host, in the order of the offer. Each one gets `inflexa` below it. */
    readonly localFolders: readonly string[];
};

/** The folders of the user that a shared host or an HPC node puts on a local disk. `/tmp` is not one: a reboot or a sweep empties it. */
function conventionalLocalFolders(): string[] {
    // A uid with no passwd entry makes `userInfo` throw. That host gets no offer of a folder, only the typed one.
    const user = Result.fromThrowable(
        () => userInfo().username,
        () => null,
    )().unwrapOr("");
    if (user === "") return [];
    return ["/scratch", "/data", "/local"].map((base) => join(base, user));
}

export const DEFAULT_DATA_ROOT_PROBE_OPTS: DataRootProbeOpts = { timeoutMs: 3000, statfs: (path) => statfs(path), localFolders: conventionalLocalFolders() };

/**
 * Less free space than this is "little". The sandbox images and the package store use about 20 GB (the README, "Set
 * up"), and the Postgres data and the outputs of the analyses come on top.
 */
const LOW_FREE_BYTES = 20 * 1024 ** 3;

/** The nearest folder of `path` that exists: the root itself after the first run, an ancestor before it. */
async function nearestExistingFolder(path: string): Promise<string> {
    let current = path;
    while (dirname(current) !== current && (await ResultAsync.fromPromise(stat(current), (cause) => cause)).isErr()) current = dirname(current);
    return current;
}

/** `path` with its symbolic links resolved, or the resolved spelling of `path` when it does not exist. */
async function canonicalFolder(path: string): Promise<string> {
    return (await ResultAsync.fromPromise(realpath(path), (cause) => cause)).unwrapOr(resolve(path));
}

/** The type name of the filesystem that holds `path`, from the platform source that names it, or `null`. */
async function networkFilesystemOf(path: string, type: number, timeoutMs: number): Promise<string | null> {
    if (process.platform === "linux") return networkFilesystemOfType(type);
    if (process.platform !== "darwin") return null;
    const spawned = Result.fromThrowable(
        () => Bun.spawn(["/sbin/mount"], { stdout: "pipe", stderr: "ignore", timeout: timeoutMs }),
        (cause) => cause,
    )();
    if (spawned.isErr()) return null;
    const table = await ResultAsync.fromPromise(new Response(spawned.value.stdout).text(), (cause) => cause);
    if (table.isErr() || (await spawned.value.exited) !== 0) return null;
    return networkFilesystemInMountTable(table.value, await canonicalFolder(path));
}

/**
 * True when the default root holds an entry and is not the active root. The check reads one entry, not the whole
 * folder, and it compares the real paths, thus a trailing slash or a symbolic link is not a second root.
 */
async function defaultRootHoldsData(root: DataRoot): Promise<boolean> {
    if (resolve(root.path) === resolve(root.defaultPath)) return false;
    if ((await canonicalFolder(root.path)) === (await canonicalFolder(root.defaultPath))) return false;
    const folder = await ResultAsync.fromPromise(opendir(root.defaultPath), (cause) => cause);
    if (folder.isErr()) return false;
    const first = await ResultAsync.fromPromise(folder.value.read(), (cause) => cause);
    const closed = await ResultAsync.fromPromise(folder.value.close(), (cause) => cause);
    // A failed close of a read-only handle loses nothing: the answer comes from the read.
    closed.unwrapOr(undefined);
    return first.isOk() && first.value !== null;
}

/** Read the {@link DataRootFacts} of `root`. Each read that fails gives "unknown", because setup continues without it. */
export async function inspectDataRoot(root: DataRoot, opts: DataRootProbeOpts = DEFAULT_DATA_ROOT_PROBE_OPTS): Promise<DataRootFacts> {
    async function probe(): Promise<DataRootFacts> {
        const existing = await nearestExistingFolder(root.path);
        const stats = await ResultAsync.fromPromise(opts.statfs(existing), (cause) => cause);
        const freeBytes = stats.isOk() ? stats.value.bavail * stats.value.bsize : null;
        const networkFilesystem = stats.isOk() ? await networkFilesystemOf(existing, stats.value.type, opts.timeoutMs) : null;
        return { freeBytes, networkFilesystem, earlierData: await defaultRootHoldsData(root), timedOut: false };
    }
    const timedOut: DataRootFacts = { freeBytes: null, networkFilesystem: null, earlierData: false, timedOut: true };
    // The losing read stays pending on its thread. Setup ends with an exit, thus the read cannot hold the process.
    return Promise.race([probe(), Promise.sleep(opts.timeoutMs).then(() => timedOut)]);
}

/** The lines that setup shows for the data root, with the level of each. */
export function dataRootNotes(
    root: DataRoot,
    facts: DataRootFacts,
    opts: DataRootProbeOpts = DEFAULT_DATA_ROOT_PROBE_OPTS,
): { level: "info" | "warn"; text: string }[] {
    const origin = root.source === "env" ? "from INFLEXA_DATA_DIR" : root.source === "config" ? `from "dataDir" in ${env.configPath}` : "the default";
    const free = facts.freeBytes === null ? "free space unknown" : `${formatIecBytes(facts.freeBytes)} free`;
    const notes: { level: "info" | "warn"; text: string }[] = [{ level: "info", text: `Data root: ${root.path} (${origin}, ${free}).` }];
    if (facts.timedOut) {
        notes.push({
            level: "warn",
            text: `The filesystem of the data root did not answer in ${opts.timeoutMs / 1000} s. A network filesystem that hangs is a frequent cause: move the data root to a local disk.`,
        });
    }
    if (facts.freeBytes !== null && facts.freeBytes < LOW_FREE_BYTES) {
        notes.push({
            level: "warn",
            text:
                `The data root has ${formatIecBytes(facts.freeBytes)} free. The sandbox images and the package store use about 20 GB. ` +
                `Set INFLEXA_DATA_DIR, or the "dataDir" key of ${env.configPath}, to a folder on a local disk with more space. Then run \`inflexa setup\` again.`,
        });
    }
    if (facts.networkFilesystem !== null) {
        notes.push({
            level: "warn",
            text:
                `The data root is on a network filesystem (${facts.networkFilesystem}). SQLite is not safe there, a container engine cannot bind-mount ` +
                `from an NFS home that squashes root, and a home quota is too small for the package store and the Postgres data. ` +
                `Set INFLEXA_DATA_DIR, or the "dataDir" key of ${env.configPath}, to a folder on a local disk, for example /scratch/$USER/inflexa. Then run \`inflexa setup\` again.`,
        });
    }
    if (facts.earlierData) {
        notes.push({
            level: "info",
            text: `The default data root ${root.defaultPath} still holds data. Inflexa does not move data between roots: copy what you want to keep, or delete the old folder.`,
        });
    }
    return notes;
}

/** A folder that can hold a data root: on a local filesystem, with more than {@link LOW_FREE_BYTES} free. */
type LocalRootCandidate = { readonly path: string; readonly freeBytes: number };

/**
 * The local folders of {@link DataRootProbeOpts.localFolders} that can hold a data root. A folder qualifies when it, or
 * its parent, exists and is writable, and its filesystem is local and has space. All the reads share one bound, because
 * a shared host can mount `/data` from a network that hangs.
 */
async function localRootCandidates(opts: DataRootProbeOpts): Promise<LocalRootCandidate[]> {
    async function candidate(folder: string): Promise<LocalRootCandidate | null> {
        const writable = async (path: string): Promise<boolean> => (await ResultAsync.fromPromise(access(path, fsConstants.W_OK), (cause) => cause)).isOk();
        const existing = (await writable(folder)) ? folder : (await writable(dirname(folder))) ? dirname(folder) : null;
        if (existing === null) return null;
        const stats = await ResultAsync.fromPromise(opts.statfs(existing), (cause) => cause);
        if (stats.isErr()) return null;
        const freeBytes = stats.value.bavail * stats.value.bsize;
        if (freeBytes < LOW_FREE_BYTES || (await networkFilesystemOf(existing, stats.value.type, opts.timeoutMs)) !== null) return null;
        return { path: join(folder, "inflexa"), freeBytes };
    }
    async function all(): Promise<LocalRootCandidate[]> {
        const found = await Promise.all(opts.localFolders.map(candidate));
        return found.filter((entry) => entry !== null);
    }
    return Promise.race([all(), Promise.sleep(opts.timeoutMs).then((): LocalRootCandidate[] => [])]);
}

/** The values of the two choices of {@link offerLocalDataRoot} that are not a folder. A folder is absolute, thus it cannot be one of them. */
const KEEP_ROOT = "keep";
const TYPE_ROOT = "type";

/**
 * Offer to move a default data root that is on a network filesystem or has little free space. The offer lists each
 * local folder that {@link localRootCandidates} finds, and a folder that the user types. A yes writes the `dataDir` key
 * of the config file, and gives the new root. The data stays where it is: setup never moves data. A root that a
 * setting names gets no offer, because the user chose that root.
 *
 * Only an interactive run calls this. A run with no terminal keeps the warnings of {@link dataRootNotes}.
 */
export async function offerLocalDataRoot(
    root: DataRoot,
    facts: DataRootFacts,
    opts: DataRootProbeOpts = DEFAULT_DATA_ROOT_PROBE_OPTS,
): Promise<Result<string | null, ConfigError>> {
    const lowSpace = facts.freeBytes !== null && facts.freeBytes < LOW_FREE_BYTES;
    if (root.source !== "default" || (facts.networkFilesystem === null && !lowSpace)) return ok(null);
    const candidates = await localRootCandidates(opts);
    const folders = candidates.map((entry) => ({ value: entry.path, label: `${entry.path} (${formatIecBytes(entry.freeBytes)} free)` }));
    // The first option is the one that a plain Enter takes: a found local folder, else the root that the user has.
    const choice = await select("Move the data root to a local disk?", [
        ...folders,
        { value: KEEP_ROOT, label: `Keep ${root.path}` },
        { value: TYPE_ROOT, label: "Type a different folder" },
    ]);
    if (choice === KEEP_ROOT) return ok(null);
    const path =
        choice === TYPE_ROOT
            ? await promptText("Data root (an absolute path, or one that starts with ~/)", {
                  validate: (value) => (isAbsolute(value.trim()) || value.trim().startsWith("~/") ? undefined : "Type an absolute path."),
              })
            : choice;
    const dataDir = path.trim();
    return readConfigForWrite()
        .andThen((config) => writeConfig({ ...config, dataDir }))
        .map(() => dataDir);
}

// --- the browser setting ---------------------------------------------------

/** The facts of the session that decide the browser advice of setup. */
export type BrowserAdviceFacts = DisplayFacts & {
    /** True when `INFLEXA_BROWSER` has a value: the user chose a setting for this shell. */
    readonly browserVarSet: boolean;
    readonly configBrowser: BrowserMode | undefined;
};

/** How setup reads the facts of the session. A test gives its own. */
export type SessionFactsOpts = { readonly browser: () => BrowserAdviceFacts };

export const DEFAULT_SESSION_FACTS_OPTS: SessionFactsOpts = {
    browser: () => ({
        sshConnection: terminalEnv.sshConnection,
        display: terminalEnv.display,
        platform: process.platform,
        wsl: isWsl,
        browserVarSet: browserEnvValue() !== undefined,
        configBrowser: readConfig().browser,
    }),
};

/**
 * The advice for a session where no browser can open and nothing says why, or `null`. A Linux session with no display
 * and no `SSH_CONNECTION` is a `docker exec`, a `kubectl exec`, a reattached tmux, or a VS Code Remote terminal. Each
 * open there fails, and the sign-in that the user starts next waits on a URL that no browser shows. An SSH session gets
 * no advice: each sign-in already names the port-forward. A browser setting, in the variable or in the key, is a choice
 * that the user made.
 */
export function browserAdvice(facts: BrowserAdviceFacts): string | null {
    if (facts.browserVarSet || facts.configBrowser !== undefined || noDisplayReason(facts) !== "headless") return null;
    return (
        "No browser can open in this session: it has no display, and no SSH connection that setup can see " +
        "(for example docker exec, kubectl exec, a reattached tmux, or VS Code Remote). A sign-in prints its URL, and you open it by hand. " +
        `To stop each browser launch, set INFLEXA_BROWSER=never, or "browser": "never" in ${env.configPath}.`
    );
}

// --- the sandbox engine ----------------------------------------------------

/**
 * The lines that setup shows for the executor fact of the engine: how the sandbox reaches the files of the user, and
 * each limit with its fix. The boot logs the same limits, but a log line is where a user looks last. The words follow
 * `workloadIdentityOf` of the harness, which turns the same fact into the container settings.
 */
export function executorReadout(rt: ContainerRuntime, detected: DetectedExecutor): { level: "info" | "warn"; text: string }[] {
    const { executor } = detected;
    const lines: { level: "info" | "warn"; text: string }[] = [];
    switch (executor.kind) {
        case "vm":
            lines.push({
                level: "info",
                text:
                    executor.bindOwnership === "masked"
                        ? `Sandbox engine: ${rt.label} in a VM. Its file sharing lets the sandbox read and write your files.`
                        : `Sandbox engine: ${rt.label} in a VM that shows the true owner of each file. The sandbox runs as uid 1000, and its step tree is writable by each user.`,
            });
            return lines;
        case "rootful":
            lines.push({
                level: "info",
                text: `Sandbox engine: rootful ${rt.label}. The sandbox runs as your user (uid ${executor.user.uid}, gid ${executor.user.gid}) with your groups.`,
            });
            // sandbox-server refuses to run as root, thus workloadIdentityOf keeps the image user for a host uid or gid 0.
            if (executor.user.uid === 0 || executor.user.gid === 0) {
                lines.push({
                    level: "warn",
                    text: "You run setup as root. The sandbox never runs as root, thus it runs as uid 1000, and its step tree is writable by each user. Run Inflexa as your own user.",
                });
            }
            break;
        case "rootless-podman": {
            const version = detected.podmanVersion ?? "(no version)";
            switch (executor.keepId) {
                case "user-and-groups":
                    lines.push({ level: "info", text: `Sandbox engine: rootless Podman ${version}. The sandbox maps to your user, with your groups.` });
                    if (detected.ociRuntime !== "crun") {
                        lines.push({
                            level: "warn",
                            text: `The OCI runtime of rootless Podman is ${detected.ociRuntime ?? "unknown"}, not crun, thus the sandbox gets none of your supplementary groups, and it cannot read the data of a project group. Set runtime = "crun" in containers.conf.`,
                        });
                    }
                    break;
                case "user":
                    lines.push({ level: "info", text: `Sandbox engine: rootless Podman ${version}. The sandbox maps to your user.` });
                    lines.push({
                        level: "warn",
                        text: `Podman ${version} is older than 5.1, thus the sandbox gets none of your supplementary groups, and it cannot read the data of a project group. Use Podman 5.1 or later, or rootful Docker.`,
                    });
                    break;
                case "unsupported":
                    lines.push({ level: "info", text: `Sandbox engine: rootless Podman ${version}.` });
                    lines.push({
                        level: "warn",
                        text: `Podman ${version} is older than 4.3 and has no keep-id user mapping. The sandbox runs as uid 1000, its step tree is writable by each user, and it cannot read a file that only you can read. Use Podman 4.3 or later.`,
                    });
                    break;
                default: {
                    const exhaustive: never = executor.keepId;
                    throw new Error(`unhandled keep-id level: ${JSON.stringify(exhaustive)}`);
                }
            }
            break;
        }
        default: {
            const exhaustive: never = executor;
            throw new Error(`unhandled executor: ${JSON.stringify(exhaustive)}`);
        }
    }
    if (executor.selinux) {
        lines.push({
            level: "info",
            text: "SELinux labels the containers. The sandbox container runs with label=disable, thus it can read your files. No file on this machine gets a new label.",
        });
    }
    return lines;
}

// --- the setup checkpoint --------------------------------------------------
//
// A failed run records the step it stopped at, and a complete run deletes the record. So the file's
// presence alone means "the last run failed": a re-run after a success keeps the full questionnaire,
// which is what a re-run is for, and only a re-run after a failure offers to continue. A "these steps
// are done" list would instead make every later re-run partial.

/** The step names in wizard order — the index of a name is what "before the checkpoint" means. */
const SETUP_STEPS = ["sandbox", "connection", "auth", "postgres", "model", "resources", "embeddings"] as const;

type SetupStep = (typeof SETUP_STEPS)[number];

/** `version` guards the step name: a release can add, drop, or reorder one, and old positions then lie. */
const setupStateSchema = z.object({ step: z.enum(SETUP_STEPS), version: z.string() });

/**
 * The step the last failed run stopped at, or `null`. Absence is the NORMAL condition, so every fault —
 * no file, bad bytes, a foreign schema, another binary version — resolves to `null` rather than to an
 * error. An unreadable checkpoint costs one questionnaire, never a failed setup.
 */
function readSetupState(): SetupStep | null {
    return Result.fromThrowable(
        () => readFileSync(env.setupStatePath, "utf8"),
        () => undefined,
    )().match(
        (text) => {
            const state = JSON.parseWith(text, setupStateSchema);
            return state !== null && state.version === pkg.version ? state.step : null;
        },
        () => null,
    );
}

type SetupStateError = { type: "io_failed"; cause: unknown };

/**
 * Record `step` as the point a failed run stopped at. The fault rides back out because the run has
 * already failed: the record is an affordance for the NEXT run, so losing it is never fatal here.
 */
function writeSetupState(step: SetupStep): Result<void, SetupStateError> {
    return Result.fromThrowable(
        () => {
            mkdirSync(dirname(env.setupStatePath), { recursive: true });
            writeFileSync(env.setupStatePath, JSON.stringify({ step, version: pkg.version }, null, 4) + "\n");
        },
        (cause): SetupStateError => ({ type: "io_failed", cause }),
    )();
}

/** Delete the checkpoint — the mark of a complete run. `force` because most runs wrote no record. */
function clearSetupState(): Result<void, SetupStateError> {
    return Result.fromThrowable(
        () => rmSync(env.setupStatePath, { force: true }),
        (cause): SetupStateError => ({ type: "io_failed", cause }),
    )();
}

/**
 * Ask whether to continue from `step`, or `null` to ask everything. It is the FIRST question of the run
 * because its answer decides which of the questions after it are asked at all.
 */
async function offerContinue(step: SetupStep): Promise<SetupStep | null> {
    log.warn(`The last setup run stopped at the "${step}" step.`);
    const chosen = await select("Continue from there?", [
        { value: "continue", label: `Continue from "${step}" — keep the answers before it` },
        { value: "restart", label: "Start again — ask every question" },
    ]);
    return chosen === "continue" ? step : null;
}

export async function setup(options: SetupOptions): Promise<void> {
    // "Never prompt" is one fact, not two: `--yes` and a missing terminal withdraw the terminal
    // identically, so every step below reads `batch`/`canPrompt` instead of re-deriving its own TTY
    // policy (which is how the pre-answers flow ended up with three subtly different gates).
    const batch = isBatchRun(options.yes, stdinIsTTY());

    // FAIL BEFORE MUTATE. The whole answer set resolves and validates here, ahead of the embedding
    // pre-gate, the runtime probe, and `writeProxyConfig` — the three earliest mutators — so a bad flag,
    // an unreadable `--config` file, a mode-mismatched answer, or a contextually-missing one costs the
    // operator an error message rather than a half-provisioned machine.
    const resolved = loadSetupAnswers(options.flags ?? {}, { batch }).match(
        (value) => value,
        (error) => {
            console.error(`\n  ${describeSetupAnswersError(error)}\n`);
            process.exitCode = 1;
            return null;
        },
    );
    if (resolved === null) return;
    const { answers, connectionMode } = resolved;

    // The resolver's advisories are DATA (it never prints), so rendering them is this layer's job — and it
    // has to happen for the merge's supersede drop to be an ANNOUNCED override rather than a silent one,
    // which is the only reading under which "a flag overrides the file" and "no answer is silently
    // ignored" are both true. Named `advisory` because `note` is clack's own import here.
    for (const advisory of resolved.notes) log.info(advisory);

    // The answers layer cannot see the run modifiers (they are deliberately not answers), so
    // the one contradiction that spans both is settled here: a step switched OFF consumes no answers, and
    // silently dropping them is the defect the whole answer surface exists to prevent.
    // Entries — not keys: an answer block carries every field, unanswered ones as `undefined`, so keying
    // off presence alone would name fields the operator never typed.
    const strandedByNoPostgres = options.postgres ? [] : answeredFields(answers.postgres);
    if (strandedByNoPostgres.length > 0) {
        console.error(
            `\n  --no-postgres skips the step that would consume ${strandedByNoPostgres.map(([field]) => `\`postgres.${field}\``).join(", ")}.\n` +
                `  Drop the answer, or drop --no-postgres.\n`,
        );
        process.exitCode = 1;
        return;
    }

    // Before each write of setup: the embedding gate, the data-root offer, the config writes, and the transfers.
    const stackConflict = composeFileConflict();
    if (stackConflict !== null) {
        console.error(`\n  ${stackConflict}\n`);
        process.exitCode = 1;
        return;
    }
    exitOnNewerDatabase();

    /** Whether a step may still ask a question — the exact complement of batch resolution. */
    const canPrompt = !batch;
    // `--no-validate` is a run modifier, never an answer: it says how this invocation behaves, so it is
    // threaded from the options rather than read out of the answer set.
    const validate = options.validate !== false;

    // Local embeddings need no container runtime — the llama-server sidecar is a
    // plain subprocess, not a compose service — and the bge-small model ships as a
    // build-time embedded asset. So an ANSWERED embedding mode is configured ahead
    // of the runtime gate below, so an air-gapped / egress-restricted
    // `inflexa setup --embeddings local` (or the same mode arriving via `--config`)
    // still durably configures embeddings on a host with no ready Docker/Podman;
    // the gate that follows governs only the container stack, which genuinely needs
    // a runtime. The interactive no-answer flow keeps its embedding question in its
    // spec-bound position after provider auth (see the in-flow step below), so this
    // fires ONLY when the mode was actually answered — from either front-end, which
    // is why it reads the RESOLVED answers and not a raw flag.
    const embeddingAnswers: EmbeddingSetupAnswers = { ...answers.embedding, validate };
    const embeddingModeAnswered = answers.embedding?.mode !== undefined;
    if (embeddingModeAnswered) {
        const { runEmbeddingSetup } = await import("../embedding/setup.ts");
        const embedResult = await runEmbeddingSetup(canPrompt, embeddingAnswers);
        if (embedResult.isErr()) {
            log.error(`Embedding setup: ${embedResult.error.message}`);
            process.exitCode = 1;
            return;
        }
    }

    // Two runtime policies, keyed on whether the runtime was ANSWERED:
    //   - Answered (`--runtime` / the file's `runtime`): a hard gate. The named runtime is probed ALONE
    //     and never switched away from — an answer is provisioning intent, and silently falling back
    //     would let one fleet member provision a stack on a different engine than its siblings.
    //   - Unanswered: setup's own preference-then-fallback detection — the selected runtime first, then
    //     the rest in registry order ("Docker configured but stopped, Podman running" self-heals here
    //     instead of erroring). Outside setup an explicit selection is a hard gate (see ensureRuntime);
    //     this deliberate re-provisioning entry point is the ONE place a dead selection may be moved off.
    const runtimeAnswer = answerOf(answers.runtime);
    const selected = selectedRuntime();
    const candidates = selected ? [selected, ...runtimeIds.filter((id) => id !== selected.id).map((id) => runtimes[id])] : runtimeIds.map((id) => runtimes[id]);
    const readyResult = runtimeAnswer.answered
        ? (await ensureReady(runtimes[runtimeAnswer.value])).map(() => runtimes[runtimeAnswer.value])
        : await firstReadyRuntime(candidates);
    if (readyResult.isErr()) {
        console.error(`\n  ${readyResult.error.message}\n`);
        process.exitCode = 1;
        return;
    }
    const rt = readyResult.value;
    // Rootless Docker and userns-remap cannot run the sandbox, thus setup refuses them before it provisions a
    // stack there. Each other failure to read the engine stays with the boot, which fails on it with the same message.
    const executor = await engineExecutor(rt);
    if (executor.isErr()) {
        console.error(`\n  ${executor.error.message}\n`);
        process.exitCode = 1;
        return;
    }
    const detected = executor.value;

    // Read after the answers validate, the answered-embedding gate, and the runtime probes. Each of those
    // sits outside the `try` that writes a checkpoint, so a run that dies in one records nothing.
    //
    // Only the embedding gate can provision before it fails: `--embeddings local` downloads a model and a
    // runtime first. It stays uncovered anyway, because that gate fires only on an ANSWERED mode. An
    // answered mode is a batch run, and a batch run never reaches the offer below, so no run could read
    // the record it wrote.
    //
    // A run that cannot prompt never offers, which is what leaves batch behavior unchanged.
    const failedAt = readSetupState();
    const continueFrom = failedAt !== null && canPrompt ? await offerContinue(failedAt) : null;

    /** True when `step` sits BEFORE the checkpoint the operator chose to continue from. */
    const done = (step: SetupStep): boolean => continueFrom !== null && SETUP_STEPS.indexOf(step) < SETUP_STEPS.indexOf(continueFrom);

    /**
     * Whether `step` may ask its questions. A done step still RUNS, through the same no-prompt path a
     * batch run takes, so the later steps that consume its value see no difference.
     */
    const asks = (step: SetupStep): boolean => canPrompt && !done(step);

    intro("inflexa setup");
    const rootFacts = await inspectDataRoot(dataRoot);
    for (const line of dataRootNotes(dataRoot, rootFacts)) log[line.level](line.text);
    if (detected !== null) for (const line of executorReadout(rt, detected)) log[line.level](line.text);
    if (canPrompt) {
        const moved = await offerLocalDataRoot(dataRoot, rootFacts);
        if (moved.isErr()) {
            log.error(`Could not save the data root: ${moved.error.type}`);
            process.exitCode = 1;
            return;
        }
        // This process resolved its data root at import (lib/env.ts), thus each later step would still write to the old
        // root. The run ends here, and the next run provisions the new root.
        if (moved.value !== null) {
            log.success(`Saved "dataDir": ${moved.value} in ${env.configPath}.`);
            note(
                `If a server or the stack of the old root runs, stop them first. Otherwise the new root cannot start its stack:\n` +
                    `  inflexa server stop\n  INFLEXA_DATA_DIR=${dataRoot.path} inflexa down\n\n` +
                    `Setup moves no data: ${dataRoot.path} keeps each file. Copy what you want to keep, or delete the old folder.`,
                "Data root moved",
            );
            outro("Run `inflexa setup` again to set up the new data root");
            return;
        }
    }
    const advice = browserAdvice(DEFAULT_SESSION_FACTS_OPTS.browser());
    if (advice !== null) {
        log.warn(advice);
        if (canPrompt && (await confirm(`Set "browser": "never" in ${env.configPath}?`))) {
            readConfigForWrite()
                .andThen((config) => writeConfig({ ...config, browser: "never" }))
                .match(
                    () => log.success('Saved "browser": "never". Inflexa launches no browser, and prints each URL to open by hand.'),
                    (e) => log.warn(`Could not save the browser setting: ${e.type}`),
                );
        }
    }

    // The try below leaves through many error returns and one throw. One variable set at the head of each
    // step, plus one write in the `finally`, covers all of them, so a new return needs no new mark.
    let currentStep: SetupStep = "sandbox";

    try {
        // The download consent is the FIRST question of the wizard, by decision:
        // the transfers move multi-GB in the background, thus every second they
        // start earlier is a second the user waits less at the end. The runtime
        // pin must persist first, because the pull child re-reads config for
        // the runtime. The trade, accepted with the order: a batch answer the
        // checks below reject can leave a saved runtime selection and started
        // transfers. Both are idempotent, and the batch resolver validates its
        // answers upfront, thus the window is the interactive flag edge only.
        if (rt.id !== selected?.id) {
            log.info(
                runtimeAnswer.answered
                    ? `Using ${rt.label} as the container runtime (answered; saved to settings).`
                    : selected
                      ? `${selected.label} isn't ready — continuing with ${rt.label} and saving it as the container runtime.`
                      : `Using ${rt.label} as the container runtime (saved to settings).`,
            );
            const writeError = readConfigForWrite()
                .andThen((config) => writeConfig({ ...config, runtime: rt.id }))
                .match(
                    () => null,
                    (e) => e,
                );
            if (writeError) {
                log.error(`Could not save the runtime selection: ${writeError.type}`);
                process.exitCode = 1;
                return;
            }
        }

        // --- the three transfers ---
        // Started at the START of setup, detached: the runtime image, the
        // provisioner image, and the catalog. The user continues through the
        // rest of the setup while the bytes move, and setup exits without a
        // wait on them. The `--sandbox` answer is the ONE consent for all
        // three, and nothing downloads without it.
        await runTransfersSetup(answers.sandbox, asks("sandbox"));

        // The connection mode is the ONE question whose batch default the resolver applies early and
        // whose interactive default it deliberately does NOT — applying it would pre-empt the wizard's
        // first prompt. So an unresolved mode here means exactly "an interactive run still has to ask".
        currentStep = "connection";
        const mode = await chooseConnectionMode(connectionMode, asks("connection"));

        // `--provider` wears the vocabulary of the connection mode, so its check can only run
        // once the mode is known — under batch that is upfront in the resolver, on an interactive run it
        // is here, immediately after the prompt. The runtime pin and the transfers run ABOVE this check,
        // because the download-first decision outranks the fail-before-mutate purity here — the accepted
        // trade is stated at the head of the try.
        const providerCheck = checkProviderAnswer(answers.connection?.provider, mode);
        if (providerCheck.isErr()) {
            console.error(`\n  ${providerCheck.error.message}\n`);
            process.exitCode = 1;
            return;
        }
        const provider = providerCheck.value;

        // The other half of the stranded-answer rule the `--no-postgres` guard above states: a step
        // switched OFF consumes no answers. `provider` is non-undefined only in cliproxy mode — direct
        // mode records the slug on the connection, which `--no-auth` does not touch — so this is exactly
        // the interactive `--no-auth --provider <kind>` case. It cannot be checked beside the postgres
        // guard because the mode is not known there, and batch cliproxy never reaches it: the resolver
        // already rejects a provider answer whose sign-in cannot run unattended.
        if (!options.auth && provider !== undefined) {
            console.error(
                "\n  --no-auth skips the sign-in step that would consume `--provider` / `connection.provider`.\n" + "  Drop the answer, or drop --no-auth.\n",
            );
            process.exitCode = 1;
            return;
        }

        currentStep = "auth";
        // Skipped as a UNIT: both halves persist their result to config, and the direct half has no silent
        // path — `collectDirectConnection` can only prompt — so a partial skip would ask for the endpoint,
        // the credential, and the model a second time.
        if (done("auth")) {
            log.info(`Keeping the ${mode} model connection that the last run saved.`);
        } else if (mode === "cliproxy") {
            // --- proxy config ---
            const writeResult = await writeProxyConfig();
            if (writeResult.isErr()) {
                // Known filesystem-state faults (e.g. a directory manufactured at the config path) get a
                // specific diagnosis + remediation here, before the outer catch — which stays a backstop
                // for genuinely unknown throws only.
                log.error(formatInfraStateError(writeResult.error));
                process.exitCode = 1;
                return;
            }
            const proxyConfigOutcome = writeResult.value;
            if (proxyConfigOutcome.created) {
                log.success(`Wrote proxy config at ${env.cliproxyConfigPath}`);
                note(proxyConfigOutcome.apiKey, "Client API key (use this to call the proxy)");
            } else {
                log.info(`Proxy config exists at ${env.cliproxyConfigPath}`);
            }

            // --- provider auth ---
            // authenticate() records the connection provider fact on a successful login (see
            // recordCliproxyProvider), so the cliproxy path always leaves `models.connection` naming
            // the authenticated vendor.
            //
            // `--no-auth` turns the step off, and with it everything this block SAYS about signing in:
            // guidance for a step the operator explicitly disabled is noise, and under `--yes --no-auth`
            // there is no one at the terminal to act on it anyway (spec: `--no-auth` suppresses the
            // sign-in notice). The stack is still fully provisioned — only the narration is dropped.
            if (options.auth) {
                if (batch) {
                    // Batch cliproxy is PRE-STAGING: provider OAuth needs a human in a
                    // browser, and a credential cannot be pre-seeded across a fleet (two proxies
                    // refreshing one rotating refresh token corrupt it). So the login is the one step
                    // batch mode leaves undone — everything else is provisioned — and a missing
                    // credential is a NOTICE, not a failure. An error exit here would make the legitimate
                    // pre-staging workflow impossible to script, so the run continues through the
                    // remaining steps and finishes at exit 0; automation that wants to assert a
                    // credential exists greps for this notice.
                    if (await isAuthenticated()) {
                        log.info("A provider credential exists. If chats fail to authenticate, re-run with `--provider <name>` to sign in again.");
                    } else {
                        note(
                            "No provider credential is staged on this machine yet, and the sign-in needs a browser.\n" +
                                "The first `inflexa` launch offers the interactive sign-in, and so does `inflexa up`; everything else is provisioned.",
                            "Provider sign-in pending",
                        );
                    }
                } else if (provider === undefined && (await isAuthenticated())) {
                    // "exists", not "authenticated": a dead refresh token is statically invisible
                    // (nothing in the credential file records it), so this branch cannot promise the
                    // credential works — it can only say one is present and name the way to re-login.
                    log.info("A provider credential exists. If chats fail to authenticate, re-run with `--provider <name>` to sign in again.");
                } else {
                    const authed = await authenticate(rt, provider);
                    if (!authed) {
                        log.warn("The provider sign-in did not complete — re-run `inflexa setup` to sign in.");
                    } else {
                        // A proxy left running by an earlier launch keeps serving whatever credentials
                        // it loaded at boot — host writes to the mounted auth dir never reach its file
                        // watcher, and the compose-up below is idempotent — so without a bounce the
                        // sign-in that just completed stays invisible to it and chats keep failing
                        // auth. Only a currently-running container needs this; a stopped or
                        // not-yet-created one reads the auth dir when it next starts. An unanswerable
                        // engine skips the bounce rather than failing a setup that otherwise
                        // succeeded — the launch-gate probe still adjudicates the credential live.
                        const running = (await composeProxyRunning(rt)).unwrapOr(false);
                        if (running) {
                            const restarted = await composeRestartProxy(rt);
                            if (restarted.isErr()) {
                                log.error(
                                    `The sign-in succeeded, but the running proxy could not be restarted to load it: ${restarted.error.message}\n  Restart the stack (\`inflexa down\`, then launch again) before chatting.`,
                                );
                                process.exitCode = 1;
                                return;
                            }
                            log.info("Restarted the proxy so it serves the fresh sign-in.");
                        }
                    }
                }
            }
        } else {
            // --- direct connection ---
            const answered = answers.connection ?? {};
            let direct: DirectConnectionInput;
            // The credential probe's conclusion, when one ran: carries the /models ids and the minted
            // token the model step below reuses (no second mint, no second listing).
            let credentialProbe: CredentialProbeResult | null = null;
            if (batch) {
                // Batch builds the connection STRAIGHT from the answers: no ecosystem-env adoption, no
                // credential-helper read, no prompts. Adoption is an interactive affordance by spec — a
                // provisioned fleet's endpoint facts must be explicit answers, not whatever happened to
                // be exported on one machine, and the env key stays purely a runtime secret.
                if (answered.baseURL === undefined || answered.provider === undefined) {
                    // Unreachable: `resolveSetupAnswers` requires both under batch and fails before any
                    // mutation. Asserted rather than assumed, so a regression there writes no connection.
                    log.error(
                        "Direct-connection setup needs `--base-url` / `connection.baseURL` and `--provider` / `connection.provider` in a non-interactive run.",
                    );
                    process.exitCode = 1;
                    return;
                }
                direct = {
                    provider: answered.provider,
                    baseURL: answered.baseURL,
                    protocol: answered.protocol,
                };
            } else {
                // Detected BEFORE the endpoint prompt (a cheap read-only probe): a credential-helper setup
                // often carries the gateway ENDPOINT too (the settings `env.ANTHROPIC_BASE_URL`, or a
                // key-less shell export), and the endpoint question comes first — so the detection must
                // already be in hand for collectDirectConnection to offer that URL as a pre-fill.
                const detection = detectCredentialHelper();
                direct = await collectDirectConnection(answered, detection);
                // A detected credential-helper setup can supply a refreshing token (a helper command or an
                // env bearer) in place of a static key. Offer it opt-in — the command/scheme need
                // confirmation, and an org-managed helper must never be auto-executed. Only for an
                // anthropic-wire connection: the detection signals (Claude Code's `apiKeyHelper`,
                // `ANTHROPIC_AUTH_TOKEN`) are Anthropic-specific, so minting one to probe against an
                // unrelated openai-compatible endpoint would be a confusing, wrong offer. An ANSWERED
                // source skips the offer entirely — detection exists to propose what an answer already
                // states, and the answer is validated on its own terms below.
                if (answered.auth === undefined && effectiveProtocol(direct) === "anthropic" && credentialHelperDetected(detection)) {
                    const offered = await offerCredentialSource(direct, detection);
                    if (offered !== null) {
                        direct = { ...direct, auth: offered.auth };
                        credentialProbe = offered.probe;
                    }
                }
            }

            // An ANSWERED credential source runs the same probe ladder the interactive offer runs, under
            // the answers contract: it must PASS. There is no save-anyway confirm to fall back on, so an
            // ambiguous answer is exactly as unprovisionable as a definite rejection — and this holds on
            // an interactive run too, because an answer is a declaration, not a prompt to re-ask.
            if (answered.auth !== undefined) {
                const validated = await validateAnsweredCredentialSource(direct, answered.auth, answered.model, validate);
                if (validated.isErr()) {
                    log.error(validated.error.message);
                    process.exitCode = 1;
                    return;
                }
                direct = { ...direct, auth: answered.auth };
                credentialProbe = validated.value;
            }

            // Direct mode has no model auto-resolve: without an explicit id boot fails `model_required`.
            // An ANSWERED id is validated pass-or-fail HERE — ahead of `writeDirectConnection` — because
            // everything the 1-token ping needs (the endpoint, the protocol, and a credential: the probe's
            // minted token or the static env key) is already in hand, so there is no reason for a rejected
            // id to cost the operator a written connection. Validating after the write would strand a
            // connection-without-model on a failed run, booting into exactly the `model_required` state the
            // batch model requirement exists to prevent. The pin lands in the same write as the connection below.
            const modelAnswer = answerOf(answered.model);
            const observerAnswer = answerOf(answered.observerModel);
            for (const answer of [modelAnswer, observerAnswer]) {
                if (!answer.answered) continue;
                const validated = await validateAnsweredDirectModel(direct, answer.value, credentialProbe, validate);
                if (validated.isErr()) {
                    log.error(validated.error.message);
                    process.exitCode = 1;
                    return;
                }
            }

            const replacesStoredKey = configuredStoredKey();
            // The validated model answers land in the same write as their connection, thus a failed write strands none.
            const pin: DirectModelPin | undefined =
                modelAnswer.answered || observerAnswer.answered
                    ? {
                          model: modelAnswer.answered ? modelAnswer.value : undefined,
                          keepPins: !modelAnswer.answered,
                          observer: observerAnswer.answered ? observerAnswer.value : undefined,
                      }
                    : undefined;
            const writeErr = writeDirectConnection(direct, pin).match(
                () => null,
                (e) => e,
            );
            if (writeErr) {
                log.error(`Failed to save the model connection: ${writeErr.type}`);
                process.exitCode = 1;
                return;
            }
            log.success("Saved the direct model connection.");
            // Setup never writes the `stored` kind, thus a key that a client stored has no reader after this write.
            if (replacesStoredKey) await removeStoredModelKey(createCredentialStore());
            if (direct.auth !== undefined) {
                // A configured credential source supersedes the static key entirely: tell the user what is
                // stored (name/command + scheme, never the token).
                note(credentialSourceNote(direct.auth), "Model credential source");
            } else {
                // Tailor the key guidance to what is actually resolvable now: an adopted ecosystem env already
                // carries the key (ANTHROPIC_API_KEY/OPENAI_API_KEY), so tell the user it is being read rather
                // than instruct a redundant re-export. `resolveModelApiKey` reads the env only — nothing is copied.
                const resolvedVar = resolveModelApiKey(direct.provider).unwrapOr(undefined) !== undefined ? providerApiKeyVar(direct.provider) : undefined;
                note(
                    resolvedVar !== undefined && resolvedVar !== MODEL_API_KEY_VAR
                        ? `Using ${resolvedVar} from your environment for the model key.\n` +
                              `Override it any time by exporting ${MODEL_API_KEY_VAR}. The key is read from the environment only — never written to config.\n\n` +
                              `For a short-lived token instead (${ANTHROPIC_AUTH_TOKEN_VAR} bearer, or a credential helper), re-run setup to configure a credential source.\n` +
                              "Bedrock/Vertex are not adopted (no direct signer)."
                        : `Export your provider API key before starting a chat:\n\n  export ${MODEL_API_KEY_VAR}=<your-key>\n` +
                              `  (or the provider-conventional ${providerApiKeyVar(direct.provider)})\n\n` +
                              "The key is read from the environment only — it is never written to config.\n\n" +
                              `For a short-lived token instead (${ANTHROPIC_AUTH_TOKEN_VAR} bearer, or a credential helper), re-run setup to configure a credential source.\n` +
                              "Bedrock/Vertex are not adopted (no direct signer).",
                    "Model API key",
                );
            }

            // An unanswered id on a run that may prompt takes the wizard's collect-and-re-prompt loop, which keeps its
            // own ordering: a prompt can re-ask, so nothing there is stranded by a rejection.
            if (modelAnswer.answered) {
                log.success(`Model "${modelAnswer.value}" set for the chat and sandbox agents.`);
            } else if (canPrompt) {
                await collectDirectModelAtSetup(direct, credentialProbe);
            }
        }

        currentStep = "postgres";
        // --- postgres config ---
        // Postgres is provisioned in BOTH modes; only the compose file's service set differs (the mode
        // drops or keeps the proxy service — see generateComposeFile).
        let pgConn: PostgresConnection;
        if (options.postgres) {
            const resolvedPostgres = await promptPostgresConfig(answers.postgres, asks("postgres"));
            if (resolvedPostgres.isErr()) {
                log.error(
                    `The answered Postgres configuration could not be saved: ${resolvedPostgres.error.type}.\n` +
                        "  The next run would resolve different values than this one provisioned, so nothing was started.",
                );
                process.exitCode = 1;
                return;
            }
            pgConn = resolvedPostgres.value;

            const s = clackSpinner();
            // The spinner text of each step, and the line that ends it.
            const stepText: Record<PostgresStackStep, { start: string; stop: string }> = {
                compose_file: { start: "Generating Docker Compose file", stop: "Compose file ready" },
                images: { start: options.force ? "Pulling images (this may take a moment)" : "Pulling the missing images", stop: "Images ready" },
                containers: { start: "Starting containers", stop: "Containers running" },
                database: { start: "Waiting for Postgres", stop: "Postgres ready with pgvector" },
            };
            // An object, not a `let`: the step callback sets it, and the compiler keeps no narrowing of a `let` that a closure sets.
            const shown: { step: PostgresStackStep | null } = { step: null };
            const stack = await provisionPostgresStack(rt, mode, pgConn, {
                force: options.force,
                start: options.start,
                onStep: (id) => {
                    if (shown.step !== null) s.stop(stepText[shown.step].stop);
                    shown.step = id;
                    s.start(stepText[id].start);
                },
                onPullProgress: () => undefined,
            });
            if (stack.isErr()) {
                s.error(`${stepText[stack.error.step].start} failed`);
                log.error(stack.error.message);
                process.exitCode = 1;
                return;
            }
            if (shown.step !== null) s.stop(stepText[shown.step].stop);
        } else {
            pgConn = resolvePostgresConfig();
        }

        currentStep = "model";
        // --- default chat model ---
        // Cliproxy only, and only after the compose step above started the proxy, so the live `/models`
        // list and the accessibility sweep can answer. Nothing here WAITS on the proxy's port bind (the
        // readiness wait above is Postgres's own) — a proxy still binding just makes the step skip
        // gracefully, which is fine because it is optional and must never fail setup. An ANSWERED model
        // is a pin (no select); an unanswered one offers a preselected Auto default plus the account's
        // accessible models, and under batch accepts Auto.
        const cliproxyModel = await runDefaultModelSetup(mode, answers.connection?.model, !asks("model"), validate);
        if (cliproxyModel.isErr()) {
            log.error(cliproxyModel.error.message);
            process.exitCode = 1;
            return;
        }
        // A pin never reaches the observer, thus its answer is a write of its own. A direct connection wrote it with the connection.
        const observerModel = answers.connection?.observerModel;
        if (mode === "cliproxy" && observerModel !== undefined) {
            const pinned = await pinCliproxyObserver(observerModel, validate);
            if (pinned.isErr()) {
                log.error(pinned.error.message);
                process.exitCode = 1;
                return;
            }
        }
        const observerRuns = savedModelChoice(resolveModelConnection(), resolveHarnessConfig().model, "observer");
        if (observerRuns !== undefined) {
            log.info(`The observer writes the observation log of a long chat with ${observerRuns ?? "the model that the proxy elects for the chat"}.`);
        }

        currentStep = "resources";
        // --- analysis resource allowance ---
        // Collects the machine budget for the harness's resource policy — the
        // total share of this host analyses may use; per-step ceilings are
        // derived from it, and enforcement is the harness's contract. An answered
        // share persists the machine-relative absolutes without the prompt; a run
        // that can neither ask nor read an answer skips entirely — the resolved
        // default (half the detected machine) applies unpersisted.
        const resourceAllowance = await promptResourceConfig(rt, answers.resources?.sharePct, asks("resources"));
        if (resourceAllowance.isErr()) {
            log.error(
                `The answered resource allowance could not be saved: ${resourceAllowance.error.type}.\n` +
                    "  Analyses would run against a different budget than the one declared.",
            );
            process.exitCode = 1;
            return;
        }

        currentStep = "embeddings";
        // --- embeddings ---
        // The spec-bound position for the INTERACTIVE embedding question — after auth
        // + postgres, before "Setup complete". The clack select offers
        // local / api-key / off; a run that cannot prompt skips it. An ANSWERED mode
        // is instead configured ahead of the runtime gate (local embeddings need no
        // container runtime), so only the unanswered flow reaches this call — the
        // guard is what keeps the answered step from running a second time here.
        // See modules/embedding/setup.ts.
        if (!embeddingModeAnswered) {
            const { runEmbeddingSetup } = await import("../embedding/setup.ts");
            const embedResult = await runEmbeddingSetup(asks("embeddings"), embeddingAnswers);
            if (embedResult.isErr()) {
                log.error(`Embedding setup: ${embedResult.error.message}`);
                process.exitCode = 1;
                return;
            }
        }

        // A failed delete leaves a stale record, whose only cost is one offer to continue on the next run.
        clearSetupState().match(
            () => undefined,
            () => log.warn(`Could not clear the setup checkpoint at ${env.setupStatePath}. The next run may offer to continue from a finished step.`),
        );

        // Re-read rather than tracking "did THIS run configure embeddings": the closing hint is about the
        // MACHINE's state, and a backend left by the interactive picker above — or by an earlier run, which
        // is what makes the embedding step return early without asking — leaves "go pick a backend" exactly
        // as wrong as an answered mode would.
        printNextSteps(options, pgConn, mode, readConfig().embedding.mode);
        outro("Setup complete");
    } catch (error) {
        log.error(`Setup failed unexpectedly: ${describeCause(error)}`);
        process.exitCode = 1;
    } finally {
        if (process.exitCode === 1) {
            writeSetupState(currentStep).match(
                () => log.info(`Re-run \`inflexa setup\` to continue from the "${currentStep}" step.`),
                () => log.warn("Could not record the setup checkpoint, so the next run asks every question again."),
            );
        }
    }
}

/**
 * Start the three detached transfers as part of `inflexa setup`: the runtime
 * image, the provisioner image, and the catalog.
 *
 * The `--sandbox` answer is the ONE consent for the three, and no size
 * confirmation follows it — the answer names a multi-GB download in as many
 * words. The four branches:
 *   - A live transfer already runs: report it, and open no second consent — a
 *     second setup never blocks on a transfer.
 *   - Answered `true`: start the three children and continue at once.
 *   - Answered `false`, or a prompted decline: write the `declined` state, thus
 *     the app asks nothing at open and only a deliberate command retries.
 *   - Unanswered under batch: skip with the pull-later hint — a headless run
 *     must never silently pull gigabytes.
 * Every branch is non-fatal: the downloads are an offer here, not a
 * prerequisite, and the sandbox gate of the TUI names what is missing.
 */
async function runTransfersSetup(answered: SetupAnswers["sandbox"], canPrompt: boolean): Promise<void> {
    const { readTransferReports, startImageTransfer } = await import("../libs/transfers.ts");
    const { TRANSFER_KINDS } = await import("../../types/store.ts");
    const { inspectStoreContent, startCatalogTransfer } = await import("../libs/store_download.ts");
    const { settleTransfer } = await import("../../db/primary_mutation.ts");
    const { migrateRetiredSandboxImageOverride } = await import("../libs/pull.ts");

    // The migration comes before the transfers, because the transfers pull the
    // configured image — a kept retired override would pull the baked image
    // and derive a provisioner reference that no registry holds. The engine
    // stays untouched here: setup reaches it only through its probe seams,
    // and the retired-image removal hint lives on `sandbox status`, where a
    // live engine scan belongs.
    const migrated = migrateRetiredSandboxImageOverride();
    if (migrated !== null) {
        note(`The config named the retired image ${migrated}.\nThe override is removed, and the default sandbox-base pair serves.`, "Images");
    }

    // A second setup during a live transfer reports the run and opens no
    // second consent, and it never waits.
    const live = readTransferReports().filter((report) => report.live);
    if (live.length > 0) {
        note(`${live.length} transfer(s) are already running.\nRun \`inflexa sandbox status\` to watch them.`, "Downloads");
        return;
    }

    const answer = answerOf(answered);
    let consent: boolean;
    if (answer.answered) {
        consent = answer.value;
    } else if (!canPrompt) {
        note(
            "Skipping the downloads — no `--sandbox` answer was given.\nRun `inflexa sandbox pull` and `inflexa store download` to install them later.",
            "Downloads",
        );
        return;
    } else {
        consent = await confirm("Download the sandbox images and the package catalog now? (multi-GB, runs in the background)");
    }

    if (!consent) {
        // A decline records a refused offer, and an installed kind got no
        // offer. A `declined` over an installed store also never clears: the
        // retry answers `up_to_date` and writes no row.
        const installed = new Set(
            readTransferReports()
                .filter((report) => report.state === "installed")
                .map((report) => report.kind),
        );
        if ((await inspectStoreContent(env.packageStoreDir)) === "installed") installed.add("catalog");
        for (const kind of TRANSFER_KINDS) {
            if (!installed.has(kind)) settleTransfer(kind, { state: "declined", message: null }).unwrapOr(undefined);
        }
        log.info("Downloads declined. Run `inflexa sandbox pull` and `inflexa store download` later.");
        return;
    }

    let started = 0;
    for (const kind of ["runtime_image", "provisioner_image"] as const) {
        startImageTransfer(kind).match(
            () => {
                started += 1;
            },
            (error) => log.warn(error.message),
        );
    }
    (await startCatalogTransfer({ storeRoot: env.packageStoreDir, update: false })).match(
        (outcome) => {
            if (outcome.type === "started" || outcome.type === "already_running") started += 1;
            else log.info("The package store is already installed. Nothing to transfer.");
        },
        (error) => log.warn(`The catalog transfer did not start: ${error.message}`),
    );
    if (started > 0) log.success(`${started} transfer(s) started in the background. Run \`inflexa sandbox status\` to watch them.`);
}

// --- default-model selection (setup) ---------------------------------------
//
// After the CLIProxy login, interactive setup offers a default chat model: a preselected Auto row
// (labeled with the currently elected id) followed by the account's accessible models. Auto saves
// `null` for each agent with no choice — the default stays adaptive, and each launch elects the newest served
// model. An explicit pick pins BOTH user-facing agents (per-agent divergence stays a
// picker power feature). Every id is discovered live from the proxy — none is ever hardcoded — so when
// the proxy is down or not yet answering (nothing to offer), the interactive step falls back to free-text
// manual entry with Auto (blank) as the default, letting the user pin an id the listing can't enumerate;
// a non-TTY still skips. The step stays optional in EVERY sense — blank keeps Auto, and so does declining
// the prompt outright (`promptTextOptional`, not the aborting `promptText`) — so an optional convenience
// appended to a setup whose real work has already succeeded never adds a new way for it to fail.

/**
 * How many accessibility checks the setup sweep runs at once. Small and fixed: it overlaps the
 * round-trips without firing the whole list at the upstream simultaneously (the design's bounded-sweep
 * requirement). No dependency — a hand-rolled worker pool over the ranked list.
 */
const SETUP_SWEEP_CONCURRENCY = 4;

/**
 * Filter a ranked id list to the ones the account can serve. ONLY a definite `not_found` hides a model;
 * an `inconclusive` check keeps it listed (the check failed, not the model) — the spec's "hide only
 * definitely inaccessible models". The fixed-size worker pool writes each verdict at its id's index, so
 * the surviving ids are read back in the original rank order.
 */
async function sweepAccessibleModels(check: (modelId: string) => Promise<ModelAccess>, ranked: string[]): Promise<string[]> {
    const verdicts = new Array<ModelAccess>(ranked.length);
    // One iterator that the workers share: each pull gives a model id to one worker only.
    const queue = ranked.entries();
    async function worker(): Promise<void> {
        for (const [i, modelId] of queue) {
            verdicts[i] = await check(modelId);
        }
    }
    await Promise.all(Array.from({ length: Math.min(SETUP_SWEEP_CONCURRENCY, ranked.length) }, worker));
    return ranked.filter((_, i) => verdicts[i] !== "not_found");
}

/** The setup select's outcome: accept the adaptive Auto default, or pin a specific id. */
type DefaultModelChoice = { auto: true } | { auto: false; modelId: string };

/**
 * Why the step has no list to offer — the two causes differ in what the user should expect, and in whether a
 * further round-trip can tell them anything:
 * - `listing-unavailable`: the proxy never answered `/models` (down, still starting, or the fetch timed out).
 *   Nothing is known about what the account can serve, and any id may still be right.
 * - `none-servable`: the proxy answered, and every model it listed is definitively inaccessible to this
 *   credential. Auto is known-broken here — the launch election walks the same ranked list — so typing an id
 *   is the only way to end up with a working default.
 */
type NoListReason = "listing-unavailable" | "none-servable";

/**
 * The seams {@link selectDefaultModel} drives, injectable so the TTY gate, the accessibility sweep, and
 * the Auto-vs-pin write policy are unit-testable without clack, a proxy, or a TTY. Production assembly:
 * {@link runDefaultModelSetup}.
 */
type DefaultModelDeps = {
    isInteractive: () => boolean;
    /** The ranked, connection-family candidate ids to sweep; empty (no listing / down proxy) → manual entry. */
    candidates: () => Promise<string[]>;
    /** One model's accessibility check, bounded like every probe round-trip. */
    check: (modelId: string) => Promise<ModelAccess>;
    /** Present Auto (preselected, labeled with `electedId`) atop `models`; returns the user's choice. */
    prompt: (electedId: string, models: string[]) => Promise<DefaultModelChoice>;
    /** Free-text manual id when no list is offerable; `null` = declined (blank, cancelled) → keep Auto. */
    promptManual: (reason: NoListReason) => Promise<string | null>;
    /** Persist the chosen id to BOTH user-facing agents. */
    writeBoth: (modelId: string) => Result<void, ConfigError>;
    /** Persist Auto for each agent with no choice. */
    writeAuto: () => Result<void, ConfigError>;
    warn: (message: string) => void;
};

/**
 * The interactive default-model step. A non-TTY accepts Auto with no prompt. When
 * there is no offerable list — an empty candidate set (a down/unreachable proxy) or a sweep that rules
 * out EVERY candidate — the interactive step offers free-text manual entry with Auto (blank) as the
 * default, so a user can still pin an id the listing can't enumerate instead of being stranded; a
 * committed id is validated with the SAME accessibility check the list uses whenever that check can still
 * decide anything (see {@link NoListReason}), and only a definite `not_found` is rejected (keeping Auto).
 * A non-TTY never reaches this fallback — the `isInteractive`
 * guard returns first. When a list IS offerable, the Auto label is the first accessible candidate in rank
 * order — the SAME id the launch election resolves (both walk the ranked list past `not_found` to the
 * first servable) — read straight from the sweep, so the recommendation and the offered list can never
 * disagree, and so setup makes ONE `/models` pass rather than a separate election round-trip whose
 * per-process cache this setup process (which exits before any chat launch) would only discard. Each end
 * with no pick — Auto, blank, no TTY, a rejected id — saves Auto for each agent with no choice, because the
 * boot of the server waits for a choice. It keeps each saved model: Enter on the first row must not drop the
 * models of a person who runs setup again for a different setting. An explicit pick persists to BOTH agents;
 * a write failure only warns — setup's real work is already done.
 */
export async function selectDefaultModel(deps: DefaultModelDeps): Promise<void> {
    const saved = await saveDefaultModel(deps);
    if (saved.isErr()) deps.warn(`Could not save the model selection: ${saved.error.type}`);
}

/** The prompts of {@link selectDefaultModel}, and the one write that each end of them does. */
async function saveDefaultModel(deps: DefaultModelDeps): Promise<Result<void, ConfigError>> {
    if (!deps.isInteractive()) return deps.writeAuto();
    const ranked = await deps.candidates();
    const models = ranked.length === 0 ? [] : await sweepAccessibleModels(deps.check, ranked);
    const [electedId] = models;
    if (electedId === undefined) {
        // No offerable list. Rather than silently skip (stranding a user who wants to pin an id the listing
        // can't enumerate), offer free-text manual entry with Auto (blank) as the default. The step stays
        // optional: declining accepts Auto, so this never becomes a new way for setup to fail.
        const reason: NoListReason = ranked.length === 0 ? "listing-unavailable" : "none-servable";
        const entered = await deps.promptManual(reason);
        if (entered === null) return deps.writeAuto();
        // Validate with the SAME accessibility check the list uses — but only when the proxy demonstrably
        // ANSWERS. A listing that never came back means this check would spend its whole timeout to reach
        // `inconclusive`, which persists anyway: the user would pay a silent round-trip for a verdict that
        // cannot change the outcome. Trust the typed id there, exactly as `inconclusive` is trusted.
        if (reason === "none-servable" && (await deps.check(entered)) === "not_found") {
            deps.warn(`The account cannot serve "${entered}" — keeping Auto.`);
            return deps.writeAuto();
        }
        return deps.writeBoth(entered);
    }
    const choice = await deps.prompt(electedId, models);
    if (choice.auto) return deps.writeAuto();
    return deps.writeBoth(choice.modelId);
}

/** The Auto row's sentinel value — a non-id token so it can never collide with a real model id. */
const AUTO_MODEL_SENTINEL = "__auto__";

/**
 * Production assembly of {@link selectDefaultModel} for the cliproxy setup path. Every model id is
 * discovered live from the raw `/models` list ({@link listModelCandidates}), ranked and filtered to the
 * connection family (in practice the rank already yields the winning family's pool); the sweep then both
 * offers and recommends from it. A missing proxy key accepts Auto with no prompt (nothing can be checked without
 * a credential), while an unreachable/hung proxy yields no candidates (the bounded fetch throws → `[]`) and
 * so lands on manual entry — a down proxy never fails OR wedges setup either way. Cliproxy only — a direct
 * connection has no owned proxy to elect against.
 *
 * The two prompts differ deliberately in what a cancel means. The select matches the surrounding setup
 * prompts, where a cancel aborts the command; the manual-entry prompt cannot, because it is reached only
 * when something has ALREADY gone wrong (no listing, or nothing servable) and its whole purpose is to keep
 * that from stopping anyone — so declining there keeps Auto and setup finishes.
 */
async function runDefaultModelSetup(
    mode: ConnectionMode,
    answeredModel: string | undefined,
    batch: boolean,
    validate: boolean,
): Promise<Result<void, ProxyError>> {
    if (mode !== "cliproxy") return ok(undefined);
    // A missing/unreadable client key means nothing can be asked of the proxy; every branch below
    // degrades rather than failing, so the read is folded to `null` here instead of short-circuiting.
    const apiKey = (await readApiKey()).match(
        (value) => value,
        () => null,
    );
    // An ANSWERED model is a PIN, not a selection: it persists to the chat and sandbox roles with no prompt, in either
    // resolution mode (an answer skips its question even on a TTY).
    if (answeredModel !== undefined) return pinCliproxyModel(answeredModel, apiKey, validate);
    // Batch with no model answer accepts Auto, and no listing is even fetched: the boot elects the model.
    if (batch) return saveAutoChoices().mapErr((e) => new ProxyError(`Could not save the model selection: ${e.type}`));
    if (apiKey === null) {
        saveAutoChoices().match(
            () => undefined,
            (e) => log.warn(`Could not save the model selection: ${e.type}`),
        );
        return ok(undefined);
    }
    const provider = resolveModelConnection().provider;
    await selectDefaultModel({
        isInteractive: stdinIsTTY,
        // Bounded like every probe round-trip: this runs right after compose-up WITHOUT waiting on the
        // proxy's port bind, so a proxy that accepts the connection then never answers must not hang
        // setup — the timeout throws, which the Result maps to `[]` (skip), the same as a refused proxy.
        candidates: async () =>
            (await listModelCandidates(apiKey, AbortSignal.timeout(PROBE_TIMEOUT_MS))).match(
                (list) => rankModelCandidates(list).filter((id) => modelMatchesProvider(provider, id)),
                () => [],
            ),
        check: (modelId) => checkModelAccess(apiKey, modelId, AbortSignal.timeout(PROBE_TIMEOUT_MS)),
        prompt: async (electedId, models) => {
            const chosen = await select("Default chat model", [
                { value: AUTO_MODEL_SENTINEL, label: `Auto — recommended: ${electedId}` },
                ...models.map((id) => ({ value: id, label: id })),
            ]);
            return chosen === AUTO_MODEL_SENTINEL ? { auto: true } : { auto: false, modelId: chosen };
        },
        promptManual: async (reason) => {
            // Say WHY there is no list before asking for a free-text id: an unexplained prompt at the tail of
            // setup reads as a step the user is failing, and the two causes call for different judgement —
            // a proxy that never answered may still serve anything, while a listing whose every model is
            // inaccessible means Auto resolves to nothing and typing an id is the only way out.
            log.warn(
                reason === "listing-unavailable"
                    ? "The proxy did not answer its model listing — it may still be starting."
                    : "Your account cannot serve any model the proxy lists, so Auto has nothing to elect.",
            );
            return await promptTextOptional("Default chat model (leave blank for Auto)");
        },
        writeBoth: writeBothAgents,
        writeAuto: saveAutoChoices,
        warn: (message) => log.warn(message),
    });
    return ok(undefined);
}

/** Save Auto for each agent with no choice. Each saved model stays. */
export function saveAutoChoices(): Result<void, ConfigError> {
    let saved: Result<void, ConfigError> = ok(undefined);
    for (const agent of agentsWithNoChoice(resolveModelConnection(), resolveHarnessConfig().model)) {
        saved = saved.andThen(() => writeAgentModel(agent, null));
    }
    return saved;
}

/** Persist a model id to each pinned role — the one write shape every explicit pick shares. The observer keeps its own model. */
function writeBothAgents(modelId: string): Result<void, ConfigError> {
    return PINNED_AGENT_NAMES.reduce<Result<void, ConfigError>>((written, agent) => written.andThen(() => writeAgentModel(agent, modelId)), ok(undefined));
}

/**
 * Persist an ANSWERED cliproxy model to the chat and sandbox roles, accessibility-checked the way the interactive
 * election checks its list — via the unbilled `count_tokens` route, bounded like every probe round-trip.
 *
 * The check is OPPORTUNISTIC, and deliberately asymmetric to the direct-endpoint validation:
 * only a definite `not_found` fails the run. `served` obviously proceeds, and so does `inconclusive` —
 * a pre-staged proxy has NO provider credential loaded and no client key to ask with, so its check is
 * inconclusive by construction, and failing on that would make the whole legitimate pre-staging workflow
 * impossible. `--no-validate` skips the check entirely: it is a network probe, and that flag
 * is the air-gapped escape for all of them.
 *
 * This is the ONE answer whose rejection lands after the machine has been mutated, and it is unavoidable:
 * the question "does this account serve that model" can only be put to a RUNNING proxy, so the check
 * cannot join the fail-before-mutate gate that gets every other answer adjudicated ahead of the first
 * container command — not even the direct path's sibling probe, which needs only the answered endpoint
 * and a credential and therefore runs BEFORE its connection write ({@link validateAnsweredDirectModel}).
 * The bound on that gate is therefore the answer SET, not the network probes — setup is idempotent, so
 * the remedy for a rejected id is a corrected re-run, not a teardown.
 *
 * A failed WRITE fails the run rather than warning (as the interactive picker does): an answer that did
 * not land leaves the client pinned to something other than what the fleet declared, which automation
 * cannot see.
 */
async function pinCliproxyModel(model: string, apiKey: string | null, validate: boolean): Promise<Result<void, ProxyError>> {
    if (validate && apiKey !== null && (await checkModelAccess(apiKey, model, AbortSignal.timeout(PROBE_TIMEOUT_MS))) === "not_found") {
        return err(notServed(model, "`--model` / `connection.model`", "the adaptive default"));
    }
    return writeBothAgents(model)
        .map(() => {
            log.success(`Model "${model}" set for the chat and sandbox agents.`);
        })
        .mapErr((e) => new ProxyError(`Could not save the model selection: ${e.type}.`));
}

/** The answer of a cliproxy observer: a pin after the same check as {@link pinCliproxyModel}. */
async function pinCliproxyObserver(model: string, validate: boolean): Promise<Result<void, ProxyError>> {
    const apiKey = (await readApiKey()).match(
        (value) => value,
        () => null,
    );
    if (validate && apiKey !== null && (await checkModelAccess(apiKey, model, AbortSignal.timeout(PROBE_TIMEOUT_MS))) === "not_found") {
        return err(notServed(model, "`--observer-model` / `connection.observerModel`", "the default of the observer"));
    }
    return writeAgentModel("observer", model).mapErr((e) => new ProxyError(`Could not save the observer model: ${e.type}.`));
}

function notServed(model: string, answer: string, fallback: string): ProxyError {
    return new ProxyError(
        `The authenticated account does not serve the model "${model}".\n  Answer ${answer} with an id the account serves, or drop it to keep ${fallback}.`,
    );
}

/**
 * The persist-only-explicit filter: keep ONLY the prompted fields that differ from their default (host
 * {@link LOOPBACK_HOST}, database/user/password constants, port = any {@link isReservedPostgresPort reserved
 * default}), building the block FRESH from `conn` — never spread over the previous config block.
 *
 * WHY rebuild-fresh: `config.json` is shared by BOTH build channels, so persisting a value the user merely
 * ACCEPTED freezes it and overrides the OTHER channel's sibling default — re-creating exactly the port
 * collision the channel-aware defaults remove. Filtering to explicit differences means an accepted default
 * is written as nothing; and because the block is rebuilt from scratch each run (not merged over the old
 * one), a setup re-run that re-accepts the prompt is what HEALS a default an earlier run froze — the stale
 * `postgres.port` simply isn't carried forward. An all-defaults result is an empty object, so the caller
 * drops the `postgres` key entirely.
 *
 * WHY the port test is `isReservedPostgresPort`, not "equals THIS channel's default": the default of each
 * channel and the former production default 8432 are reserved, so a value equal to ANY is dropped regardless
 * of which channel runs setup. Dropping only the running channel's default would let setup on one channel
 * re-persist the other channel's default as if it were a real choice — the exact freeze this filter exists to
 * prevent. Reserved-ness is a fixed list, so no default-port parameter is threaded here.
 *
 * A port that equals `INFLEXA_POSTGRES_PORT` is dropped too: the variable already wins at each resolve, and a copy in
 * the file would move the stack of this config home when the variable is unset later. This is the one `env` read here.
 *
 * Trade-off accepted: a user who explicitly TYPES a reserved value loses the pin — a
 * no-op on their own channel (it resolves to that default anyway), and never a value we'd let the other
 * channel adopt, since that is the collision case.
 */
export function explicitPostgresFields(conn: PostgresConnection): Partial<PostgresConnection> {
    const explicit: Partial<PostgresConnection> = {};
    if (postgresHostOf(conn.host) !== LOOPBACK_HOST) explicit.host = conn.host;
    if (!isReservedPostgresPort(conn.port) && !(env.postgresPortFromEnv && conn.port === env.postgresPort)) explicit.port = conn.port;
    if (conn.database !== DEFAULT_DATABASE) explicit.database = conn.database;
    if (conn.user !== DEFAULT_USER) explicit.user = conn.user;
    if (conn.password !== DEFAULT_PASSWORD) explicit.password = conn.password;
    return explicit;
}

/** The fields of an answer block that hold a value. A block carries each field, an unanswered one as `undefined`, which the type of `Object.entries` hides. */
function answeredFields(block: Readonly<Record<string, unknown>> | undefined): [string, unknown][] {
    return Object.entries(block ?? {}).filter(([, value]) => value !== undefined);
}

/**
 * Resolve the Postgres connection for this run: every field is either ANSWERED (skipping its prompt,
 * exactly as a typed value would), prompted via @clack/prompts, or left at the current resolution.
 *
 * A run that can neither prompt nor read a single answer returns the current resolution UNTOUCHED and
 * persists nothing — batch's documented default, and today's non-TTY behavior. As soon as one field is
 * answered the persist path runs, because an answer IS an explicit choice; the persist-only-explicit
 * contract then decides what survives, so an answer equal to its default still writes nothing and the
 * run converges to the same config as an unanswered one.
 *
 * Persists ONLY explicit choices (see {@link explicitPostgresFields}): a value equal to its
 * channel-aware default writes nothing, and an all-defaults run removes the `postgres` block entirely so
 * each channel keeps resolving its own defaults. The returned connection is the full resolution used to
 * generate THIS run's compose file, independent of what was persisted.
 *
 * A failed WRITE is fatal once any field was ANSWERED, and a warning otherwise. The asymmetry is the same
 * one the answered direct model draws: an answer that did not land leaves the client holding
 * something other than what was declared, with nothing in a scripted run to read the warning — while an
 * unanswered run's values are the prompted or already-resolved defaults, which this run's compose file
 * uses either way, so aborting would cost a working provision to report nothing new.
 */
async function promptPostgresConfig(answered: SetupAnswers["postgres"], canPrompt: boolean): Promise<Result<PostgresConnection, ConfigError>> {
    const existing = resolvePostgresConfig();
    const anyAnswered = answeredFields(answered).length > 0;

    if (!canPrompt && !anyAnswered) return ok(existing);

    if (canPrompt) log.message("Configure Postgres (press Enter to accept defaults)");

    const ask = async (label: string, current: string, validateInput?: (v: string) => string | undefined): Promise<string> =>
        canPrompt ? promptText(label, { defaultValue: current, placeholder: current, validate: validateInput }).catch(() => current) : current;

    const user = answered?.user ?? (await ask("Username", existing.user));
    const password = answered?.password ?? (await ask("Password", existing.password));
    const portStr =
        answered?.port !== undefined
            ? String(answered.port)
            : await ask("Port", String(existing.port), (v) => {
                  if (v.trim() === "") return undefined;
                  const n = Number(v.trim());
                  if (!Number.isInteger(n) || n <= 0 || n > 65535) return "Must be a valid port number (1-65535).";
                  return undefined;
              });

    const port = Number(portStr) || existing.port;

    // A reserved port that is NOT this channel's own default is the other channel's default or a former default
    // (pressing Enter on the placeholder yields THIS channel's default, which resolves silently). The spec
    // says a prompted value is used in THIS run's generated compose file regardless of what is persisted, so
    // we honor it here — but explicitPostgresFields never persists a reserved port, so the next run resolves
    // back to this channel's default. Warn about the non-persistence rather than rejecting a valid this-run
    // choice, which would contradict the spec.
    if (isReservedPostgresPort(port) && port !== env.postgresPort) {
        log.warn(
            `Port ${port} is a reserved default port (${reservedPostgresPorts.join(", ")}). It will be used for this run's generated compose file, but is never persisted — the next run resolves back to this channel's default (${env.postgresPort}).`,
        );
    }

    // Host and database have no prompt — the wizard never asked for them, and adding two questions to
    // the interactive flow is not this change's business — but they ARE answerable, so an answer must
    // land here. Falling back to the current resolution keeps the no-answer path byte-identical.
    const conn: PostgresConnection = {
        host: postgresHostOf(answered?.host ?? existing.host),
        port,
        database: answered?.database ?? existing.database,
        user,
        password,
    };

    const read = readConfigForWrite();
    if (read.isErr()) return err(read.error);
    const config = read.value;
    // Rebuild the persisted block fresh from the prompt, keeping only explicit choices. An empty result
    // (all defaults) writes `postgres: undefined`, which JSON.stringify drops — healing a frozen default on
    // whichever channel runs setup, since a reserved port is never carried forward.
    const explicit = explicitPostgresFields(conn);
    const postgres = Object.keys(explicit).length === 0 ? undefined : explicit;
    const persisted = writeConfig({ ...config, postgres });
    if (persisted.isErr()) {
        if (anyAnswered) return err(persisted.error);
        log.warn(`Failed to save postgres config: ${persisted.error.type}`);
    }

    return ok(conn);
}

/**
 * Resolve the machine allowance — the total share of this host analyses may use —
 * and persist it as absolute values under `harness.resourceLimits.budget`.
 * One question: everything else about resource limits (per-step ceilings,
 * ephemeral sizing) is derived from the allowance or expert config, not setup
 * material. Enter keeps the currently-resolved budget (half the machine on a
 * fresh config), each figure cut to the engine, so re-running setup never takes
 * memory or cores from a budget that still fits.
 *
 * The share is a share of the host cut to the engine, less {@link ENGINE_MEMORY_RESERVE_GB} for the services: the
 * same ceiling the boot clamps the budget to. A budget above it would persist a figure that no analysis can get, and
 * a share of the host offered on a small Docker Desktop VM or podman machine is exactly that. When the engine is
 * smaller than the host, setup names it and the way to make it larger, because that is the one fix setup cannot do.
 *
 * An ANSWERED share (`--resource-share` / `resources.sharePct`) skips the prompt and takes exactly the
 * same arithmetic and spread-preserving write the prompt does — the percentage is what travels across a
 * heterogeneous fleet, and the ABSOLUTE budget it resolves to on THIS machine is what is persisted. A
 * run that can neither ask nor read an answer skips entirely: the same resolved defaults apply at run
 * time without a config entry.
 *
 * A failed WRITE is fatal for an ANSWERED share and a warning for a prompted one, on the same reasoning
 * {@link promptPostgresConfig} states: a declared allowance that did not land is invisible to the script
 * that declared it, while a prompted one falls back to the resolved default it was already showing.
 */
async function promptResourceConfig(rt: ContainerRuntime, answeredSharePct: number | undefined, canPrompt: boolean): Promise<Result<void, ConfigError>> {
    const share = answerOf(answeredSharePct);
    if (!share.answered && !canPrompt) return ok(undefined);

    const host = detectedMachine();
    const capacity = await engineCapacity(rt);
    const ceiling = capacity === undefined ? undefined : engineBudgetCeiling(capacity);
    const machine = ceiling === undefined ? host : { cpu: Math.min(host.cpu, ceiling.cpu), memoryGb: Math.min(host.memoryGb, ceiling.memoryGb) };
    const current = resolveHarnessConfig().resourcePolicy.budget;
    // One share cannot carry a budget whose CPU share and memory share differ, thus Enter keeps the budget itself,
    // each figure cut to the engine. The share on offer is only the CPU share of that budget.
    const kept = { cpu: Math.min(current.cpu, machine.cpu), memoryGb: Math.min(current.memoryGb, machine.memoryGb) };
    const currentPct = Math.min(100, Math.max(1, Math.round((kept.cpu / machine.cpu) * 100)));
    // "Configure …" is an instruction to someone about to be asked something. A batch run reaches this
    // line only with the share already ANSWERED, so it states the detected machine instead — the same
    // fact, phrased for a transcript nobody is going to type into.
    log.message(
        canPrompt
            ? `Configure the analysis resource allowance — detected ${host.cpu} cores / ${host.memoryGb} GB`
            : `Analysis resource allowance — detected ${host.cpu} cores / ${host.memoryGb} GB`,
    );
    const smallerVm = capacity !== undefined && (capacity.cpu < host.cpu || capacity.memoryGb < host.memoryGb);
    if (smallerVm) note(engineVmNote(rt, capacity, machine), "Analyses run in a smaller VM");

    if (!share.answered && (kept.cpu < current.cpu || kept.memoryGb < current.memoryGb)) {
        log.warn(
            `The allowance of ${current.cpu} cores / ${current.memoryGb} GB does not fit ${smallerVm ? "the VM" : "this machine"}. Enter keeps ${kept.cpu} cores / ${kept.memoryGb} GB.`,
        );
    }

    const sharePct = (v: string): string | undefined => {
        if (v.trim() === "") return undefined;
        const n = Number(v.trim());
        if (isNaN(n) || n <= 0 || n > 100) return "Must be a percentage between 1 and 100.";
        return undefined;
    };
    const answer = share.answered
        ? String(share.value)
        : await promptText(
              `Max share of ${smallerVm ? "the VM" : "this machine"} analyses may use in total (%) — Enter keeps ${kept.cpu} cores / ${kept.memoryGb} GB`,
              {
                  defaultValue: String(currentPct),
                  placeholder: String(currentPct),
                  validate: sharePct,
              },
          ).catch(() => String(currentPct));
    const parsed = Number(answer);
    const budget =
        !share.answered && (answer.trim() === String(currentPct) || !(parsed > 0 && parsed <= 100))
            ? kept
            : {
                  cpu: Math.max(1, Math.floor((machine.cpu * parsed) / 100)),
                  memoryGb: Math.max(1, Math.floor((machine.memoryGb * parsed) / 100)),
              };
    log.message(`Analyses may use up to ${budget.cpu} cores / ${budget.memoryGb} GB in total`);

    const read = readConfigForWrite();
    if (read.isErr()) return err(read.error);
    const config = read.value;
    // `config.harness` is deliberately `unknown` in lib/config.ts (the harness
    // module owns its validation) — spread it as a plain record so the fields
    // this prompt does not manage (model, per-step overrides, …)
    // survive the rewrite.
    const harness = recordOrEmpty(config.harness);
    const resourceLimits = recordOrEmpty(harness.resourceLimits);
    const persisted = writeConfig({
        ...config,
        harness: {
            ...harness,
            resourceLimits: { ...resourceLimits, budget },
        },
    });
    if (persisted.isErr()) {
        if (share.answered) return err(persisted.error);
        log.warn(`Failed to save resource limits: ${persisted.error.type}`);
    }
    return ok(undefined);
}

/** Name the engine VM that is smaller than the host, what the allowance is a share of, and how to make the VM larger. */
function engineVmNote(rt: ContainerRuntime, capacity: EngineCapacity, base: { readonly cpu: number; readonly memoryGb: number }): string {
    const vm = rt.id === "podman" ? "the podman machine" : "the Docker engine VM";
    const grow =
        rt.id === "podman"
            ? "  podman machine stop\n  podman machine set --cpus <n> --memory <MiB>\n  podman machine start"
            : "  Docker Desktop: Settings → Resources\n  OrbStack: Settings → System";
    return (
        `The containers run in a VM, and ${vm} has ${capacity.cpu} cores / ${capacity.memoryGb} GB.\n` +
        `The allowance is a share of ${base.cpu} cores / ${base.memoryGb} GB: ${ENGINE_MEMORY_RESERVE_GB} GB of the VM stays for Postgres and the other services.\n\n` +
        `To give analyses more, make the VM larger, then re-run \`inflexa setup\`:\n${grow}`
    );
}

/**
 * Narrow a `provider` ANSWER to the OAuth account kind it names — the vocabulary the answer wears in
 * CLIPROXY mode. Called only from the cliproxy branch, because the same answer in direct
 * mode is an open vendor slug that this check would wrongly reject; the answers resolver applies the
 * mode-keyed rule upfront whenever the mode is already known, and this is the interactive case where it
 * is not (the wizard's own prompt decides it).
 */
function resolveProvider(answered: string | undefined): Result<OAuthAccountKind | undefined, ProxyError> {
    if (answered === undefined) return ok(undefined);
    if (!isOAuthAccountKind(answered)) {
        return err(new ProxyError(`Unknown provider '${answered}'. Choose one of: ${OAUTH_ACCOUNT_KINDS.join(", ")}.`));
    }
    return ok(answered);
}

/**
 * Check the `provider` answer against the mode it will actually be read as: an OAuth account
 * kind under cliproxy, an open vendor slug under direct. The answers layer applies exactly this rule when
 * the mode is known upfront; it cannot when an interactive prompt decides the mode, so the same check runs
 * here on that path — the reason it exists at all. The ok channel carries the ACCOUNT KIND only, because a
 * vendor slug names no account to log into: direct mode always yields `undefined`.
 */
function checkProviderAnswer(answered: string | undefined, mode: ConnectionMode): Result<OAuthAccountKind | undefined, ProxyError> {
    if (mode === "cliproxy") return resolveProvider(answered);
    if (answered !== undefined && !isVendorSlug(answered)) {
        return err(
            new ProxyError(`Invalid provider '${answered}'. A direct connection's provider is a lowercase vendor slug (e.g. anthropic, openai, deepseek).`),
        );
    }
    return ok(undefined);
}

/**
 * The embedding backend as `readConfig` reports it — always one of the three words, because the config
 * schema infers a mode from the filled-in backend fields when none is recorded. Derived from the reader
 * rather than re-declared so the summary below cannot describe a state the config layer stopped producing.
 */
type EmbeddingMode = ReturnType<typeof readConfig>["embedding"]["mode"];

function printNextSteps(options: SetupOptions, conn: PostgresConnection, mode: ConnectionMode, embeddingMode: EmbeddingMode): void {
    const lines: string[] = [];
    if (mode === "cliproxy") {
        lines.push(`Proxy: ${env.cliproxyBaseUrl}`);
    } else {
        // A configured credential source supplies the token, thus the key export is advice only for a connection without one.
        const connection = resolveModelConnection();
        lines.push(
            connection.mode === "direct" && connection.auth !== undefined
                ? `Model connection: direct — the ${connection.auth.kind} credential source supplies the token.`
                : `Model connection: direct — export ${MODEL_API_KEY_VAR} with your provider key.`,
        );
    }
    if (options.postgres && options.start) {
        lines.push(`Postgres: postgres://${conn.user}:***@${conn.host}:${conn.port}/${conn.database}`);
    } else if (options.postgres && !options.start) {
        lines.push("Postgres will start on next launch.");
    } else if (!options.postgres) {
        lines.push("Postgres provisioning skipped (--no-postgres).");
    }
    // Keyed on the RESOLVED backend rather than on how it was chosen: "go pick a backend" is a lie
    // wherever one is already configured — an answer, the picker above, or an earlier run — and it is the
    // right remediation wherever none is, including when the operator deliberately answered `off`.
    lines.push(
        embeddingMode === "off"
            ? "Embeddings: run `inflexa setup` and pick a backend — the built-in model, your own GGUF, or an api-key endpoint — or edit it later in `inflexa config`."
            : `Embeddings: ${embeddingMode} — change it later in \`inflexa config\`.`,
    );
    if (!options.start) {
        lines.push("Containers start automatically on next `inflexa` run.");
    }
    note(lines.join("\n"), "Next steps");
}

// --- connection mode -------------------------------------------------------
//
// The connection choice decides the whole flow: `cliproxy` provisions the managed proxy (its config +
// provider OAuth) and records the provider from the login; `direct` writes the user's endpoint and
// provider to `models.connection`, skips all proxy provisioning, and points at INFLEXA_MODEL_API_KEY.
// Postgres provisioning is mode-independent.

/**
 * The direct-mode secret's environment variable, as a NAME to show the user — the string every surface
 * that must tell them which variable to set (setup's next-steps, the chat auth banner) prints. It
 * mirrors lib/env.ts's `modelApiKeyVar`, the sole `process.env` reader, which does not export the name:
 * nothing here ever READS the variable, so this duplicates one display literal rather than widening
 * env.ts's surface with a value that would invite reading the secret from outside its owner.
 */
export const MODEL_API_KEY_VAR = "INFLEXA_MODEL_API_KEY";

/**
 * The Anthropic-wire Bearer variable. When set, setup OFFERS it as a `direct`-mode credential source
 * (`{ kind: "env", var: "ANTHROPIC_AUTH_TOKEN", scheme: "bearer" }`); the presence check is env.ts's
 * {@link anthropicAuthTokenSet}. Bedrock/Vertex remain out of scope (no direct-mode HTTP signer).
 */
const ANTHROPIC_AUTH_TOKEN_VAR = "ANTHROPIC_AUTH_TOKEN";

/**
 * Resolve the connection mode: the RESOLVED answer when the answers layer produced one (a `--connection`
 * / `connection.mode` answer, or the `cliproxy` default it applies under batch), else an interactive
 * select. The mode value is validated in exactly one place — the answers schema — so this takes it
 * pre-narrowed rather than re-parsing a string a second front-end already checked.
 *
 * `canAsk` is false when a checkpoint continue has already passed this step. The persisted mode
 * (`resolveConnectionMode`) is then the right answer, because the earlier run wrote it — and its
 * `cliproxy` fallback matches what a terminal-less run resolved to before this parameter existed.
 */
async function chooseConnectionMode(answered: ConnectionMode | undefined, canAsk: boolean): Promise<ConnectionMode> {
    if (answered) return answered;
    if (!canAsk) return resolveConnectionMode();
    const chosen = await select("How should inflexa reach models?", [
        { value: "cliproxy", label: "Managed local proxy (CLIProxyAPI) — default" },
        { value: "direct", label: "Direct endpoint (your own provider)" },
    ]);
    return chosen === "direct" ? "direct" : "cliproxy";
}

// --- ecosystem env adoption ------------------------------------------------
//
// The two ecosystems setup can adopt from the conventional provider env vars, each mapping to fixed
// wire facts: ANTHROPIC_API_KEY/ANTHROPIC_BASE_URL ⇒ provider `anthropic`, protocol `anthropic`;
// OPENAI_API_KEY/OPENAI_BASE_URL ⇒ provider `openai`, protocol `openai` at the OpenAI API and
// `openai-compatible` elsewhere (the OpenAI path also covers the Groq/Ollama/vLLM/LiteLLM long tail via a
// custom OPENAI_BASE_URL).

/** A provider ecosystem setup can adopt from the environment. */
export type AdoptableProvider = "anthropic" | "openai";

/** Public API roots used when no `*_BASE_URL` is exported — the `/v1`-terminated form the wire layer needs. */
const ANTHROPIC_PUBLIC_ROOT = "https://api.anthropic.com/v1";
const OPENAI_PUBLIC_ROOT = "https://api.openai.com/v1";

/**
 * Which ecosystems are adoptable (their API key is present), in the deterministic anthropic-before-openai
 * precedence: a non-TTY setup adopts `[0]`, and an interactive both-present offer lists them
 * in this order. An empty array means no conventional provider env was detected.
 */
export function detectedAdoptable(snap: ProviderEnvSnapshot): AdoptableProvider[] {
    const out: AdoptableProvider[] = [];
    if (snap.anthropicApiKeySet) out.push("anthropic");
    if (snap.openaiApiKeySet) out.push("openai");
    return out;
}

/**
 * Normalize an adopted provider `baseURL` to the `/v1`-terminated form the wire layer requires (it POSTs
 * `{baseURL}/messages` | `{baseURL}/chat/completions` and GETs `{baseURL}/models`). The conventions are
 * ASYMMETRIC: `ANTHROPIC_BASE_URL` is a BARE root (`https://api.anthropic.com`; the Anthropic SDK appends
 * `/v1/…`), whereas `OPENAI_BASE_URL` is usually already `/v1`-terminated — so `/v1` is appended ONLY when
 * the path carries no `vN` version segment, leaving an already-versioned URL untouched. An unset
 * `*_BASE_URL` defaults to the provider's public root. Because a gateway root like `https://gw.corp/anthropic`
 * is genuinely ambiguous, the result is shown to the user as an EDITABLE pre-fill (see
 * {@link promptDirectConnection}) — the normalization is a best guess the user confirms, not a silent rewrite.
 */
export function normalizeAdoptedBaseURL(provider: AdoptableProvider, rawBaseURL: string | undefined): string {
    if (rawBaseURL === undefined || rawBaseURL.trim() === "") {
        return provider === "anthropic" ? ANTHROPIC_PUBLIC_ROOT : OPENAI_PUBLIC_ROOT;
    }
    const trimmed = trimTrailing(rawBaseURL.trim(), "/"); // drop trailing slashes so we never emit `…//v1`
    return hasVersionSegment(trimmed) ? trimmed : `${trimmed}/v1`;
}

/**
 * True when the URL's PATH already ends in a `/vN` version segment (any integer), so `/v1` must not be
 * re-appended. Parses to inspect only the pathname — a `v1` in the host (`v1.gw.corp`) or a query must
 * not count. `new URL` is guarded by `URL.canParse`, so it cannot throw here.
 */
function hasVersionSegment(url: string): boolean {
    if (!URL.canParse(url)) return false;
    const { pathname } = new URL(url);
    const path = withoutSuffix(pathname, "/");
    const versionStart = path.lastIndexOf("/v");
    return versionStart !== -1 && isAsciiDigits(path.slice(versionStart + 2));
}

/**
 * The non-secret connection an ecosystem adopts into config — the normalized `{ provider, baseURL,
 * protocol }` written verbatim by {@link writeDirectConnection}. The API key is deliberately absent: it
 * stays an environment read via {@link resolveModelApiKey}, never copied.
 */
export function adoptedConnection(which: AdoptableProvider, snap: ProviderEnvSnapshot): DirectConnectionInput {
    if (which === "anthropic") {
        return { provider: "anthropic", baseURL: normalizeAdoptedBaseURL("anthropic", snap.anthropicBaseURL), protocol: "anthropic" };
    }
    const baseURL = normalizeAdoptedBaseURL("openai", snap.openaiBaseURL);
    return { provider: "openai", baseURL, protocol: impliedWireProtocol("openai", baseURL) };
}

/** The connection facts an answer can supply — the `connection` block of the resolved answers. */
type ConnectionAnswers = NonNullable<SetupAnswers["connection"]>;

/**
 * Collect a direct connection on a run that MAY prompt, most-configured source first: a key-bearing
 * provider env (the classic adoption), then a credential-helper GATEWAY (endpoint from the Claude
 * settings `env` block or a key-less shell `ANTHROPIC_BASE_URL` — see {@link detectedGatewayURL}), then
 * the manual endpoint/provider/protocol prompts, each of which an answer skips. Declining any offer
 * falls through to the next. Only `{ provider, baseURL, protocol }` are ever produced; the key is never
 * read here.
 *
 * The adoption ladder runs ONLY for a run that answered none of these facts. It exists to SUPPLY exactly
 * `{provider, baseURL, protocol}`, so offering to adopt an environment over facts the run already named
 * is how an answer gets silently overwritten — and "no answer is ever silently ignored" is the rule the
 * whole answers layer is built on. Answering any one fact therefore means "I am declaring this
 * connection", and the still-open facts are asked for directly.
 */
async function collectDirectConnection(answered: ConnectionAnswers, detection: CredentialHelperDetection): Promise<DirectConnectionInput> {
    if (answered.baseURL === undefined && answered.provider === undefined && answered.protocol === undefined) {
        // Setup can ADOPT an already-configured ecosystem env (ANTHROPIC_*/OPENAI_*) — a machine set up
        // for Claude Code / the SDKs need not re-type the endpoint or re-export the key. The detection is
        // a one-time setup read (never a runtime binding); only the non-secret fields are copied.
        const snap = detectProviderEnv();
        const adoptable = detectedAdoptable(snap);
        if (adoptable.length > 0) {
            const offered = await offerAdoption(snap, adoptable);
            if (offered !== null) return offered;
            // Declined the offer → fall through to the gateway offer / manual entry.
        }
        const gatewayURL = detectedGatewayURL(detection, snap);
        if (gatewayURL !== null) {
            const offered = await offerGatewayAdoption(gatewayURL);
            if (offered !== null) return offered;
        }
    }
    return promptManualDirectConnection(answered);
}

/**
 * The gateway endpoint a credential-helper setup implies, or `null` when there is nothing to offer.
 * Requires a credential signal: a bare `ANTHROPIC_BASE_URL` with no helper and no auth token is not a
 * usable connection (there is nothing to authenticate with), and offering it would dead-end at boot.
 * Precedence mirrors the helper itself: the Claude settings files (managed first — the org pinned it
 * beside the helper command) over a shell export. Pure, so the offer decision is unit-testable.
 */
export function detectedGatewayURL(detection: CredentialHelperDetection, snap: ProviderEnvSnapshot): string | null {
    if (!credentialHelperDetected(detection)) return null;
    return detection.settingsBaseURL ?? snap.anthropicBaseURL ?? null;
}

/**
 * Offer the credential-helper gateway endpoint as an editable pre-fill, mirroring {@link offerAdoption}'s
 * confirm step: the raw URL is normalized to the `/v1`-terminated root (Claude Code's
 * `ANTHROPIC_BASE_URL` is a bare root by convention) but shown for the user to confirm or edit — a
 * gateway path like `/anthropic` is genuinely ambiguous, so this is a best guess, never a silent write.
 * Returns the confirmed anthropic-wire connection, or `null` when the user chooses manual entry.
 */
async function offerGatewayAdoption(gatewayURL: string): Promise<DirectConnectionInput | null> {
    const chosen = await select(`Detected an Anthropic gateway endpoint in your Claude settings (${gatewayURL}) — use it?`, [
        { value: "adopt", label: "Use this gateway (recommended)" },
        { value: "_manual", label: "Enter the connection manually instead" },
    ]);
    if (chosen === "_manual") return null;

    const prefill = normalizeAdoptedBaseURL("anthropic", gatewayURL);
    const baseURL = await promptText("Model endpoint URL — the /v1-terminated root (confirm the pre-fill, or edit)", {
        defaultValue: prefill,
        placeholder: prefill,
        validate: (v) => {
            const s = v.trim();
            if (s === "") return undefined; // empty submit keeps the pre-filled default
            if (!URL.canParse(s)) return "Must be a valid URL, including the scheme (e.g. https://…).";
            return undefined;
        },
    });
    const confirmedURL = baseURL.trim() === "" ? prefill : baseURL.trim();
    return { provider: "anthropic", baseURL: confirmedURL, protocol: "anthropic" };
}

/**
 * Offer to adopt a detected ecosystem env: ask which when both are present, then show the
 * normalized `baseURL` as an EDITABLE pre-fill so an ambiguous gateway root is a one-keystroke edit, not
 * a silent 404. Returns the confirmed connection, or `null` when the user chooses manual entry.
 */
async function offerAdoption(snap: ProviderEnvSnapshot, adoptable: AdoptableProvider[]): Promise<DirectConnectionInput | null> {
    const [firstAdoptable] = adoptable;
    if (firstAdoptable === undefined) return null;
    let which: AdoptableProvider;
    if (adoptable.length > 1) {
        const chosen = await select("Detected both ANTHROPIC_* and OPENAI_* — adopt which provider environment?", [
            { value: "anthropic", label: `Anthropic — ANTHROPIC_API_KEY${snap.anthropicBaseURL ? ` (${snap.anthropicBaseURL})` : ""}` },
            { value: "openai", label: `OpenAI — OPENAI_API_KEY${snap.openaiBaseURL ? ` (${snap.openaiBaseURL})` : ""}` },
            { value: "_manual", label: "Enter the connection manually instead" },
        ]);
        if (chosen === "_manual") return null;
        which = chosen === "anthropic" ? "anthropic" : "openai";
    } else {
        which = firstAdoptable;
        const keyVar = which === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
        const chosen = await select(`Detected ${keyVar} — adopt this provider environment?`, [
            { value: "adopt", label: "Adopt the detected environment (recommended)" },
            { value: "_manual", label: "Enter the connection manually instead" },
        ]);
        if (chosen === "_manual") return null;
    }

    const prefill = adoptedConnection(which, snap);
    const baseURL = await promptText("Model endpoint URL — the /v1-terminated root (confirm the pre-fill, or edit for a gateway)", {
        defaultValue: prefill.baseURL,
        placeholder: prefill.baseURL,
        validate: (v) => {
            const s = v.trim();
            if (s === "") return undefined; // empty submit keeps the pre-filled default
            if (!URL.canParse(s)) return "Must be a valid URL, including the scheme (e.g. https://…).";
            return undefined;
        },
    });
    const confirmedURL = baseURL.trim() === "" ? prefill.baseURL : baseURL.trim();
    return { provider: prefill.provider, baseURL: confirmedURL, protocol: prefill.protocol };
}

/**
 * Collect a direct connection from scratch: the endpoint URL (must parse as a URL), the provider slug
 * (open vocabulary, lowercased, non-empty), and an optional wire protocol. "Infer from provider" leaves
 * the protocol unset so `resolveModelConnection` (modules/harness/config.ts) implies it from the
 * provider.
 *
 * The endpoint prompt names the `/v1`-terminated protocol root (e.g. `https://api.anthropic.com/v1`)
 * because that one configured value feeds BOTH the chat wire path (anthropic `{baseURL}/messages`,
 * openai-compatible `{baseURL}/chat/completions`) and the model listing (`{baseURL}/models`). A bare
 * root without `/v1` would 404 the chat path, so steering users to the terminated form here prevents a
 * connection that can list models but never chat.
 *
 * Each of the three questions is skipped by its own answer, so a partially-answered run asks only for
 * what is still open (the answers layer's per-question precedence). An answered protocol is taken
 * verbatim; an ABSENT one keeps meaning "infer from the provider", which is what leaving the key unset
 * tells `resolveModelConnection`.
 */
async function promptManualDirectConnection(answered: ConnectionAnswers): Promise<DirectConnectionInput> {
    const baseURL =
        answered.baseURL ??
        (
            await promptText("Model endpoint URL — the /v1-terminated root (e.g. https://api.openai.com/v1 or https://api.anthropic.com/v1)", {
                placeholder: "https://api.openai.com/v1",
                validate: (v) => {
                    const s = v.trim();
                    if (s === "") return "Enter the endpoint URL.";
                    if (!URL.canParse(s)) return "Must be a valid URL, including the scheme (e.g. https://…).";
                    return undefined;
                },
            })
        ).trim();
    const provider =
        answered.provider ??
        (
            await promptText("Provider slug (e.g. openai, anthropic, google)", {
                validate: (v) => (v.trim() === "" ? "Enter a provider slug." : undefined),
            })
        )
            .trim()
            .toLowerCase();
    let protocol = answered.protocol;
    if (protocol === undefined) {
        const chosen = await select("Wire protocol", [
            { value: "infer", label: "Infer from provider (default)" },
            { value: "anthropic", label: "Anthropic" },
            { value: "openai", label: "OpenAI Responses" },
            { value: "openai-compatible", label: "OpenAI-compatible" },
        ]);
        // "infer" is no wire protocol, so it leaves the protocol unset for the resolver to imply.
        protocol = isMember(WIRE_PROTOCOLS, chosen) ? chosen : undefined;
    }
    return { provider, baseURL, protocol };
}

const WIRE_PROTOCOLS = ["anthropic", "openai", "openai-compatible"] as const satisfies readonly ModelWireProtocol[];

/** A direct connection's user-supplied facts, written verbatim to `models.connection`. */
type DirectConnectionInput = {
    provider: string;
    baseURL: string;
    protocol?: ModelWireProtocol;
    /** An optional REFRESHING credential source (name/command + scheme, never a token) — {@link offerCredentialSource}. */
    auth?: ModelAuthConfig;
};

/**
 * The model of a direct write. It pins each agent to `model`, and an absent `model` leaves an agent of a new endpoint
 * with no choice: a pin names a model of the endpoint before. With `keepPins`, an agent that has a pin on the same
 * endpoint keeps it, and only an agent with no pin gets `model`: the server write takes one model, and a new key must not
 * replace the model that a person chose for one agent.
 */
export type DirectModelPin = { readonly model: string | undefined; readonly keepPins: boolean; readonly observer?: string | undefined };

/**
 * Persist a direct-mode model connection. Spread-preserving: keeps every other config key and every
 * other key inside the `models` block (e.g. the `agents` overrides), rewriting only `connection`. No token
 * is EVER written here — the static key comes from {@link MODEL_API_KEY_VAR} at provider construction, and a
 * configured `auth` block persists only the non-secret variable name / command string / scheme. A `pin` lands in the
 * same write, thus a failed write leaves neither half.
 *
 * On the endpoint of a saved connection that parses ({@link sameDirectEndpoint}), the write changes only the credential
 * source: the saved form of the endpoint and each other field, for example the context window and the timeouts,
 * describe that endpoint. A saved block that does not parse is not kept, thus the write repairs it. A pin of a
 * different endpoint names a model of that endpoint, thus a new endpoint gets the pin of each agent. Gives whether the
 * write changed a value of the `models` block.
 */
export function writeDirectConnection(input: DirectConnectionInput, pin?: DirectModelPin): Result<boolean, ConfigError> {
    const read = readConfigForWrite();
    if (read.isErr()) return err(read.error);
    const config = read.value;
    // `config.models` is `unknown` in lib/config.ts (validated downstream by resolveModelConnection),
    // so spread it as a plain record to preserve sibling keys this write does not manage.
    const models = recordOrEmpty(config.models);
    const saved = modelConnectionSchema.safeParse(models.connection);
    // The parse decides; the raw block is kept, because the parse drops a key that the schema does not declare.
    const kept = saved.success && saved.data.mode === "direct" && sameDirectEndpoint(saved.data, input) ? recordOrEmpty(models.connection) : null;
    // The credential source is token-free by construction (setup only ever attaches a {kind, var|command, scheme}).
    const connection =
        kept !== null
            ? { ...kept, auth: input.auth }
            : {
                  mode: "direct",
                  provider: input.provider,
                  baseURL: input.baseURL,
                  // An absent `protocol` has no JSON form, thus the file omits it and the resolver implies it from the provider.
                  protocol: input.protocol,
                  auth: input.auth,
              };
    if (pin === undefined) return writeModels(config, models, { ...models, connection });
    const { model } = pin;
    const savedAgents = recordOrEmpty(models.agents);
    const pins = pin.keepPins && kept !== null ? savedAgents : {};
    const pinned = model === undefined ? [] : PINNED_AGENT_NAMES.filter((agent) => typeof pins[agent] !== "string");
    const agents: Record<string, unknown> = { ...pins, ...Object.fromEntries(pinned.map((agent) => [agent, model])) };
    // A pin names a chat model, thus the observer keeps its own choice of the same endpoint.
    const observer = pin.observer ?? (kept !== null ? savedAgents["observer"] : undefined);
    if (observer !== undefined) agents["observer"] = observer;
    return writeModels(config, models, { ...models, connection, agents });
}

/**
 * Write `next` as the `models` block of `config`, and give whether a value changed. The compare runs in the same
 * synchronous step as the write, thus a change of a different writer before it does not count.
 */
function writeModels(config: Config, saved: Record<string, unknown>, next: Record<string, unknown>): Result<boolean, ConfigError> {
    // Not strict: the order of the keys and a key whose value is `undefined` have no JSON meaning.
    return writeConfig({ ...config, models: next }).map(() => !Bun.deepEquals(saved, next));
}

// --- credential-source auth (direct mode) ----------------------------------
//
// A `direct` connection may draw its wire token from a refreshing credential source instead of a static key:
// a helper command (Claude Code `apiKeyHelper` parity) or a short-lived env bearer. Setup detects one from
// read-only signals and OFFERS the path opt-in — the user confirms the command (never the org-managed helper
// auto-executed) — then VALIDATES the source before its token-free `auth` block is written. The refresh /
// injection lives at the wire (modules/harness/runtime.ts).

/**
 * The read-only signals that a credential-helper Anthropic setup exists. A pure shape (no IO) so the
 * offer/precedence is unit-testable. User-level vs org-managed is tracked SEPARATELY because they are
 * offered differently: the user's OWN `apiKeyHelper` is the recommended default, while the org-managed
 * one is shown for the user to explicitly pick and confirm — never silently merged into the user path,
 * and NEVER executed before the user has seen and accepted the exact command (the probe runs it only
 * after that confirmation).
 */
export type CredentialHelperDetection = {
    /** An `apiKeyHelper` from the user's OWN `~/.claude/settings.json` — pre-fillable as an editable default. */
    readonly userHelperCommand: string | null;
    /**
     * The `apiKeyHelper` from the org-managed Claude Code settings (the per-platform
     * `managed-settings.json`), or `null` when absent/unreadable. Offered as its own EXPLICIT choice —
     * shown to the user, editable before use, and executed only after they select and confirm it.
     */
    readonly managedHelperCommand: string | null;
    /** `ANTHROPIC_AUTH_TOKEN` is set — the env-bearer source is offerable. */
    readonly authTokenEnvSet: boolean;
    /**
     * The `env.ANTHROPIC_BASE_URL` from the same Claude settings files (managed first, then the user's
     * own), or `null`. This is where an org pins its GATEWAY endpoint beside the helper command — Claude
     * Code applies the settings `env` block internally, so it never reaches the shell environment and
     * the process-env adoption path cannot see it. A URL is configuration, not a credential: it is
     * offered as an editable pre-fill with no confirm-before-use ceremony beyond the offer itself.
     */
    readonly settingsBaseURL: string | null;
};

/** True when ANY credential-helper signal was detected, so setup should offer the credential-source path. */
export function credentialHelperDetected(d: CredentialHelperDetection): boolean {
    return d.userHelperCommand !== null || d.managedHelperCommand !== null || d.authTokenEnvSet;
}

/**
 * Assemble the detection from its raw signals — pure, so the offer logic (and the "managed helper is
 * never executed without explicit confirmation" guarantee) is testable without touching the filesystem
 * or environment.
 */
export function detectCredentialHelperFrom(
    userHelperCommand: string | null,
    managedHelperCommand: string | null,
    authTokenEnvSet: boolean,
    settingsBaseURL: string | null = null,
): CredentialHelperDetection {
    return { userHelperCommand, managedHelperCommand, authTokenEnvSet, settingsBaseURL };
}

/** The user's OWN Claude Code settings — an `apiKeyHelper` here is theirs, so setup may pre-fill it as an editable default. */
function userClaudeSettingsPath(): string {
    return join(homedir(), ".claude", "settings.json");
}

/**
 * The org-managed Claude Code settings locations, most-specific first (Claude Code's documented
 * per-platform managed-settings paths — this is the standard place an enterprise MDM/IT deploys the
 * org's `apiKeyHelper`). macOS additionally probes the per-user `~/Library` twin of the system path:
 * some IT rollouts install there ("Library/Application Support/…" in per-user install docs), and a
 * read-only existence probe of one extra path is free. An `apiKeyHelper` found here belongs to the
 * organization: setup shows it as an explicit choice but never runs it before the user confirms the
 * exact command — the governance decision stays with the user, and the file may need special env anyway.
 */
function managedClaudeSettingsPaths(): string[] {
    if (process.platform === "darwin") {
        return [
            "/Library/Application Support/ClaudeCode/managed-settings.json",
            join(homedir(), "Library", "Application Support", "ClaudeCode", "managed-settings.json"),
        ];
    }
    if (process.platform === "win32") return ["C:\\ProgramData\\ClaudeCode\\managed-settings.json"];
    return ["/etc/claude-code/managed-settings.json"];
}

/** The two setup-relevant facts a Claude Code settings file can carry — both `null` when absent. */
export type ClaudeSettingsRead = {
    readonly helper: string | null;
    readonly baseURL: string | null;
};

/**
 * Read a Claude Code settings file's `apiKeyHelper` command and `env.ANTHROPIC_BASE_URL` (the gateway
 * endpoint an org pins beside the helper), each `null` when the file is absent / unreadable / lacks the
 * field. Boundary-wrapped: a missing file is the common case, not an error — a settings file usually
 * does not exist, so `readFileSync` throwing ENOENT resolves to the all-null read.
 */
export function readClaudeSettings(path: string): ClaudeSettingsRead {
    const none: ClaudeSettingsRead = { helper: null, baseURL: null };
    try {
        const record = JSON.parseWith(readFileSync(path, "utf8"), unknownRecordSchema); // on-disk settings
        if (record === null) return none;
        const helper = record.apiKeyHelper;
        const envBlock = unknownRecordSchema.safeParse(record.env);
        const baseURL = envBlock.success ? envBlock.data.ANTHROPIC_BASE_URL : undefined;
        return {
            helper: typeof helper === "string" && helper.trim() !== "" ? helper.trim() : null,
            baseURL: typeof baseURL === "string" && baseURL.trim() !== "" ? baseURL.trim() : null,
        };
    } catch {
        return none;
    }
}

/**
 * Detect a credential-helper setup from read-only signals: the user's + org-managed Claude settings, and
 * `ANTHROPIC_AUTH_TOKEN` in the environment (read via env.ts, the sole `process.env` reader). A configured
 * `claude auth status` api-key-helper method writes an `apiKeyHelper` into settings.json, so the
 * settings-file signal already subsumes it — no fragile `claude` subprocess is spawned.
 */
function detectCredentialHelper(): CredentialHelperDetection {
    // Per FIELD, the first managed location that yields a value wins (paths are ordered
    // most-authoritative first) — a rollout may split the helper and the gateway URL across the
    // system/user twins, and keying both on whichever file carried the helper would drop the URL.
    let managedHelper: string | null = null;
    let managedBaseURL: string | null = null;
    for (const path of managedClaudeSettingsPaths()) {
        const read = readClaudeSettings(path);
        managedHelper = managedHelper ?? read.helper;
        managedBaseURL = managedBaseURL ?? read.baseURL;
    }
    const user = readClaudeSettings(userClaudeSettingsPath());
    return detectCredentialHelperFrom(user.helper, managedHelper, anthropicAuthTokenSet(), managedBaseURL ?? user.baseURL);
}

/** The wire protocol a direct connection speaks, resolving the "infer from provider" default the way `resolveModelConnection` does — the probe needs it to add the anthropic version header. */
function effectiveProtocol(direct: DirectConnectionInput): ModelWireProtocol {
    return direct.protocol ?? impliedWireProtocol(direct.provider, direct.baseURL);
}

/** Why the setup credential probe failed — a single actionable message naming the likely cause (command, scheme, or endpoint). */
export type CredentialProbeError = { readonly message: string };

/**
 * A probe conclusion the caller must act on (the ok channel — failure means a DEFINITE bad
 * configuration, see {@link probeCredentialSource}). `pass` carries the `/models` ids when that rung
 * answered 2xx (they seed the model prompt's pre-fill) and `validatedModel` when the authoritative ping
 * confirmed a specific id end-to-end (so the model step can skip re-validating the same pick).
 * `ambiguous` is the save-anyway path: the endpoint answered something a standards-shaped client cannot
 * classify (enterprise gateways signal auth failures with non-standard statuses, e.g. 500), so the user
 * — shown the status and body — decides. Both carry the minted credential so later setup steps (the
 * model validation) reuse it instead of re-running the helper.
 */
export type CredentialProbeResult =
    | { readonly outcome: "pass"; readonly listedModels: ModelCandidate[] | null; readonly validatedModel: string | null; readonly cred: Credential }
    | { readonly outcome: "ambiguous"; readonly status: number; readonly excerpt: string; readonly cred: Credential };

/** The wire headers a direct request sends under a resolved credential: the scheme's auth header, plus the version header the anthropic wire requires. */
function wireHeaders(cred: Credential, protocol: ModelWireProtocol): Headers {
    const headers = new Headers();
    if (cred.scheme === "bearer") headers.set("authorization", `Bearer ${cred.token}`);
    else headers.set("x-api-key", cred.token);
    // The Anthropic Messages API requires a version header on every request, GET /models included.
    if (protocol === "anthropic") headers.set("anthropic-version", "2023-06-01");
    return headers;
}

/** The `/models` entries of a 2xx listing body, or `null` when the body is not the shared `{ data: [{ id }] }` shape. */
const probeModelsSchema = z.object({
    data: z.array(z.object({ id: z.string(), created: z.number().nullish().catch(null), created_at: z.string().nullish().catch(null) })),
});

/**
 * How the authoritative message ping concluded. `model_not_found` is a PASS for a credential probe (the
 * request cleared auth and routing — everything a credential probe asserts) but a rejection for a model
 * validation; the two callers map it themselves.
 */
export type MessagePingOutcome =
    | { readonly kind: "pass" }
    | { readonly kind: "model_not_found"; readonly excerpt: string }
    | { readonly kind: "auth_rejected"; readonly status: number }
    | { readonly kind: "ambiguous"; readonly status: number; readonly excerpt: string }
    | { readonly kind: "unreachable"; readonly url: string; readonly detail: string };

/**
 * True only for a RECOGNIZABLE model-not-found error body: the Anthropic shape (`error.type ===
 * "not_found_error"` whose message names the model — a bare not_found_error is also what a wrong URL
 * path returns, and reading that as "model wrong" would wave a broken endpoint through) or the
 * OpenAI-style `error.code === "model_not_found"`. Anything else stays unclassified — the conservative
 * read keeps the user in control via the ambiguous/save-anyway path.
 */
function isModelNotFoundBody(text: string): boolean {
    const parsed = JSON.parseWith(text, unknownRecordSchema); // endpoint error body
    if (parsed === null) return false;
    const error = unknownRecordSchema.safeParse(parsed.error);
    if (!error.success) return false;
    const { type, code, message } = error.data;
    if (code === "model_not_found") return true;
    return type === "not_found_error" && typeof message === "string" && message.toLowerCase().includes("model");
}

/** The most of an error answer that a probe reads: the excerpt shows {@link ERROR_EXCERPT_MAX_CHARS} characters. */
const ERROR_BODY_MAX_BYTES = 64 * 1024;

/** The longest excerpt of an error answer, in characters. */
const ERROR_EXCERPT_MAX_CHARS = 300;

/**
 * The excerpt of an error answer for an answer of the server and the terminal: its visible text, with each copy of
 * `token` replaced. An endpoint can echo the token that it refused. A credential is a header token ({@link isHeaderToken})
 * where it enters, thus a character outside the visible ASCII of a token, a space included, can only divide a copy, and
 * the match skips each such character. Each other token gives no excerpt: a copy of it can have no match, and an empty
 * token never moves the match forward. The cut to {@link ERROR_EXCERPT_MAX_CHARS} comes after the replace, because a cut
 * copy no longer matches. A body that is not `whole` (the bound or a read fault cut it) can end inside a copy, thus it
 * also loses its last `token.length - 1` characters of the token alphabet and each character after them.
 */
function errorExcerpt(text: string, token: string, whole: boolean): string {
    if (!isHeaderToken(token)) return "";
    const chars = Array.from(visibleText(text));
    // The index in `chars` of each character that a token can hold, and those characters as one string.
    const at = chars.flatMap((char, i) => (isHeaderToken(char) ? [i] : []));
    const ascii = at.map((i) => chars[i]).join("");
    const out: string[] = [];
    let next = 0;
    for (let found = ascii.indexOf(token); found !== -1; found = ascii.indexOf(token, found + token.length)) {
        const first = at[found] ?? next;
        const last = at[found + token.length - 1] ?? first;
        out.push(...chars.slice(next, first), ...Array.from("<the credential>"));
        next = last + 1;
    }
    out.push(...chars.slice(next));
    for (let cut = whole ? 0 : token.length - 1; cut > 0 && out.length > 0;) {
        if (isHeaderToken(out.pop() ?? "")) cut -= 1;
    }
    return out.slice(0, ERROR_EXCERPT_MAX_CHARS).join("");
}

/**
 * The authoritative probe rung: a `max_tokens: 1` message POST shaped by the connection's protocol —
 * the one request that tests a NECESSARY condition of the connection (an endpoint that cannot serve it
 * cannot chat, whatever else answers). ~10 tokens, sent only from interactive setup with the progress
 * line naming the spend.
 */
export async function pingMessagesEndpoint(
    baseURL: string,
    protocol: ModelWireProtocol,
    cred: Credential,
    model: string,
    doFetch: (url: string, init: RequestInit) => Promise<Response> = fetchModelEndpoint,
): Promise<MessagePingOutcome> {
    const root = trimTrailing(baseURL, "/");
    const url = protocol === "anthropic" ? `${root}/messages` : `${root}/chat/completions`;
    const headers = wireHeaders(cred, protocol);
    headers.set("content-type", "application/json");
    let response: Response;
    try {
        response = await doFetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
        });
    } catch (cause) {
        return { kind: "unreachable", url, detail: messageOf(cause) };
    }
    if (response.ok) return { kind: "pass" };
    if (response.status === 401 || response.status === 403) return { kind: "auth_rejected", status: response.status };
    const body = await readPrefix(response.body, ERROR_BODY_MAX_BYTES);
    const excerpt = errorExcerpt(body.text, cred.token, body.end === "whole");
    if (isModelNotFoundBody(body.text)) return { kind: "model_not_found", excerpt };
    return { kind: "ambiguous", status: response.status, excerpt };
}

/**
 * Validate a credential source before it is persisted, with a PROBE LADDER in which `GET
 * {baseURL}/models` is opportunistic and the message ping is authoritative: enterprise gateways
 * routinely serve ONLY the message route, so a missing/broken `/models` must never read as a broken
 * credential. Run the source ONCE — surfacing a command/env failure as its own cause — then:
 *
 * 1. `GET {baseURL}/models` under the resolved scheme. 2xx passes (its ids seed the model pre-fill);
 *    401/403 fails with the scheme hint; an unreachable endpoint fails with the URL hint.
 * 2. Any other listing outcome (404, 405, 5xx …) escalates to {@link pingMessagesEndpoint} with
 *    `pingModel`: 2xx or a definite model-not-found passes (the latter proves auth + routing, which is
 *    all a credential probe asserts); 401/403 and unreachable fail as above; anything else returns the
 *    `ambiguous` outcome for the caller's save-anyway decision.
 *
 * `doFetch` is injectable for tests; production uses {@link fetchModelEndpoint}.
 */
export async function probeCredentialSource(
    direct: DirectConnectionInput,
    auth: ModelAuthConfig,
    pingModel: string,
    doFetch: (url: string, init: RequestInit) => Promise<Response> = fetchModelEndpoint,
): Promise<Result<CredentialProbeResult, CredentialProbeError>> {
    const cred = await createCredentialSource(auth, modelKeySourceOpts(direct)).get();
    if (cred.isErr()) {
        return err({
            message: `The credential ${auth.kind === "command" ? "command" : "source"} did not produce a token: ${credentialErrorMessage(cred.error, "show")}.`,
        });
    }
    return probeCredential(direct.baseURL, effectiveProtocol(direct), cred.value, pingModel, doFetch);
}

/** Why the endpoint took none of the requests of a credential. */
function credentialRejectedMessage(status: number, scheme: Credential["scheme"], baseURL: string): string {
    return `The endpoint rejected the credential (HTTP ${status}). Check the ${scheme} scheme and that the source mints a valid token for ${baseURL}.`;
}

/** The probe ladder of {@link probeCredentialSource} for a credential that is already resolved, for example a key that is not stored yet. */
async function probeCredential(
    baseURL: string,
    protocol: ModelWireProtocol,
    credential: Credential,
    pingModel: string | undefined,
    doFetch: (url: string, init: RequestInit) => Promise<Response>,
): Promise<Result<CredentialProbeResult, CredentialProbeError>> {
    const rejected = (status: number): CredentialProbeError => ({ message: credentialRejectedMessage(status, credential.scheme, baseURL) });

    const url = `${trimTrailing(baseURL, "/")}/models`;
    let response: Response;
    try {
        response = await doFetch(url, { method: "GET", headers: wireHeaders(credential, protocol) });
    } catch (cause) {
        return err({ message: `Could not reach the endpoint ${url}: ${messageOf(cause)}. Check the endpoint URL.` });
    }
    if (response.status === 401 || response.status === 403) return err(rejected(response.status));
    if (response.ok) {
        // A listing that answers but does not parse, or passes the bound, still validated the credential — the ids are a bonus.
        const body = await readPrefix(response.body, LISTING_BODY_MAX_BYTES);
        const parsed = body.end === "whole" ? JSON.parseWith(body.text, probeModelsSchema) : null; // endpoint listing
        return ok({ outcome: "pass", listedModels: parsed === null ? null : listedCandidates(parsed.data), validatedModel: null, cred: credential });
    }

    // With no model there is no second way to prove the credential. The caller reads `listedModels`.
    if (pingModel === undefined) return ok({ outcome: "pass", listedModels: null, validatedModel: null, cred: credential });
    const ping = await pingMessagesEndpoint(baseURL, protocol, credential, pingModel, doFetch);
    switch (ping.kind) {
        case "pass":
            return ok({ outcome: "pass", listedModels: null, validatedModel: pingModel, cred: credential });
        case "model_not_found":
            return ok({ outcome: "pass", listedModels: null, validatedModel: null, cred: credential });
        case "auth_rejected":
            return err(rejected(ping.status));
        case "unreachable":
            return err({ message: `Could not reach the endpoint ${ping.url}: ${ping.detail}. Check the endpoint URL.` });
        case "ambiguous":
            return ok({ outcome: "ambiguous", status: ping.status, excerpt: ping.excerpt, cred: credential });
    }
}

/** What setup tells the user about a saved credential source: where the token comes from, and that no token is in the config. */
function credentialSourceNote(auth: ModelAuthConfig): string {
    switch (auth.kind) {
        case "command":
            return (
                `Minting the model token with a credential command, sent as ${auth.scheme}.\n` +
                "Only the command and scheme are stored — the token value is never written to config."
            );
        case "env":
            return (
                `Reading the model token from ${auth.var}, sent as ${auth.scheme}.\n` +
                "Only the variable name and scheme are stored — the token value is never written to config."
            );
        case "stored":
            return `Reading the model key from the credential store, sent as ${auth.scheme}.\nThe key is never written to config.`;
        default: {
            const exhaustive: never = auth;
            throw new Error(`unhandled credential source: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** Shorten a command for a menu label so a long helper path does not wrap the clack box. */
function truncateCommand(s: string, max = 44): string {
    return s.length <= max ? s : `${s.slice(0, max - 1)}...`;
}

/**
 * The one escape from a failed answer validation, named in every such failure. It is a SENTENCE rather
 * than a bare flag because the trade-off has to travel with the flag: skipping the probe does not make
 * the answer good, it moves the moment of truth to the client's first chat.
 */
const VALIDATION_ESCAPE =
    "Fix the answer, or re-run with `--no-validate` to record it unvalidated — an answered run has no save-anyway confirmation, so anything short of a pass fails here.";

/**
 * Validate an ANSWERED credential source with the same probe ladder {@link offerCredentialSource} runs,
 * under the answers contract: it must PASS. Where the interactive offer can show an inconclusive result
 * and let the user save anyway, an answer has nobody to ask — so `ambiguous` fails exactly like a
 * definite rejection, and `--no-validate` is the deliberate escape for gateways that cannot pass a
 * standards-shaped probe. Nothing is persisted on the error path: the caller writes the connection only
 * after this returns ok.
 *
 * Returns the probe conclusion so the model step can reuse its minted credential rather than running the
 * helper command a second time; `null` when validation was skipped and there is nothing to carry.
 */
async function validateAnsweredCredentialSource(
    direct: DirectConnectionInput,
    auth: ModelAuthConfig,
    answeredModel: string | undefined,
    validate: boolean,
): Promise<Result<CredentialProbeResult | null, ProxyError>> {
    if (!validate) {
        log.warn("Skipping the credential-source probe (--no-validate): the source is recorded UNVALIDATED — the first chat becomes the gate.");
        return ok(null);
    }
    const s = clackSpinner();
    s.start("Validating the credential source (may send one 1-token test message)");
    // The ping needs SOME model id. The ANSWERED model is the real target, so it beats the
    // provider-conventional guess the interactive offer falls back to — and when it passes, the model
    // step below inherits the verdict instead of spending a second token on the same fact.
    const pingModel = answeredModel ?? conventionalDefaultModel(direct.provider) ?? conventionalDefaultModel("anthropic") ?? "unknown";
    const probe = await probeCredentialSource(direct, auth, pingModel);
    if (probe.isErr()) {
        s.error("Credential source validation failed");
        return err(new ProxyError(`${probe.error.message}\n  ${VALIDATION_ESCAPE}`));
    }
    if (probe.value.outcome === "ambiguous") {
        s.error("Credential source validation was inconclusive");
        return err(new ProxyError(`${ambiguousCredentialMessage(probe.value.status, probe.value.excerpt, ":\n  ")}\n  ${VALIDATION_ESCAPE}`));
    }
    s.stop("Credential source validated");
    return ok(probe.value);
}

/**
 * Offer the credential-source path for a detected helper setup. Opt-in: the user chooses a credential
 * command — pre-filled from their OWN settings, or from the ORG-MANAGED `managed-settings.json` as its
 * own explicitly-labeled choice, both always editable — the `ANTHROPIC_AUTH_TOKEN` env bearer (when
 * set), or declines to the static-key path. The managed helper is never run before the user has seen
 * and confirmed the exact command in the editable prompt. The chosen source is VALIDATED (run once +
 * the probe ladder) before it is returned; a DEFINITE probe failure (auth rejection, unreachable,
 * mint failure) reports the likely cause and returns `null` (falling back to the static key), while an
 * AMBIGUOUS outcome — a non-standard status like the 500-for-bad-token some gateways emit — shows the
 * endpoint's answer and lets the user save anyway rather than silently discarding a possibly-working
 * source. Returns the token-free `auth` block with the probe conclusion (listing ids for the model
 * pre-fill, the minted credential for later validation), or `null`.
 */
async function offerCredentialSource(
    direct: DirectConnectionInput,
    detection: CredentialHelperDetection,
): Promise<{ auth: ModelAuthConfig; probe: CredentialProbeResult } | null> {
    const options: { value: string; label: string }[] = [];
    if (detection.userHelperCommand !== null) {
        options.push({
            value: "command_prefill",
            label: `Use the credential command from ~/.claude/settings.json (${truncateCommand(detection.userHelperCommand)})`,
        });
    }
    if (detection.managedHelperCommand !== null) {
        options.push({
            value: "command_prefill_managed",
            label: `Use your organization's managed credential command (${truncateCommand(detection.managedHelperCommand)})`,
        });
    }
    options.push({ value: "command", label: "Run a credential command to mint a short-lived token" });
    if (detection.authTokenEnvSet) options.push({ value: "env_bearer", label: `Use ${ANTHROPIC_AUTH_TOKEN_VAR} from your environment (bearer)` });
    options.push({ value: "_skip", label: "Skip — use a static API key from the environment" });

    const chosen = await select("A credential-helper setup was detected. How should inflexa obtain the model token?", options);
    if (chosen === "_skip") return null;

    let auth: ModelAuthConfig;
    if (chosen === "env_bearer") {
        auth = { kind: "env", var: ANTHROPIC_AUTH_TOKEN_VAR, scheme: "bearer" };
    } else {
        const prefill =
            chosen === "command_prefill"
                ? (detection.userHelperCommand ?? "")
                : chosen === "command_prefill_managed"
                  ? (detection.managedHelperCommand ?? "")
                  : "";
        const command = (
            await promptText("Credential command (its stdout is the token — Claude Code apiKeyHelper compatible)", {
                defaultValue: prefill !== "" ? prefill : undefined,
                placeholder: prefill !== "" ? prefill : undefined,
                validate: (v) => (v.trim() === "" ? "Enter a command." : undefined),
            })
        ).trim();
        // Infer a scheme default and let the user override (the probe validates it either way): a personal
        // apiKeyHelper conventionally mints an `x-api-key`, while an ORG-MANAGED helper fronting an
        // enterprise gateway conventionally mints a short-lived OAuth access token sent as a Bearer — so
        // the managed choice lists bearer first. Our `select` has no initialValue; ordering IS the default.
        const schemeOptions = [
            { value: "x-api-key", label: "x-api-key header (a minted API key — apiKeyHelper default)" },
            { value: "bearer", label: "Authorization: Bearer (an OAuth / WIF / enterprise-gateway access token)" },
        ];
        if (chosen === "command_prefill_managed") schemeOptions.reverse();
        const chosenScheme = await select("How is the minted token sent on the wire?", schemeOptions);
        const scheme: CredentialScheme = chosenScheme === "bearer" ? "bearer" : "x-api-key";
        auth = { kind: "command", command, scheme };
    }

    const s = clackSpinner();
    s.start("Validating the credential source (may send one 1-token test message)");
    // The ping needs SOME model id; the provider-conventional default is the best guess, and a
    // model-not-found answer still passes (the probe asserts auth + routing, not the model). This offer
    // only runs on the anthropic wire, so a custom provider slug falls back to the anthropic family's
    // entry — the table stays the single home of conventional ids; the literal is an unreachable
    // backstop for the type system, not a real guess.
    const pingModel = conventionalDefaultModel(direct.provider) ?? conventionalDefaultModel("anthropic") ?? "unknown";
    const probe = await probeCredentialSource(direct, auth, pingModel);
    if (probe.isErr()) {
        s.error("Credential source validation failed");
        log.error(probe.error.message);
        log.warn("Not writing the credential source — falling back to a static API key. Re-run `inflexa setup` to try again.");
        return null;
    }
    if (probe.value.outcome === "ambiguous") {
        s.stop("Credential source validation was inconclusive");
        log.warn(
            `The endpoint answered the test message with HTTP ${probe.value.status}${probe.value.excerpt !== "" ? `:\n  ${probe.value.excerpt}` : "."}\n` +
                "Enterprise gateways often use non-standard statuses, so the source may still work.",
        );
        if (!(await confirm("Save the credential source anyway?"))) {
            log.warn("Not writing the credential source — falling back to a static API key. Re-run `inflexa setup` to try again.");
            return null;
        }
        return { auth, probe: probe.value };
    }
    s.stop("Credential source validated");
    return { auth, probe: probe.value };
}

/**
 * The seams {@link collectDirectModel} drives, injectable so the validation verdict mapping, the
 * re-prompt loop, and the save-anyway policy are unit-testable without clack or a network — mirrors
 * {@link selectDefaultModel}'s deps pattern. Production assembly: {@link collectDirectModelAtSetup}.
 */
export type DirectModelDeps = {
    /** The editable pre-fill (three-tier precedence, computed by the assembly); "" = no guess. */
    prefill: string;
    /** The id the credential probe already validated end-to-end, or null; a matching pick skips re-validation. */
    validatedModel: string | null;
    /** Prompt for the model id; `retryDetail` carries the endpoint's rejection to show above a re-prompt. */
    promptModel: (prefill: string, retryDetail: string | null) => Promise<string>;
    /** The protocol-shaped 1-token validation, or null when no credential is at hand (persist unvalidated). */
    validate: ((model: string) => Promise<MessagePingOutcome>) | null;
    /** The save-anyway decision for a validation outcome that neither passed nor definitely rejected. */
    confirmSave: (model: string, detail: string) => Promise<boolean>;
    /** Persist the id to BOTH user-facing agents. */
    writeBoth: (model: string) => Result<void, ConfigError>;
    warn: (message: string) => void;
    success: (message: string) => void;
};

/**
 * Collect and persist the direct connection's model id — the piece without which boot fails
 * `model_required`. The confirmed id is validated when a credential is at hand: a definite
 * model-not-found re-prompts with the endpoint's own rejection (endpoints often name their served ids
 * there); an outcome the validation cannot classify (auth-rejected, unreachable, non-standard status)
 * offers save-anyway — declining re-prompts; a pass — or no validation capability at all — persists to
 * BOTH agents (the cliproxy election's explicit-pick semantics). A write failure only warns: setup's
 * real work is already done, and the model-switch commands can persist the pick later. Gives the chosen id.
 */
export async function collectDirectModel(deps: DirectModelDeps): Promise<string> {
    let retryDetail: string | null = null;
    for (;;) {
        const model = (await deps.promptModel(deps.prefill, retryDetail)).trim();
        retryDetail = null;
        if (model === "") continue;
        if (deps.validate !== null && model !== deps.validatedModel) {
            const outcome = await deps.validate(model);
            if (outcome.kind === "model_not_found") {
                retryDetail = outcome.excerpt !== "" ? outcome.excerpt : "the endpoint reports it cannot serve this model";
                continue;
            }
            if (outcome.kind !== "pass") {
                const detail =
                    outcome.kind === "unreachable"
                        ? outcome.detail
                        : `HTTP ${outcome.status}${outcome.kind === "ambiguous" && outcome.excerpt !== "" ? `: ${outcome.excerpt}` : ""}`;
                if (!(await deps.confirmSave(model, detail))) continue;
            }
        }
        deps.writeBoth(model).match(
            () => deps.success(`Model "${model}" set for the chat and sandbox agents.`),
            (e) => deps.warn(`Could not save the model selection: ${e.type}. Set it later with the model-switch commands.`),
        );
        return model;
    }
}

/**
 * The model prompt's pre-fill (spec precedence): the top-RANKED listed id when the endpoint's listing
 * answered → the provider-conventional default → "" (free text, no guess). Pure, so the precedence is
 * unit-testable without a prompt or a network.
 */
export function directModelPrefill(listed: ModelCandidate[] | null, provider: string): string {
    const ranked = listed !== null && listed.length > 0 ? rankModelCandidates(listed) : [];
    return ranked[0] ?? conventionalDefaultModel(provider) ?? "";
}

/** One `/models` listing attempt for the static-key pre-fill; any failure (non-2xx, parse, network) degrades to null — never an error. */
async function fetchDirectListing(baseURL: string, protocol: ModelWireProtocol, cred: Credential): Promise<ModelCandidate[] | null> {
    try {
        const response = await fetchModelEndpoint(`${trimTrailing(baseURL, "/")}/models`, { method: "GET", headers: wireHeaders(cred, protocol) });
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return null;
        }
        const body = await readPrefix(response.body, LISTING_BODY_MAX_BYTES);
        const parsed = body.end === "whole" ? JSON.parseWith(body.text, probeModelsSchema) : null; // endpoint listing
        return parsed === null ? null : listedCandidates(parsed.data);
    } catch {
        return null;
    }
}

/**
 * The static environment key of `direct` under the conventional header of its protocol (`x-api-key` on the anthropic
 * wire, bearer on openai-compatible: what the SDK sends at chat time), or `null` when no variable holds a key. A key
 * that a header cannot carry gives the message of the refusal.
 */
function envKeyCredential(direct: DirectConnectionInput): Result<Credential | null, string> {
    const scheme: CredentialScheme = effectiveProtocol(direct) === "anthropic" ? "x-api-key" : "bearer";
    return resolveModelApiKey(direct.provider)
        .map((token) => (token === undefined ? null : { token, scheme }))
        .mapErr((refusal) => `Setup cannot use the key of the environment: ${modelApiKeyRefusalReason(refusal)}. Export the key again with no such character.`);
}

/**
 * Production assembly of {@link collectDirectModel} for the interactive direct path. The validation
 * credential is the probe's minted token when an auth block was configured (no second helper run), else
 * the static env key under the protocol's conventional header (`x-api-key` on the anthropic wire, bearer
 * on openai-compatible — what the SDK sends at chat time); absent both, the pick persists unvalidated
 * (boot and first chat surface problems actionably). Pre-fill precedence (spec): the endpoint's ranked
 * `/models` listing — from the probe, or one attempt of our own on the static-key path — then the
 * provider-conventional default, then empty free text.
 */
async function collectDirectModelAtSetup(direct: DirectConnectionInput, probe: CredentialProbeResult | null): Promise<void> {
    const protocol = effectiveProtocol(direct);
    const envCred = probe === null ? envKeyCredential(direct) : ok(null);
    if (envCred.isErr()) log.warn(envCred.error);
    const cred: Credential | null = probe?.cred ?? envCred.unwrapOr(null);

    let listed = probe !== null && probe.outcome === "pass" ? probe.listedModels : null;
    if (listed === null && probe === null && cred !== null) {
        listed = await fetchDirectListing(direct.baseURL, protocol, cred);
    }
    const prefill = directModelPrefill(listed, direct.provider);

    const model = await collectDirectModel({
        prefill,
        validatedModel: probe !== null && probe.outcome === "pass" ? probe.validatedModel : null,
        promptModel: async (pf, retryDetail) => {
            if (retryDetail !== null) log.error(`The endpoint rejected the model:\n  ${retryDetail}`);
            const entered = await promptText("Model id the endpoint serves (required for chat)", {
                defaultValue: pf !== "" ? pf : undefined,
                placeholder: pf !== "" ? pf : undefined,
                validate: (v) => (v.trim() === "" && pf === "" ? "Enter a model id." : undefined),
            });
            // Empty submit keeps the pre-filled default (the offerGatewayAdoption convention).
            return entered.trim() === "" ? pf : entered.trim();
        },
        validate:
            cred !== null
                ? async (model) => {
                      const s = clackSpinner();
                      s.start(`Validating "${model}" (sends one 1-token test message)`);
                      const outcome = await pingMessagesEndpoint(direct.baseURL, protocol, cred, model);
                      if (outcome.kind === "pass") s.stop(`Model "${model}" validated`);
                      else if (outcome.kind === "model_not_found") s.stop(`The endpoint does not serve "${model}"`);
                      else s.stop("Model validation was inconclusive");
                      return outcome;
                  }
                : null,
        confirmSave: async (model, detail) => {
            log.warn(`Could not confirm the model: ${detail}`);
            return confirm(`Save "${model}" anyway?`);
        },
        writeBoth: writeBothAgents,
        warn: (message) => log.warn(message),
        success: (message) => log.success(message),
    });
    // The pick lands on every role, the chat model included. Only the openai-compatible wire serves a model with a small window.
    if (protocol === "openai-compatible") {
        const tokens = await readContextWindow(direct.baseURL, cred === null ? {} : Object.fromEntries(wireHeaders(cred, protocol)), model, fetchModelEndpoint);
        const warning = contextWarning(model, tokens === null ? { type: "unknown" } : { type: "known", tokens });
        if (warning !== null) log.warn(warning);
    }
}

/**
 * What the direct endpoint answered, phrased for the operator who wrote the answer. Typed to EXCLUDE
 * `pass` so the compiler proves every failing outcome is described — the four of them are equally fatal
 * to an answered run, which is the whole point of the batch contract: there is no save-anyway confirm,
 * so an outcome nobody can classify is exactly as unprovisionable as a definite rejection.
 */
function directModelValidationDetail(outcome: Exclude<MessagePingOutcome, { kind: "pass" }>): string {
    switch (outcome.kind) {
        case "model_not_found":
            return outcome.excerpt !== "" ? `the endpoint does not serve it — ${outcome.excerpt}` : "the endpoint reports it cannot serve this model";
        case "auth_rejected":
            return `the endpoint rejected the credential (HTTP ${outcome.status})`;
        case "unreachable":
            return `could not reach ${outcome.url} — ${outcome.detail}`;
        case "ambiguous":
            return `HTTP ${outcome.status}${outcome.excerpt !== "" ? `: ${outcome.excerpt}` : ""}`;
        default: {
            const unhandled: never = outcome;
            throw new Error(`unhandled MessagePingOutcome: ${JSON.stringify(unhandled)}`);
        }
    }
}

/**
 * Adjudicate an ANSWERED direct model, pass-or-fail, WITHOUT writing anything. The credential is
 * assembled exactly as {@link collectDirectModelAtSetup} assembles it — the credential probe's minted
 * token when a source was configured (no second helper run), else the static env key under the
 * protocol's conventional header — and a model the probe already validated end-to-end is not re-pinged.
 *
 * Write-free is the point, not an implementation detail: everything the ping needs is known before the
 * connection is persisted, so the caller runs this FIRST and a rejected id leaves `config.json`
 * untouched. The alternative — write, then probe, then roll back — is remediation where prevention is
 * available, and a crash between the write and the rollback still strands the config.
 *
 * The contrast with the interactive prompt loop is deliberate: a prompt can re-ask, so a rejection there
 * is a re-prompt and an ambiguity is a save-anyway confirm. An ANSWER has nobody to re-ask, so every
 * non-pass outcome FAILS the run with the endpoint's own words — automation wants that failure at
 * provision time, not on the client's first chat. Without a credential, or under `--no-validate`, the id
 * is accepted unvalidated with a line that says so.
 */
async function validateAnsweredDirectModel(
    direct: DirectConnectionInput,
    model: string,
    probe: CredentialProbeResult | null,
    validate: boolean,
): Promise<Result<void, ProxyError>> {
    if (!validate) {
        log.warn(`Skipping the model validation (--no-validate): "${model}" is recorded UNVALIDATED — boot and the first chat remain the gate.`);
        return ok(undefined);
    }
    const protocol = effectiveProtocol(direct);
    const envCred = probe === null ? envKeyCredential(direct) : ok(null);
    if (envCred.isErr()) return err(new ProxyError(envCred.error));
    const cred: Credential | null = probe?.cred ?? envCred.value;
    const alreadyValidated = probe !== null && probe.outcome === "pass" && probe.validatedModel === model;

    if (cred === null) {
        // Today's documented contract for a connection with no resolvable credential: the pick persists
        // and the actionable failure lands at boot, where the user can act on it.
        log.warn(
            `No credential is resolvable yet, so "${model}" is recorded UNVALIDATED.\n` +
                `  Export ${MODEL_API_KEY_VAR} (or a provider-conventional key) and the first chat becomes the gate.`,
        );
    } else if (!alreadyValidated) {
        const s = clackSpinner();
        s.start(`Validating "${model}" (sends one 1-token test message)`);
        const outcome = await pingMessagesEndpoint(direct.baseURL, protocol, cred, model);
        if (outcome.kind !== "pass") {
            s.error(`Could not validate "${model}"`);
            return err(new ProxyError(`${modelRejectedMessage(model, outcome)}\n  ${VALIDATION_ESCAPE}`));
        }
        s.stop(`Model "${model}" validated`);
    }
    return ok(undefined);
}

/**
 * The answer of an endpoint to a credential test that is neither a pass nor a rejection: an answer has nobody to ask,
 * thus it fails. `excerptLead` goes before a body excerpt: the terminal puts the excerpt on its own indented line.
 */
function ambiguousCredentialMessage(status: number, excerpt: string, excerptLead: string): string {
    return `The endpoint answered the credential test with HTTP ${status}${excerpt !== "" ? `${excerptLead}${excerpt}` : "."}`;
}

/** Why an answered model did not pass its message ping. */
function modelRejectedMessage(model: string, outcome: Exclude<MessagePingOutcome, { kind: "pass" }>): string {
    return `The endpoint did not validate the model "${model}": ${directModelValidationDetail(outcome)}.`;
}

/**
 * Why a direct write changed nothing: a probe did not pass, the server state refused the change before the first
 * write, or the store or the config refused the write.
 */
export type DirectWriteError =
    | { readonly type: "rejected"; readonly message: string }
    /** The endpoint lists no models, or the ping of a listed one proves nothing, thus the write needs a `model` to prove the credential. */
    | { readonly type: "model_required"; readonly message: string }
    | { readonly type: "refused"; readonly message: string }
    | { readonly type: "write_failed"; readonly message: string };

/** The network and the credential store of {@link writeProbedDirectConnection}. Tests replace each one. */
export type DirectWriteOpts = {
    readonly doFetch: (url: string, init: RequestInit) => Promise<Response>;
    readonly store: Pick<SecretStore, "read" | "write" | "remove">;
};

/** The production {@link DirectWriteOpts}. */
export const DEFAULT_DIRECT_WRITE_OPTS: DirectWriteOpts = { doFetch: fetchModelEndpoint, store: createCredentialStore() };

/** What one change of the connection reads from its caller: when to stop, and if the state still permits the first write. */
export type ConnectionChangeCall = {
    /** Aborts when the client goes away. */
    readonly signal: AbortSignal;
    /** Why the change must not write now, or `null`. A boot can start while the probes run. */
    readonly refusal: () => string | null;
};

/**
 * The limit of the requests of one direct write: the listing and the message pings. A cold model can take tens of
 * seconds to answer its first message, and an endpoint that never answers must not hold the write past this limit.
 */
const DIRECT_WRITE_PROBE_TIMEOUT_MS = 90_000;

/** The limit of the helper command of one direct write. The write holds the one connection change of the server. */
const DIRECT_WRITE_COMMAND_TIMEOUT_MS = 60_000;

/**
 * Write a direct connection after its probes pass, with no terminal output: the write of the setup route of the
 * server. It runs the probe ladder of {@link probeCredentialSource} on the credential, then the message ping on the
 * model, under the answers contract: an ambiguous answer fails. With no model, the listing must give models, and a ping
 * of the first one must prove the credential ({@link unprovenCredential}). A key goes into the credential store only after the
 * probes pass, then one config write saves the connection and the choice of each agent ({@link DirectModelPin}). A failed config write puts the old
 * stored key back, because the old connection can read it. A helper command removes a stored key, because no source
 * reads it after the write. The key is in no message: the message ping takes it out of the excerpt of an error body, and
 * the message of a failed helper command holds no output of the command.
 */
export async function writeProbedDirectConnection(
    input: DirectConnectionBody,
    call: ConnectionChangeCall,
    opts: DirectWriteOpts = DEFAULT_DIRECT_WRITE_OPTS,
): Promise<Result<boolean, DirectWriteError>> {
    const direct: DirectConnectionInput = { provider: input.provider, baseURL: input.baseURL, protocol: input.protocol };
    const protocol = effectiveProtocol(direct);
    const rejected = (message: string): Result<never, DirectWriteError> => err({ type: "rejected", message });

    const resolved = await resolveDirectCredential(input.credential, direct, protocol);
    if (resolved.isErr()) return rejected(resolved.error);
    const { auth, credential } = resolved.value;

    // The limit of the requests starts after the helper command, which has a limit of its own. An abort reads as an
    // endpoint that did not answer, and nothing is written.
    const deadline = AbortSignal.any([call.signal, AbortSignal.timeout(DIRECT_WRITE_PROBE_TIMEOUT_MS)]);
    const doFetch = (url: string, init: RequestInit): Promise<Response> => opts.doFetch(url, { ...init, signal: deadline });
    const probe = await probeCredential(input.baseURL, protocol, credential, input.model, doFetch);
    if (probe.isErr()) return rejected(probe.error.message);
    if (probe.value.outcome === "ambiguous") return rejected(ambiguousCredentialMessage(probe.value.status, probe.value.excerpt, ": "));
    if (input.model === undefined) {
        const listed = probe.value.listedModels?.[0];
        if (listed === undefined) return err({ type: "model_required", message: "The endpoint lists no models. Send a model, which proves the credential." });
        // Some endpoints list their models for any key, thus only a message shows a key that the endpoint refuses.
        const ping = await pingMessagesEndpoint(input.baseURL, protocol, credential, listed.id, doFetch);
        const unproven = unprovenCredential(ping, listed.id, credential, input.baseURL);
        if (unproven !== null) return err(unproven);
    } else if (probe.value.validatedModel !== input.model) {
        const ping = await pingMessagesEndpoint(input.baseURL, protocol, credential, input.model, doFetch);
        if (ping.kind !== "pass") return rejected(modelRejectedMessage(input.model, ping));
    }

    const refused = call.refusal();
    if (refused !== null) return err({ type: "refused", message: refused });
    const replacesStoredKey = configuredStoredKey();
    const storeFailed = (cause: unknown): DirectWriteError => ({ type: "write_failed", message: `The credential store failed: ${messageOf(cause)}.` });
    let previousKey: string | undefined;
    if (input.credential.kind === "key") {
        const previous = await ResultAsync.fromPromise(opts.store.read(MODEL_KEY_ACCOUNT), storeFailed);
        if (previous.isErr()) return err(previous.error);
        previousKey = previous.value;
        const stored = await ResultAsync.fromPromise(opts.store.write(MODEL_KEY_ACCOUNT, modelKeyValue(direct, input.credential.key)), storeFailed);
        if (stored.isErr()) {
            // The Keychain can hold the new value when the cleanup of the file after it fails.
            await restoreStoredModelKey(opts.store, previousKey);
            return err(stored.error);
        }
    }
    // The store write awaits, and a boot can start in that time. The config write that follows has no await.
    const refusedLate = call.refusal();
    if (refusedLate !== null) {
        if (input.credential.kind === "key") await restoreStoredModelKey(opts.store, previousKey);
        return err({ type: "refused", message: refusedLate });
    }
    const written = writeDirectConnection({ ...direct, auth }, { model: input.model, keepPins: true });
    if (written.isErr()) {
        if (input.credential.kind === "key") await restoreStoredModelKey(opts.store, previousKey);
        return err({ type: "write_failed", message: `The model connection could not be saved: ${written.error.type}.` });
    }
    if (auth.kind !== "stored" && replacesStoredKey) await removeStoredModelKey(opts.store);
    return ok(written.value);
}

/**
 * Why a ping of `model`, which the endpoint listed and no person selected, does not prove the credential, or `null`. A
 * gateway can look for the model before it reads the credential, a 403 can refuse only this model, and each other status
 * says nothing of the credential. Thus the client must then send a model, whose own ping decides.
 */
function unprovenCredential(ping: MessagePingOutcome, model: string, credential: Credential, baseURL: string): DirectWriteError | null {
    switch (ping.kind) {
        case "pass":
            return null;
        case "unreachable":
            return { type: "rejected", message: modelRejectedMessage(model, ping) };
        case "auth_rejected":
            if (ping.status !== 403) return { type: "rejected", message: credentialRejectedMessage(ping.status, credential.scheme, baseURL) };
            return { type: "model_required", message: `${modelRejectedMessage(model, ping)} Send a model that this credential can use.` };
        case "model_not_found":
        case "ambiguous":
            return { type: "model_required", message: `${modelRejectedMessage(model, ping)} Send a model, which proves the credential.` };
        default: {
            const unhandled: never = ping;
            throw new Error(`unhandled MessagePingOutcome: ${JSON.stringify(unhandled)}`);
        }
    }
}

/**
 * The config `auth` of the credential of a direct body, and the credential that its requests send. A key gives
 * `{ kind: "stored", scheme }`, where an absent scheme is `x-api-key` for the `anthropic` protocol, else `bearer`. A
 * command runs one time, with the limit of a write. Gives the reason of a command that produced no token, with no text
 * that the command printed.
 */
async function resolveDirectCredential(
    body: DirectCredentialBody,
    direct: DirectConnectionInput,
    protocol: ModelWireProtocol,
): Promise<Result<{ auth: ModelAuthConfig; credential: Credential }, string>> {
    if (body.kind === "key") {
        const scheme = body.scheme ?? (protocol === "anthropic" ? "x-api-key" : "bearer");
        return ok({ auth: { kind: "stored", scheme }, credential: { token: body.key, scheme } });
    }
    const { command, scheme, format, ttlMs } = body;
    const auth: ModelAuthConfig = { kind: "command", command, scheme, format, ttlMs };
    const minted = await createCredentialSource(auth, { ...modelKeySourceOpts(direct), commandTimeoutMs: DIRECT_WRITE_COMMAND_TIMEOUT_MS }).get();
    if (minted.isErr()) return err(`The credential command did not produce a token: ${credentialErrorMessage(minted.error, "hide")}.`);
    return ok({ auth, credential: minted.value });
}

/**
 * List the models of a direct connection before its write, with no terminal output: the models route of the server.
 * The credential resolves as for {@link writeProbedDirectConnection}, and the listing is the one of the saved
 * connection. A listing that fails is an ordinary answer with its reason. Gives the reason of a helper command that
 * produced no token as an err. Nothing is written: no config, and no credential store. `signal` aborts the requests
 * when the client goes away.
 */
export async function listDirectConnectionModels(input: ConnectionModelsBody, signal: AbortSignal): Promise<Result<ModelList, string>> {
    const direct: DirectConnectionInput = { provider: input.provider, baseURL: input.baseURL, protocol: input.protocol };
    const protocol = effectiveProtocol(direct);
    const resolved = await resolveDirectCredential(input.credential, direct, protocol);
    if (resolved.isErr()) return err(resolved.error);
    return ok(modelListOf(await listEndpointModels({ ...direct, protocol }, resolved.value.auth, resolved.value.credential, signal)));
}

/** Put back the stored key of before a write that failed. A failure only logs: the write already failed with its own reason. */
async function restoreStoredModelKey(store: Pick<SecretStore, "write" | "remove">, previous: string | undefined): Promise<void> {
    const restored = await ResultAsync.fromPromise(
        previous === undefined ? store.remove(MODEL_KEY_ACCOUNT) : store.write(MODEL_KEY_ACCOUNT, previous),
        (cause) => cause,
    );
    if (restored.isErr()) getLogger("setup").warn({ err: restored.error }, "the stored model key of before the write could not be put back");
}

/**
 * True when the config names a stored key as the credential of its connection. Only a write that replaces such a
 * connection removes the key, thus a write on a machine with no stored key never touches the store.
 */
function configuredStoredKey(): boolean {
    // The raw `auth` kind, with no parse: a write repairs a block that does not parse, and the key of that block must
    // go with it. A sibling of the connection does not count either.
    const connection = recordOrEmpty(recordOrEmpty(readConfig().models).connection);
    return recordOrEmpty(connection.auth).kind === "stored";
}

/** Remove the stored key of the model connection. A failure only logs: the key stays unread, and the next write replaces it. */
async function removeStoredModelKey(store: Pick<SecretStore, "remove">): Promise<void> {
    const removed = await ResultAsync.fromPromise(store.remove(MODEL_KEY_ACCOUNT), (cause) => cause);
    if (removed.isErr()) getLogger("setup").warn({ err: removed.error }, "the stored model key could not be removed");
}

/**
 * Record the cliproxy connection's provider slug from the account kind just authenticated (see
 * {@link OAUTH_ACCOUNTS}). Re-authenticating a different account kind rewrites the slug. Spread-preserving
 * like {@link writeDirectConnection}. Returns the write Result so the caller consumes it (a failure here
 * is a warning, not a setup-aborting error — the login itself succeeded). A saved cliproxy connection keeps its other
 * fields, for example the timeouts: each cliproxy connection reaches the same local proxy. Gives whether the record
 * changed a value of the `models` block.
 */
export function recordCliproxyProvider(kind: OAuthAccountKind): Result<boolean, ConfigError> {
    const read = readConfigForWrite();
    if (read.isErr()) return err(read.error);
    const config = read.value;
    // See writeDirectConnection: `config.models` is `unknown`, spread as a record to keep siblings.
    const models = recordOrEmpty(config.models);
    const saved = modelConnectionSchema.safeParse(models.connection);
    // A saved block that does not parse is not kept, thus the record repairs it. The raw block is kept, because the
    // parse drops a key that the schema does not declare.
    const kept = saved.success && saved.data.mode === "cliproxy" ? recordOrEmpty(models.connection) : {};
    const connection = { ...kept, mode: "cliproxy", provider: OAUTH_ACCOUNTS[kind].slug };
    // A model id names a model of one account or endpoint, and the boot trusts it. Thus a change of the account drops each
    // id and keeps Auto, and the setup step `models` asks for a choice again. Auto is no choice of a direct connection.
    const before = resolveModelConnection();
    const { agents, ...rest } = models;
    if (recordOrEmpty(models.connection).mode === "direct") return writeModels(config, models, { ...rest, connection });
    const sameAccount = before.configError !== undefined || before.provider === connection.provider;
    if (agents === undefined || sameAccount) return writeModels(config, models, { ...models, connection });
    const auto = Object.fromEntries(Object.entries(recordOrEmpty(agents)).filter(([, choice]) => choice === null));
    return writeModels(config, models, { ...rest, connection, agents: auto });
}

// --- proxy runtime ---------------------------------------------------------

/**
 * The image runs `./CLIProxyAPI` from WORKDIR /CLIProxyAPI (see upstream
 * Dockerfile); these are the in-container paths the binary reads.
 */
const CONTAINER_BINARY = "./CLIProxyAPI";
const CONTAINER_CONFIG_PATH = "/CLIProxyAPI/config.yaml";
const CONTAINER_AUTH_DIR = "/root/.cli-proxy-api";

/**
 * Map a recorded connection provider slug back to the account kind that logs into it — the inverse of the
 * `slug` of {@link OAUTH_ACCOUNTS}, and legitimate for the same reason that slug is: it connects two CONFIGURED
 * facts (the slug setup recorded at login time, the account kind that recorded it), deriving nothing.
 * Total only over slugs we wrote; anything else (absent, a hand-edited value) yields `undefined` and
 * callers fall back to the interactive chooser / generic wording.
 */
export function providerKindForSlug(slug: string | undefined): OAuthAccountKind | undefined {
    if (!slug) return undefined;
    return OAUTH_ACCOUNT_KINDS.find((kind) => OAUTH_ACCOUNTS[kind].slug === slug);
}

/**
 * Expected, user-actionable failures. Callers print `.message` and exit rather
 * than dumping a stack.
 */
export class ProxyError extends Error {
    /**
     * @param signInRequired true when the provider login is absent or dead and no prompt could ask for it. An
     *   interactive `inflexa up` repairs it, thus the server boot reports it as `sign_in_required`.
     */
    constructor(
        message: string,
        readonly signInRequired: boolean = false,
    ) {
        super(message);
    }
}

// --- container plumbing ----------------------------------------------------
//
// The proxy's auth login flow runs as a throwaway `--rm` container, not a
// compose service (it's interactive and short-lived). Config writing and auth
// checking don't use containers at all.

function volumeArgs(rt: ContainerRuntime): string[] {
    return ["-v", rt.mountArg(env.cliproxyConfigPath, CONTAINER_CONFIG_PATH), "-v", rt.mountArg(env.cliproxyAuthDir, CONTAINER_AUTH_DIR)];
}

// --- authentication --------------------------------------------------------

/**
 * The fields that setup reads from a credential file of the proxy. A field of an unknown shape reads as absent.
 * `disabled` is operator-set (upstream documents it as "intentionally disabled by operator"), so it is a legitimate
 * static signal of presence; everything else in the file is refresh-lifecycle state that must NOT gate presence — in
 * particular `expired`, which goes stale every 8 hours by design while the running proxy refreshes it. `type` and
 * `email` only name the account. The proxy container writes the file and the email goes to a client, thus an email
 * that is not one short address reads as absent.
 */
const credentialFileSchema = z.object({
    type: z.string().optional().catch(undefined),
    email: z.email().max(254).optional().catch(undefined),
    disabled: z.boolean().optional().catch(undefined),
});

/** What the credential directory of the proxy holds. */
export type ProviderCredentials = {
    /** True when a usable provider credential is present: see {@link hasProviderCredential}. */
    readonly present: boolean;
    /** The email of the account of the asked kind, or `null`. */
    readonly email: string | null;
};

/**
 * Read the credential directory `dir` of the proxy one time: whether a usable credential is present, and the email of
 * the account of `kind`. The email is the `email` of the first enabled credential file whose `type` is the credential
 * type of `kind`, in name order. It is `null` when no such file names one, because a vendor can leave the email out,
 * and when `kind` is `undefined`.
 */
export async function readProviderCredentials(dir: string, kind: OAuthAccountKind | undefined): Promise<ProviderCredentials> {
    // A missing/unreadable dir is the ordinary never-logged-in state — in-band absence, not an error.
    const names = await readdir(dir).then(
        (entries) => entries.filter(isCredentialFileName).sort(),
        () => [],
    );
    let present = false;
    for (const name of names) {
        const parsed = await readFile(join(dir, name), "utf8").then(
            (text) => JSON.parseWith(text, credentialFileSchema),
            () => null,
        );
        if (parsed?.disabled === true) continue;
        present = true;
        if (kind === undefined) break;
        if (parsed?.type === OAUTH_ACCOUNTS[kind].credentialType && parsed.email !== undefined) return { present, email: parsed.email };
    }
    return { present, email: null };
}

/**
 * Whether a usable provider credential is present in `dir`. Structural only: the vendor also writes a
 * `logs/` subdirectory into the auth dir, so "any non-dot entry" overcounts — only `*.json` entries
 * are credentials. Validity is deliberately NOT judged here: a dead refresh token leaves no trace in
 * the file (the vendor persists no failure state), so the launch-time probe is the sole authority on
 * whether the credential still works. An unreadable or unparseable credential file counts as present
 * for the same reason — refusing it here would lock the user into a re-login the probe could have
 * proven unnecessary.
 */
export async function hasProviderCredential(dir: string): Promise<boolean> {
    return (await readProviderCredentials(dir, undefined)).present;
}

async function isAuthenticated(): Promise<boolean> {
    return hasProviderCredential(env.cliproxyAuthDir);
}

/** True when the output of the engine says that a different program holds a port that a container publishes. */
function isPortInUse(output: string): boolean {
    const lowered = output.toLowerCase();
    return lowered.includes("port is already allocated") || lowered.includes("address already in use");
}

/**
 * True when the output of the engine says that a different program holds the host port `port`. Docker and Podman with
 * rootlessport name the loopback address that the compose file publishes, for example `127.0.0.1:8434`. Podman with
 * pasta names `bind port 8434 (`. A container port, for example the `:5432` after the host port, is not a match.
 */
function holdsPort(output: string, port: number): boolean {
    if (!isPortInUse(output)) return false;
    if (output.includes(`bind port ${port} (`)) return true;
    const published = `${LOOPBACK_HOST}:${port}`;
    for (let at = output.indexOf(published); at !== -1; at = output.indexOf(published, at + 1)) {
        const next = output.charAt(at + published.length);
        if (next < "0" || next > "9") return true;
    }
    return false;
}

/**
 * The value of `name` when the query holds it exactly one time, else `null`. A server can read a repeated parameter as
 * its last value, and `get` gives the first, thus a repeated client id or redirect is no authorization request.
 */
function onlyValue(params: URLSearchParams, name: string): string | null {
    const values = params.getAll(name);
    return values.length === 1 ? (values[0] ?? null) : null;
}

/** Whether `text` is the authorization request of `kind` (the `authorize` of {@link OAUTH_ACCOUNTS}). */
function isAuthorizeUrl(text: string, kind: OAuthAccountKind): boolean {
    if (!URL.canParse(text)) return false;
    const url = new URL(text);
    const account = OAUTH_ACCOUNTS[kind];
    return (
        `${url.origin}${url.pathname}` === account.authorize.endpoint &&
        onlyValue(url.searchParams, "client_id") === account.authorize.clientId &&
        onlyValue(url.searchParams, "redirect_uri") === `http://localhost:${account.callbackPort}${account.authorize.redirectPath}`
    );
}

/** The last lines of the output of the login container that a failed login prints. The rest stays out of the terminal. */
const LOGIN_OUTPUT_TAIL_LINES = 40;

/** The characters (code points) that the tail keeps of one line. A caller of the callback port sets the length of a line. */
const LOGIN_OUTPUT_LINE_CHARS = 2048;

/**
 * The saved lines that the login core keeps, the last ones. The proxy prints one; a caller of the callback port can
 * print more, and each kept one costs one `lstat` after the exit.
 */
const LOGIN_SAVED_LINES = 16;

/**
 * The start of the line that each login of the proxy prints when it saved a credential, followed by the path of the
 * file in the container (`Authentication saved to /root/.cli-proxy-api/<name>.json`). A failed
 * login prints no such line and exits 0 all the same.
 */
const SAVED_CREDENTIAL_LINE = "Authentication saved to ";

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- Matches one character of the Unicode general category Cf (format): the bidi marks, overrides, and isolates, the zero-width characters, and the tag characters. A string form must list each code point of the category, and the category grows with each Unicode version.
const FORMAT_CHARACTER = /^\p{Cf}$/u;

/**
 * `line` as the tail keeps it: each control character removed (C0 but the tab, DEL, and C1), each format character
 * (bidi marks and overrides, zero-width characters) and line separator removed, and at most
 * {@link LOGIN_OUTPUT_LINE_CHARS} whole characters. The tail of the output reaches the terminal and the GUI, and a
 * caller of the callback port can put bytes into it through the `error` parameter, which the proxy prints raw. A
 * terminal acts on ESC, BEL, and a C1 control such as CSI, and a bidi override changes the order of the text.
 */
function tailLine(line: string): string {
    let kept = "";
    let count = 0;
    for (const char of line) {
        if (count === LOGIN_OUTPUT_LINE_CHARS) break;
        const code = char.codePointAt(0) ?? 0;
        if (code !== 0x09 && (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f))) continue;
        if (code === 0x2028 || code === 0x2029 || FORMAT_CHARACTER.test(char)) continue;
        kept += char;
        count += 1;
    }
    return kept;
}

/**
 * The stamp of each credential file in `dir`. The proxy saves a credential through a temp file and a rename, thus a
 * save gives the file a new stamp, and a file that no save touched keeps its stamp. `lstat` reads the stamp also of a
 * file that a rootful engine owns as root with mode 0600, which the host user cannot read.
 */
async function credentialStamps(dir: string): Promise<Result<Set<string>, string>> {
    // Each read that fails is an err, never an empty entry: a stamp that is absent reads as "new", which would turn the
    // check into "a file of that name exists".
    const names = await ResultAsync.fromPromise(readdir(dir), messageOf);
    if (names.isErr()) return err(names.error);
    const stamps = new Set<string>();
    for (const name of names.value) {
        if (!isCredentialFileName(name)) continue;
        const info = await ResultAsync.fromPromise(lstat(join(dir, name)), (cause) => cause);
        // A file that the serving proxy removed between the two reads has no stamp, which is correct.
        if (info.isErr() && errnoCode(info.error) === "ENOENT") continue;
        if (info.isErr()) return err(messageOf(info.error));
        stamps.add(stampOf(info.value));
    }
    return ok(stamps);
}

function stampOf(info: { ino: number; mtimeMs: number; size: number }): string {
    return `${info.ino}:${info.mtimeMs}:${info.size}`;
}

/**
 * Whether the login saved the credential that its output names: a credential file name, a regular file in the
 * credential dir, and a stamp that no file had before the login. The line alone is no proof: the callback port is open
 * to each local process, and the proxy prints the `error` parameter of a callback request raw, thus a caller can put the
 * line into the output. A caller that cannot write the credential dir cannot make a new stamp. The stamp is compared
 * with each stamp of before, not with the one of the same spelling: on a file system that ignores case (APFS, NTFS), or
 * through a Windows short name, a different spelling opens an earlier file, which keeps its inode.
 */
async function savedByLogin(name: string, before: ReadonlySet<string>): Promise<boolean> {
    if (!isCredentialFileName(name)) return false;
    const info = await lstat(join(env.cliproxyAuthDir, name)).catch(() => null);
    return info !== null && info.isFile() && !before.has(stampOf(info));
}

/** Whether one of `names` is a credential that the login saved ({@link savedByLogin}). */
async function anySavedByLogin(names: readonly string[], before: ReadonlySet<string>): Promise<boolean> {
    for (const name of names) if (await savedByLogin(name, before)) return true;
    return false;
}

/**
 * The message of a login container that exited with `code`, with the tail of its output. A callback port that a
 * different process holds is named: the engine refuses the publish and gives only exit code 125, and the
 * reason is in the output.
 */
export function describeLoginFailure(label: string, code: number, output: readonly string[], port: number): string {
    const tail = output.slice(-LOGIN_OUTPUT_TAIL_LINES).join("\n").trim();
    // The proxy exits 0 also when its login fails, thus an exit 0 here is a login that saved no credential.
    const lines = [code === 0 ? `${label} login wrote no credential.` : `${label} login failed (exit code ${code}).`];
    if (isPortInUse(tail)) {
        lines.push(
            `The callback port ${port} is in use on this machine. Stop the process that holds it (\`lsof -i :${port}\` shows it), or an old login container (\`docker ps\`), then retry.`,
        );
    }
    if (tail !== "") lines.push("The output of the login container:", tail);
    return lines.join("\n");
}

/** Why a provider login gave no credential: one message for a person, with the tail of the output of the container. */
export type ProviderLoginError = { readonly message: string };

/** What the login core reports, and what stops it. */
export type ProviderLoginOpts = {
    /** Called one time, when the login container prints the authorization URL. `callback` is the redirect of the vendor. */
    readonly onAuthorize: (authUrl: string, callback: URL) => void | Promise<void>;
    /** Stops the login container. */
    readonly signal?: AbortSignal;
};

/**
 * The redirect of the OAuth flow of a provider: `http://localhost:<port>/`, the RedirectURI constants of the Codex and
 * Claude flows of the vendor. The login publishes the port on 127.0.0.1 of this machine only.
 */
export function providerCallbackUrl(provider: OAuthAccountKind): URL {
    return new URL(`http://localhost:${OAUTH_ACCOUNTS[provider].callbackPort}/`);
}

/**
 * Run the proxy's OAuth flow in a throwaway container, with no terminal output: the login core of `inflexa setup`,
 * `inflexa up`, and the sign-in route of the server. Pipes stdout/stderr to extract the auth URL (no `-t` — the
 * `--no-browser` mode doesn't need a PTY, it just prints a URL and waits for the HTTP callback on the published
 * port). Gives ok only for a real success, thus a caller records the provider fact only then: the proxy exits 0 also
 * when its login fails (each `Do*Login` logs the error and returns), so the success is an exit 0 whose output names
 * the credential file that it saved ({@link SAVED_CREDENTIAL_LINE}), and that file is new or changed
 * ({@link savedByLogin}). The line ties the change to this container: the serving proxy also changes the folder when
 * it refreshes a credential.
 *
 * The container gets no stdin. The vendor reads a pasted URL from its own stdin after 15 s, but its prompt has no
 * line end, and two readers of one terminal take turns at random. The caller delivers a paste to the published port.
 */
export async function loginProvider(rt: ContainerRuntime, provider: OAuthAccountKind, opts: ProviderLoginOpts): Promise<Result<void, ProviderLoginError>> {
    // The login container bind-mounts the proxy config file (file-typed) and the auth dir
    // (directory-typed) via volumeArgs. Provision those sources through the shared seam BEFORE the engine
    // runs, structurally here rather than trusting each caller to have done it: an absent config path
    // would otherwise be manufactured by the engine as a directory, wedging every later write to it with
    // EISDIR. writeProxyConfig heals an empty manufactured directory, writes the config when absent,
    // ensures the auth dir (0700), and refuses a non-empty occupant — exactly the two mounts this
    // container needs, and no more (it does not touch the Postgres data dir). Idempotent, so a caller that
    // already provisioned pays only a re-stat.
    const provisioned = await writeProxyConfig();
    if (provisioned.isErr()) return err({ message: formatInfraStateError(provisioned.error) });
    const before = await credentialStamps(env.cliproxyAuthDir);
    if (before.isErr()) return err({ message: `The ${OAUTH_ACCOUNTS[provider].label} login could not list the credential folder: ${before.error}` });

    const port = OAUTH_ACCOUNTS[provider].callbackPort;
    // Loopback-only: publish the OAuth callback port where only this host can reach it, never the LAN. A remote/SSH
    // login still works — the SSH local-forward targets 127.0.0.1 on this host, which is the loopback bind.
    const publish = ["-p", `${LOOPBACK_HOST}:${port}:${port}`];
    // The login container runs the same pinned image as the compose proxy service (PROXY_IMAGE).
    // A name, thus a stop can reach the container through the engine and not only the engine client.
    const name = `inflexa-login-${provider}-${randomUUIDv7()}`;
    const args = [
        "run",
        "--rm",
        "--name",
        name,
        ...volumeArgs(rt),
        ...publish,
        PROXY_IMAGE,
        CONTAINER_BINARY,
        OAUTH_ACCOUNTS[provider].loginFlag,
        "--no-browser",
    ];

    // A function, not a read of the field: the compiler keeps the narrowing of a read across an `await`.
    const aborted = (): boolean => opts.signal?.aborted === true;
    if (aborted()) return err({ message: `The ${OAUTH_ACCOUNTS[provider].label} login stopped before it started.` });
    assertOwnStack();
    const spawned = Result.fromThrowable(
        () => Bun.spawn({ cmd: [rt.bin, ...args], stdin: "ignore", stdout: "pipe", stderr: "pipe" }),
        (cause): ProviderLoginError => ({ message: `The ${OAUTH_ACCOUNTS[provider].label} login could not start ${rt.bin}: ${messageOf(cause)}` }),
    )();
    if (spawned.isErr()) return err(spawned.error);
    const proc = spawned.value;
    // A SIGTERM to the engine client does not always reach the process of the container, and a container that outlives
    // it keeps the fixed callback port. Thus the stop removes the container through the engine first: `rm -f` also
    // removes a container that the client made but did not start, which `--rm` never removes. A SIGKILL of the client
    // follows, thus `proc.exited` settles also when the engine cannot answer: a client can ignore SIGTERM, and the
    // client has nothing to end in order after the engine removal.
    const stop = (): void => {
        // A failed engine removal changes nothing here: the kill of the client below is the fallback.
        void capture(rt, ["rm", "-f", name], { timeoutMs: ENGINE_QUERY_TIMEOUT_MS })
            .catch(() => undefined)
            .finally(() => proc.kill("SIGKILL"));
    };
    opts.signal?.addEventListener("abort", stop, { once: true });

    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- Finds each http or https URL in a line that the login container prints. A URL runs to the first white space, quote, or angle bracket. A string form (find each `http://` or `https://`, then take characters up to one of those) needs a scan loop with a stop set, which is longer than the pattern.
    const urlPattern = /https?:\/\/[^\s"'<>]+/g;
    // An object, not a `let`: `scanStream` sets it across awaits, and control-flow analysis would narrow a bare
    // `let` back to its first value at the reads below.
    // Each saved line counts, not only the last one: a caller of the callback port can print a line after the real one.
    const seen: { url: boolean; savedFiles: string[] } = { url: false, savedFiles: [] };
    const output: string[] = [];

    function readLine(line: string): void {
        output.push(tailLine(line));
        if (output.length > LOGIN_OUTPUT_TAIL_LINES) output.shift();
        if (line.startsWith(SAVED_CREDENTIAL_LINE)) {
            seen.savedFiles.push(posix.basename(line.slice(SAVED_CREDENTIAL_LINE.length).trim()));
            if (seen.savedFiles.length > LOGIN_SAVED_LINES) seen.savedFiles.shift();
        }
    }

    async function scanStream(stream: ReadableStream<Uint8Array>): Promise<void> {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
                readLine(line);
                if (seen.url) continue;
                const authUrl = line.match(urlPattern)?.findLast((url) => isAuthorizeUrl(url, provider));
                if (authUrl === undefined) continue;
                seen.url = true;
                // The parsed form, not the printed bytes: `href` percent-encodes each control byte and each character
                // outside ASCII, which a caller of the callback port can put into the query of a URL that passes the check.
                await opts.onAuthorize(new URL(authUrl).href, providerCallbackUrl(provider));
            }
        }
        if (buffer !== "") readLine(buffer);
    }

    const scanPromise = Promise.all([scanStream(proc.stdout), scanStream(proc.stderr)]);
    const code = await proc.exited;
    await scanPromise;
    opts.signal?.removeEventListener("abort", stop);
    // An abort in the first moments can remove the container before the engine makes it. The client is gone now, thus
    // a removal after it reaches each container that the client made. A failed removal changes nothing here.
    if (code !== 0 && aborted()) await capture(rt, ["rm", "-f", name], { timeoutMs: ENGINE_QUERY_TIMEOUT_MS }).catch(() => undefined);

    // Exit code 0 wins over an abort in the same moment: the credential file exists, and the caller must record it.
    if (code === 0 && (await anySavedByLogin(seen.savedFiles, before.value))) return ok(undefined);
    if (aborted()) return err({ message: `The ${OAUTH_ACCOUNTS[provider].label} login stopped.` });
    return err({ message: describeLoginFailure(OAUTH_ACCOUNTS[provider].label, code, output, port) });
}

/**
 * The terminal flow of {@link loginProvider}: a spinner, the URL on a plain line and on the clipboard, the SSH
 * forward command, and the paste of a callback URL. Returns whether the login succeeded.
 *
 * Over SSH the browser runs on a different computer, and its redirect to `localhost:<port>` reaches that
 * computer, not this one. Two paths serve that person: the `ssh -L` command for the callback port, printed
 * before the URL, and a paste of the URL that the browser failed to load. The paste goes to the published port
 * of this machine, where the callback server of the container listens on each interface.
 */
async function runProviderLogin(rt: ContainerRuntime, provider: OAuthAccountKind): Promise<boolean> {
    const s = clackSpinner();
    s.start(`Authenticating ${OAUTH_ACCOUNTS[provider].label}`);
    // An object, not a `let`: the callback sets it, and control-flow analysis would narrow a bare `let` back to its
    // first value at the reads below.
    const shown: { stopPaste: (() => void) | null } = { stopPaste: null };

    const login = await loginProvider(rt, provider, {
        onAuthorize: async (authUrl, callback) => {
            s.stop(`${OAUTH_ACCOUNTS[provider].label} — open this URL in your browser`);
            // The vendor prints its own tunnel command, but it names `root@` and the address of the
            // container. This one names the user and the address of this session.
            if (terminalEnv.sshConnection !== null) {
                note(sshForwardCommand(OAUTH_ACCOUNTS[provider].callbackPort), "Over SSH: run this on your computer first, to forward the callback port");
            }
            // Print the URL as a plain line outside any box so it's selectable with a triple-click (note() wraps
            // long URLs at the box border, breaking copy-paste).
            const { writeClipboard } = await import("../../lib/clipboard.ts");
            const copied = await writeClipboard(authUrl);
            console.log();
            console.log(`  ${authUrl}`);
            console.log();
            if (copied.isOk()) log.info("Copied to clipboard.");
            if (process.stdin.isTTY) {
                // No spinner while the person can paste: its frames would draw over the pasted text.
                log.info(pasteCallbackHint(callback));
                log.info(`Waiting for the ${OAUTH_ACCOUNTS[provider].label} callback.`);
                shown.stopPaste = acceptPastedCallbacks(callback, {
                    input: process.stdin,
                    say: (said) => log.info(said),
                    deliver: (url) => deliverCallback(url),
                });
            } else {
                s.start(`Waiting for ${OAUTH_ACCOUNTS[provider].label} callback`);
            }
        },
    });
    shown.stopPaste?.();
    // With the paste open, no spinner runs, thus the outcome is a plain line.
    const spinning = shown.stopPaste === null;

    if (login.isErr()) {
        if (spinning) s.error(login.error.message);
        else log.error(login.error.message);
        log.warn("You can retry with `inflexa setup`.");
        return false;
    }
    if (spinning) s.stop(`${OAUTH_ACCOUNTS[provider].label} authenticated`);
    else log.success(`${OAUTH_ACCOUNTS[provider].label} authenticated`);
    return true;
}

/**
 * The provider sign-in of the server, with no terminal output: the login core, then the record of the cliproxy
 * connection, the cloak of Claude, the removal of a stored direct key, and a restart of a running proxy. The proxy
 * loads credentials only at the start of its container, thus a login that a running proxy does not see changes
 * nothing for the next boot. A failed restart fails the sign-in, but the connection stays recorded.
 */
export async function signInProvider(
    rt: ContainerRuntime,
    provider: OAuthAccountKind,
    opts: ProviderLoginOpts &
        Pick<ConnectionChangeCall, "refusal"> & {
            /** Called one time, when the login settles, before the steps after it: the container no longer holds the callback port. */
            readonly onLoginEnded: () => void;
        },
    store: Pick<SecretStore, "remove"> = createCredentialStore(),
): Promise<Result<boolean, SignInError>> {
    const login = await loginProvider(rt, provider, opts);
    opts.onLoginEnded();
    if (login.isErr()) return err({ ...login.error, changed: false });
    const label = OAUTH_ACCOUNTS[provider].label;
    // The login can wait minutes for the person, and a boot can start in that time.
    const refused = opts.refusal();
    if (refused !== null)
        return err({
            message: `The ${label} login succeeded, and its credential is saved, but the connection is not recorded: ${refused} Then sign in again.`,
            changed: false,
        });
    const finished = await finishProviderLogin(provider, store);
    if (finished.cloakProblem !== null) getLogger("setup").warn({ reason: finished.cloakProblem }, "could not set the Claude cloak mode");
    if (finished.recorded.isErr())
        return err({ message: `The ${label} login succeeded, but the model connection could not be saved: ${finished.recorded.error.type}.`, changed: false });
    const changed = finished.recorded.value;
    // The sign-in holds the one connection change of the server, thus an engine that hangs must not hold it. An engine
    // that cannot answer must not read as "no proxy" either: a running proxy would keep its old credential.
    const remedy = "Sign in again to restart the proxy.";
    // A command that passes its limit is killed and reads as a failed command.
    const running = await composeProxyRunning(rt, { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
    if (running.isErr())
        return err({ message: `The ${label} login succeeded, but the engine did not say if the proxy runs: ${running.error.message} ${remedy}`, changed });
    if (!running.value) return ok(changed);
    const restarted = await composeRestartProxy(rt, { timeoutMs: PROXY_RESTART_TIMEOUT_MS });
    if (restarted.isErr())
        return err({ message: `The ${label} login succeeded, but the proxy did not restart to load it: ${restarted.error.message} ${remedy}`, changed });
    return ok(changed);
}

/** Why a sign-in of the server ended with no proxy that serves the new login, and whether it changed the `models` block before that. */
export type SignInError = ProviderLoginError & { readonly changed: boolean };

/** The limit of the restart of the proxy after a sign-in. A restart stops and starts one container, which takes seconds. */
const PROXY_RESTART_TIMEOUT_MS = 60_000;

/**
 * The steps after each provider login that succeeded, in the terminal and in the server: record the cliproxy
 * connection, set the cloak of Claude, and remove a stored direct key, which no source reads after the change. A
 * fresh login writes a new credential file without the cloak field. The callers restart a running proxy after a
 * login, so the field takes effect with the new credential. Gives the reason of a cloak write that failed, or `null`:
 * a caller only reports it, because the login and the record succeeded.
 */
async function finishProviderLogin(provider: OAuthAccountKind, store: Pick<SecretStore, "remove">): Promise<LoginFinish> {
    // The record goes first, with no await after the refusal read of the caller: a boot that starts during an await would
    // read the old connection. The cloak write runs also when the record fails: the credential file is new and needs it.
    const replacesStoredKey = configuredStoredKey();
    const recorded = recordCliproxyProvider(provider);
    const cloaked = await enforceClaudeCloak(env.cliproxyAuthDir);
    const cloakProblem = cloaked.isErr() ? formatInfraStateError(cloaked.error) : null;
    if (recorded.isOk() && replacesStoredKey) await removeStoredModelKey(store);
    return { recorded, cloakProblem };
}

/** What the steps after a login did: the record, with whether it changed the `models` block, and the reason of a cloak write that failed, or `null`. */
type LoginFinish = { readonly recorded: Result<boolean, ConfigError>; readonly cloakProblem: string | null };

/**
 * Provider chooser using @clack/prompts select. Returns the chosen provider,
 * or null to skip. A non-interactive terminal can't drive the prompt.
 */
async function chooseProvider(preselected: OAuthAccountKind | undefined): Promise<OAuthAccountKind | null> {
    if (preselected) return preselected;
    if (!process.stdin.isTTY) return null;

    const options = [
        ...OAUTH_ACCOUNT_KINDS.map((p) => ({ value: p, label: OAUTH_ACCOUNTS[p].label, hint: OAUTH_ACCOUNTS[p].account })),
        { value: "_skip", label: "Skip for now" },
    ];

    const chosen = await select("Authenticate a provider (opens a browser)", options);
    return isOAuthAccountKind(chosen) ? chosen : null;
}

/**
 * The terminal sign-in of `inflexa setup` and `inflexa up`: the chooser, the login, and the steps after a login that
 * succeeded. Gives whether a credential is in the folder after it, and false when a chosen login failed.
 */
export async function authenticate(rt: ContainerRuntime, preselected: OAuthAccountKind | undefined): Promise<boolean> {
    const chosen = await chooseProvider(preselected);
    if (chosen === null) return isAuthenticated();
    // A failed login is no authentication, also when the credential of an earlier login is still in the folder: the
    // caller would restart the proxy and probe the old credential again.
    if (!(await runProviderLogin(rt, chosen))) return false;
    // Record the connection provider fact from the account kind on a successful login. This runs
    // for both the setup flow and the login of `inflexa up` (ensureProxyReady) — every login
    // rewrites the slug. A write failure is non-fatal: the OAuth login already succeeded.
    const finished = await finishProviderLogin(chosen, createCredentialStore());
    if (finished.cloakProblem !== null) log.warn(`Could not set the Claude cloak mode: ${finished.cloakProblem}`);
    if (finished.recorded.isErr()) log.warn(`Could not record the model connection provider: ${finished.recorded.error.type}`);
    // The saved file can be one that the proxy disables, for example for an account on hold, thus the folder decides.
    return isAuthenticated();
}

// --- launch-time credential probe ------------------------------------------
//
// A credential file proves nothing: the provider access token expires every 8 hours and the proxy
// refreshes it with the stored refresh token — when THAT dies (revocation, vendor bug), the file
// looks exactly like a healthy one and every call answers 401. The only honest check is a live
// request, and the cheapest place that prevents the "looks ready, fails mid-work, exit the TUI to
// re-login" trap is the launch gate, where stdio is still normal and the interactive login can run
// inline. cliproxy mode only: a direct connection is the user's own endpoint and key, not ours to
// spend on validation.

/** Bounds each probe request so a wedged proxy can never stall the launch. */
const PROBE_TIMEOUT_MS = 10_000;

/**
 * How long a not-yet-answering proxy is retried before its silence is called unreadable, and the pause
 * between tries. The budget is deliberately larger than a container's start latency and smaller than a
 * user's patience; a refused connection costs nothing per try, so the pause is what paces the loop.
 */
const PROXY_BOOT_BUDGET_MS = 10_000;
const PROXY_BOOT_PAUSE_MS = 250;

/**
 * What one probe request observed, as the launch policy sees it. Only `unauthorized` — a definite
 * provider-side 401 — is a credential verdict that may gate; every other kind proceeds. `unobservable`
 * covers everything that is not a verdict — an outage, a timeout, a malformed probe. `cooling_down`,
 * `client_key_drift`, and `empty_at_deadline` are their own honest notices (a proxy cooldown, a config
 * drift between the on-disk client key and the running proxy, and an answering-but-empty proxy the boot
 * budget could not resolve): each proceeds and NONE drives a login, because the fork facts behind each
 * mean a provider re-login is the wrong remedy (see {@link ensureLiveCredential}).
 */
type CredentialProbe =
    | { kind: "ok" }
    | { kind: "unauthorized" }
    | { kind: "unobservable"; detail: string }
    | { kind: "cooling_down" }
    | { kind: "client_key_drift" }
    | { kind: "empty_at_deadline" };

/**
 * One attempt's raw outcome, before {@link retryWhileUnreachable} folds it into a {@link CredentialProbe}.
 * Two kinds are "keep waiting", not verdicts, and both retry under the one boot budget:
 * - `unreachable` — no HTTP answer at all: `compose up`/`restart` return when the ENGINE reports the
 *   container started, not when the proxy has bound its port, so a request right after either can lose
 *   that race and observe a refused connection that says nothing about the credential.
 * - `not_ready` — the proxy answered but its async auth-file registration has not landed, so `/v1/models`
 *   is still empty; this window opens on every cold start, including the bounce the gate itself performs
 *   between a re-login and its re-probe, and an empty list read inside it is a boot artifact, not a verdict.
 */
export type ProbeAttempt = CredentialProbe | { kind: "unreachable"; detail: string } | { kind: "not_ready" };

/**
 * One minimal completion through the proxy to observe whether the provider credential works. This is
 * a real, metered provider request (~1 token) — the accepted per-launch cost of catching a dead
 * credential before work starts. `x-api-key` + `anthropic-version` because the proxy exposes the
 * Anthropic Messages route the chat path targets (see resolveModelConnection: cliproxy has no
 * protocol choice). Exported for its unit tests.
 */
export async function askProxy(apiKey: string, modelId: string): Promise<ProbeAttempt> {
    let res: Response;
    try {
        res = await fetch(`${env.cliproxyApiUrl}/messages`, {
            method: "POST",
            headers: { "x-api-key": apiKey, "content-type": "application/json", "anthropic-version": "2023-06-01" },
            body: JSON.stringify({ model: modelId, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
    } catch (cause) {
        // Refused connection, DNS, or the timeout above — bridge the throw in-band. A timeout lands
        // here too and is retried like any other silence, but it burns the whole per-try bound, so the
        // budget check below ends the loop rather than paying it twice.
        return { kind: "unreachable", detail: messageOf(cause) };
    }
    if (res.status === 401) return { kind: "unauthorized" };
    // A 503 carrying the proxy's `auth_unavailable` marker is the cooldown after upstream errors — every
    // loaded credential is temporarily blocked and recovers on its own, so it is its own notice, never a
    // login prompt. Any other 503 (or an unrecognized body) stays on the generic unobservable path below.
    if (res.status === 503 && (await isProxyCooldown(res))) return { kind: "cooling_down" };
    if (!res.ok) return { kind: "unobservable", detail: `HTTP ${res.status}` };
    return { kind: "ok" };
}

/**
 * Map a model-resolution failure onto a probe attempt. Exported for its unit tests.
 *
 * `resolveModelId` collapses "the proxy never answered" and "the proxy answered with a status" into
 * one `proxy_unreachable` whose `detail` is either `HTTP <status>` or the fetch throw's message, so
 * that prefix is the only discriminator available. The check is kept here rather than widening
 * `ChatSetupError`, because the chat path that owns that type has no use for the distinction.
 */
export function classifyModelResolution(error: ChatSetupError): ProbeAttempt {
    switch (error.type) {
        case "proxy_key_missing":
            return { kind: "unobservable", detail: error.type };
        case "no_models":
            // An empty list is a boot artifact, not a verdict. The proxy's HTTP listener answers before
            // its async auth-file registration lands (verified against the fork and a live proxy), so a
            // cold start — including the bounce the gate itself performs after a re-login — serves an
            // empty `/v1/models` from an otherwise-healthy proxy. It is therefore retried like silence:
            // `retryWhileUnreachable` waits the boot budget for the list to populate, and only a list
            // STILL empty at the deadline becomes the ambiguous (never a login) `empty_at_deadline`.
            return { kind: "not_ready" };
        case "cooling_down":
            // A served 503 whose body carries the proxy's `auth_unavailable` marker: every loaded
            // credential is temporarily blocked after upstream errors and recovers on its own, while the
            // on-disk credential stays valid — its own notice, not a login prompt.
            return { kind: "cooling_down" };
        case "proxy_unreachable":
            // A 401 on the model-listing route is the proxy's client-API-key middleware ALONE — it never
            // consults the provider credential (verified against the fork), so it cannot be a credential
            // verdict. It proves the client key the CLI read from config.yaml is not the one the running
            // proxy loaded (config drift across a boot), which a provider re-login cannot fix; the launch
            // names that condition and `inflexa setup`, and never offers OAuth.
            if (error.detail === "HTTP 401") return { kind: "client_key_drift" };
            return error.detail.startsWith("HTTP ")
                ? { kind: "unobservable", detail: `${error.type}: ${error.detail}` }
                : { kind: "unreachable", detail: error.detail };
        default: {
            const unhandled: never = error;
            throw new Error(`unhandled ChatSetupError: ${JSON.stringify(unhandled)}`);
        }
    }
}

/**
 * Run `attempt` until it reads a verdict the policy can act on, waiting out the proxy's boot window.
 * Every other container path in this module waits for readiness rather than assuming it (see
 * `waitForReady` in postgres.ts); the proxy publishes no health endpoint, so a *readable* answer is the
 * only readiness signal there is, and retrying the probe itself is that wait. Readable means TWO things,
 * and both are retried here under the one budget:
 * - `unreachable` — nothing answered yet (the port is not bound).
 * - `not_ready` — the proxy answers but its auth-file registration has not landed, so `/v1/models` is
 *   still empty. This window opens on every cold start, and crucially on the bounce the gate itself
 *   performs between a re-login and its re-probe — the step whose whole job is confirming the fresh
 *   credential took, running against exactly the cold container its own restart just created. Without
 *   waiting it, an empty list read here would be misread as a credential rejection and force a second,
 *   spurious login.
 *
 * At the deadline the two waits diverge: a proxy that never answered is an outage (`unobservable` — warn
 * and proceed, the status quo), while an answering proxy still serving an empty list is genuinely
 * ambiguous (`empty_at_deadline`) — an unloadable credential file OR a provider-side suspension window,
 * which the gate cannot tell apart and must NOT resolve by forcing a login.
 */
export async function retryWhileUnreachable(
    attempt: () => Promise<ProbeAttempt>,
    budgetMs = PROXY_BOOT_BUDGET_MS,
    pauseMs = PROXY_BOOT_PAUSE_MS,
): Promise<CredentialProbe> {
    const deadline = Date.now() + budgetMs;
    for (;;) {
        const outcome = await attempt();
        if (outcome.kind !== "unreachable" && outcome.kind !== "not_ready") return outcome;
        if (Date.now() >= deadline) {
            return outcome.kind === "not_ready" ? { kind: "empty_at_deadline" } : { kind: "unobservable", detail: outcome.detail };
        }
        await Promise.sleep(pauseMs);
    }
}

/**
 * The seams {@link ensureLiveCredential} drives, injectable so the policy matrix is unit-testable
 * without a terminal, a container runtime, or clack. Production assembly: {@link verifyCredentialAtLaunch}.
 */
type LiveCredentialDeps = {
    /** One probe attempt (includes resolving the key/model inputs; a resolution failure is `unobservable`). */
    probe: () => Promise<CredentialProbe>;
    /**
     * Ask the user (reached only after the TTY gate) whether to run the interactive provider login now.
     * The seam exists so the confirm is a testable policy step; false declines and the launch proceeds.
     */
    confirmRelogin: () => Promise<boolean>;
    /** The interactive provider login; resolves true when a credential was (re)established. */
    relogin: () => Promise<boolean>;
    /** Make the fresh credential observable to the RUNNING proxy (see composeRestartProxy). */
    restartProxy: () => Promise<Result<void, { message: string }>>;
    isInteractive: () => boolean;
    /** Tell the user why the launch is about to offer an interactive login — a notice, not a fault. */
    announce: (message: string) => void;
    warn: (message: string) => void;
};

/**
 * Report a non-gating probe outcome and proceed — every {@link CredentialProbe} kind except
 * `unauthorized` lands here, so it is typed to exclude that one and the compiler proves the switch
 * exhaustive. `ok` is silent; each other kind prints its own honest line (a proxy cooldown, a client-key
 * config drift, an answering-but-empty proxy the boot budget could not resolve, or a generic unobservable
 * fault) and NONE drives a login: the fork facts behind each mean a provider re-login is the wrong remedy.
 * `afterRelogin` only tunes the `unobservable` wording (before vs after the re-login cycle).
 */
function reportNonVerdict(
    outcome: Exclude<CredentialProbe, { kind: "unauthorized" }>,
    deps: LiveCredentialDeps,
    afterRelogin: boolean,
): Result<void, ProxyError> {
    switch (outcome.kind) {
        case "ok":
            return ok(undefined);
        case "unobservable":
            deps.warn(
                afterRelogin
                    ? `Could not verify the provider login after re-authenticating (${outcome.detail}) — continuing.`
                    : `Could not verify the provider login (${outcome.detail}) — continuing; chat will surface any real failure.`,
            );
            return ok(undefined);
        case "cooling_down":
            // Cooldown, not a dead credential: the proxy is briefly refusing every loaded credential after
            // upstream errors and recovers on its own, so a re-login would churn a healthy credential for
            // nothing. Report and proceed.
            deps.warn(
                "Your provider credential is cooling down after upstream errors — the proxy is briefly refusing it and will recover on its own.\n  Continuing; retry if chat calls fail.",
            );
            return ok(undefined);
        case "client_key_drift":
            // The `/v1/models` 401 came from the proxy's client-API-key middleware, never the provider
            // credential, so OAuth cannot fix it — name the real fault (the on-disk client key drifted from
            // the running proxy) and the remedy that can (`inflexa setup` reprovisions/restarts).
            deps.warn(
                `The proxy rejected the client key: the key in ${env.cliproxyConfigPath} no longer matches the running proxy (config drift across a restart), which a provider re-login cannot fix.\n  Re-run \`inflexa setup\` to reprovision, then relaunch. Continuing.`,
            );
            return ok(undefined);
        case "empty_at_deadline":
            // Ambiguous, not dead: the proxy answered but listed no models for the whole boot budget. The
            // gate cannot tell an unloadable credential file apart from a provider-side suspension window
            // (the on-disk credential stays valid through the latter), so it names both causes and the
            // re-login remedy but drives no login itself — chat's auth banner is the backstop.
            deps.warn(
                "The proxy is answering but lists no models. Either it could not load your credential file, or the provider has temporarily suspended the account's models (which recovers on its own).\n  If chat keeps failing, re-run `inflexa setup --provider <name>` to sign in again. Continuing.",
            );
            return ok(undefined);
        default: {
            const unhandled: never = outcome;
            throw new Error(`unhandled CredentialProbe: ${JSON.stringify(unhandled)}`);
        }
    }
}

/**
 * The launch-gate credential policy: only a definite provider-side 401 (`unauthorized`) gates. Every
 * other outcome — cooldown, client-key drift, empty-at-deadline, or any unobservable fault — proceeds via
 * {@link reportNonVerdict} without a login. On a TTY the rejection now OFFERS a re-login (a confirm, not
 * an imposition): declining warns and proceeds (chat's auth mapping is the backstop), while accepting
 * drives one re-login → proxy restart → re-probe cycle. That re-probe goes through the same `deps.probe`
 * seam — which in production wraps {@link retryWhileUnreachable} — so the freshly bounced (always-cold)
 * container's registration window is waited out, never raced into a spurious failure. A second definite
 * 401 fails hard naming BOTH remaining causes, because looping the login again cannot distinguish them.
 */
export async function ensureLiveCredential(deps: LiveCredentialDeps): Promise<Result<void, ProxyError>> {
    const first = await deps.probe();
    if (first.kind !== "unauthorized") return reportNonVerdict(first, deps, false);

    if (!deps.isInteractive()) {
        return err(new ProxyError("The provider login has expired or been revoked.\n  Run `inflexa up` in a terminal to sign in again.", true));
    }

    // Offer, don't impose: forcing OAuth on every 401 was the daily churn users hit, and the user may
    // already have fixed the account elsewhere. Declining proceeds to launch, where chat's auth banner
    // names the remedy on the first real failure.
    deps.announce("Your provider login looks expired or revoked.");
    if (!(await deps.confirmRelogin())) {
        deps.warn("Continuing without re-login — provider calls will fail until you sign in again (`inflexa setup --provider <name>`).");
        return ok(undefined);
    }

    if (!(await deps.relogin())) {
        return err(new ProxyError("Re-authentication didn't complete.\n  Run `inflexa setup --provider <name>` to sign in, then try again."));
    }
    const restarted = await deps.restartProxy();
    if (restarted.isErr()) {
        return err(new ProxyError(`Could not restart the proxy to pick up the fresh login: ${restarted.error.message}`));
    }

    const second = await deps.probe();
    if (second.kind !== "unauthorized") return reportNonVerdict(second, deps, true);
    return err(
        new ProxyError(
            `Still unauthorized after re-authenticating. Either the sign-in did not take, or the client key in ${env.cliproxyConfigPath} no longer matches the proxy.\n  Re-run \`inflexa setup\` to reprovision.`,
        ),
    );
}

/**
 * One full probe attempt: resolve the inputs from the provisioned config and the proxy's own model
 * list, then ask. Both round-trips are bounded, so {@link retryWhileUnreachable}'s budget bounds the
 * whole loop — an unbounded one would hand a wedged proxy the launch indefinitely. The election lives
 * inside {@link resolveModelId}, so this inherits it with no adaptation: a top-ranked candidate the
 * credential cannot serve is walked past there, and this probes a model already known to be servable.
 * Exported for its integration test.
 */
export async function probeOnce(): Promise<ProbeAttempt> {
    const key = await readApiKey();
    if (key.isErr()) return { kind: "unobservable", detail: key.error.type };
    const model = await resolveModelId(key.value, AbortSignal.timeout(PROBE_TIMEOUT_MS));
    return model.isErr() ? classifyModelResolution(model.error) : askProxy(key.value, model.value);
}

/** The progress of one launch step: a start line, then the outcome line. */
export type LaunchProgress = {
    readonly start: (message: string) => void;
    readonly stop: (message: string) => void;
};

/**
 * The progress indicator of a launch step on `output`: a spinner on a terminal, else one plain line for the
 * start and one for the outcome. A detached server writes its stdout into its log, where each frame of a
 * spinner would be one more line.
 */
export function launchProgress(output: Writable & { isTTY?: boolean } = process.stdout): LaunchProgress {
    if (output.isTTY === true) return clackSpinner({ output });
    return {
        start: (message) => void output.write(`${message}...\n`),
        stop: (message) => void output.write(`${message}\n`),
    };
}

/**
 * Production assembly of {@link ensureLiveCredential}: probe (retrying a proxy that is not answering
 * yet), pre-select the re-login account from the recorded provider slug, and restart the proxy after a
 * re-login. A spinner frames each probe so the launch shows why it is pausing for ~a second.
 */
async function verifyCredentialAtLaunch(rt: ContainerRuntime, opts: ProxyReadyOpts): Promise<Result<void, ProxyError>> {
    return ensureLiveCredential({
        probe: async () => {
            const s = launchProgress();
            s.start("Verifying provider login");
            const probed = await retryWhileUnreachable(probeOnce);
            // A dead login can reach the probe as a cooldown, an empty list, or a 429, and those never
            // prompt. The proxy's own credential state is the tie-breaker. A read that fails keeps the probe
            // verdict.
            const ambiguous = probed.kind === "cooling_down" || probed.kind === "empty_at_deadline" || probed.kind === "unobservable";
            const verdict = ambiguous ? await readCredentialVerdict() : null;
            const outcome: CredentialProbe = verdict?.isOk() && verdict.value.kind === "login_dead" ? { kind: "unauthorized" } : probed;
            if (outcome.kind === "ok") s.stop("Provider login verified");
            else if (outcome.kind === "unauthorized") s.stop("Provider login expired or revoked");
            else if (outcome.kind === "cooling_down") s.stop("Provider credential cooling down");
            else if (outcome.kind === "client_key_drift") s.stop("Proxy client key mismatch");
            else s.stop("Provider login not verifiable");
            return outcome;
        },
        // The clack confirm (lib/cli.ts) matches the surrounding setup prompt idiom; it is reached only on
        // the TTY path, so its non-TTY stdin-drain branch never runs here. Declining is the consenting "no".
        confirmRelogin: () => confirm("Sign in to the provider again now? If you decline, provider calls fail until you sign in."),
        relogin: () => authenticate(rt, providerKindForSlug(resolveModelConnection().provider)),
        restartProxy: () => composeRestartProxy(rt),
        isInteractive: () => opts.interactiveLogin && stdinIsTTY(),
        // Printed, not logged: this lands in the normal-stdio launch phase right before the confirm
        // prompt takes the terminal, beside ensureProxyReady's own fresh-login notice.
        announce: (message) => console.log(`\n  ${message}`),
        warn: (message) => log.warn(message),
    });
}

// --- stale explicit-pin warning --------------------------------------------
//
// The credential probe above validates only the AUTO default (election walks it against the live
// credential). An EXPLICIT pin — `models.agents.*`, or the both-agents `harness.model` fallback — is
// what chat actually runs on, yet the probe never touches it: it resolves the auto default, not the
// per-agent id. So a pin that has gone stale (the account no longer serves it) sails past launch and
// only fails mid-chat. This gate closes that gap: it names the stale pin at launch, where stdio is
// still normal, without ever blocking the launch or rewriting the user's config.

/**
 * The seams {@link warnStalePins} drives, injectable so the pin→agent grouping and the verdict→warning
 * policy are unit-testable without a proxy, a container, or a real config. Production assembly:
 * {@link warnStalePinsAtLaunch}.
 */
type StalePinDeps = {
    /** The resolved connection — its `mode`/`provider` gate the check and its `agents` carry the per-agent pins. */
    connection: ResolvedModelConnection;
    /** The both-agents fallback pin (`harness.model`, i.e. `cfg.model`); `null` when unset. */
    modelPin: string | null;
    /** One model's accessibility check, bounded like every probe round-trip. */
    check: (modelId: string) => Promise<ModelAccess>;
    warn: (message: string) => void;
};

/**
 * Warn — never block — when an explicitly-pinned model has gone stale. Applies ONLY in cliproxy mode on
 * an anthropic-family connection (the `count_tokens` route is Anthropic-protocol, and a direct or
 * non-anthropic endpoint is not ours to spend on validation — the same gate the launch probe uses) and
 * ONLY when at least one explicit pin exists; an auto-resolved session (no pins) is untouched, because
 * the election already validated its default. Each DISTINCT pinned id is checked exactly once, and only a
 * definite `not_found` warns — `served`/`inconclusive` stay silent (a flaky check must not interrupt the
 * launch output). Returns nothing on every path: this can only add a line, never a failure.
 */
export async function warnStalePins(deps: StalePinDeps): Promise<void> {
    if (deps.connection.mode !== "cliproxy" || deps.connection.provider !== "anthropic") return;

    // Each agent's EFFECTIVE explicit pin is its own `models.agents` override, else the both-agents
    // `harness.model` fallback; an agent with neither is auto-resolved and skipped. Grouping by the
    // resolved id means a `harness.model` pin shared by all roles is one round-trip and one warning
    // naming both, while an agent override that redirects one of them splits into its own distinct pin.
    const byId = new Map<string, AgentName[]>();
    for (const agent of AGENT_NAMES) {
        // The small model that the observer runs with no choice is a default, and no pin of the user.
        const pin = (agent === "observer" ? deps.connection.agents.observer : savedModelChoice(deps.connection, deps.modelPin, agent)) ?? undefined;
        if (pin === undefined) continue;
        byId.set(pin, [...(byId.get(pin) ?? []), agent]);
    }
    if (byId.size === 0) return;

    for (const [modelId, agents] of byId) {
        if ((await deps.check(modelId)) !== "not_found") continue;
        deps.warn(stalePinWarning(modelId, agents));
    }
}

/**
 * The launch warning for one stale pin: the pinned id, which agent(s) resolve to it, and the two repick
 * remedies. The agents are named explicitly and pluralized from the list's own length, so the phrasing
 * stays correct whether one agent is pinned or several share a `harness.model` fallback — with no coupling
 * to how many user-facing agents exist.
 */
function stalePinWarning(modelId: string, agents: AgentName[]): string {
    const who = `the ${agents.join(" and ")} agent${agents.length > 1 ? "s" : ""}`;
    return (
        `The pinned model "${modelId}" (${who}) is no longer served by your account.\n` +
        "  Repick it with the model-switch commands in the command palette, or re-run `inflexa setup`."
    );
}

/**
 * Production assembly of {@link warnStalePins}: read the proxy client key, then bound each accessibility
 * check with the same per-round-trip timeout the probe uses. A missing key needs no warning — the probe
 * above already surfaced it as `unobservable`, and there is nothing to check against.
 */
async function warnStalePinsAtLaunch(): Promise<void> {
    const key = await readApiKey();
    if (key.isErr()) return;
    await warnStalePins({
        connection: resolveModelConnection(),
        modelPin: resolveHarnessConfig().model,
        check: (modelId) => checkModelAccess(key.value, modelId, AbortSignal.timeout(PROBE_TIMEOUT_MS)),
        warn: (message) => log.warn(message),
    });
}

// --- the steps that `inflexa setup` and the setup routes of the server share ---

/** Why an engine cannot carry the stack: it does not answer, or it cannot run the sandbox. The message names the remedy. */
export type EngineRefusal = { readonly type: "engine_refused"; readonly reason: EngineConflict["reason"]; readonly message: string };

/**
 * The sandbox fact of the ready engine `rt`, for the readout of setup. Rootless Docker and userns-remap cannot run the
 * sandbox, thus they are a refusal. A different failure to read the engine gives `null`: the boot fails on it with the
 * same message, thus setup does not refuse the engine for it.
 */
export async function engineExecutor(rt: ContainerRuntime): Promise<Result<DetectedExecutor | null, EngineRefusal>> {
    const executor = await resolveSandboxExecutor(rt);
    if (executor.isOk()) return ok(executor.value);
    return executor.error.type === "unsupported_docker"
        ? err({ type: "engine_refused", reason: "sandbox_unsupported", message: executor.error.message })
        : ok(null);
}

/** Why a setup step refuses before its write, in the state of the machine. The message names the reason for a person. */
export type SetupRefusal = { readonly type: "refused"; readonly message: string };

/**
 * Select the engine `rt` for the stack: probe it alone, with no fallback to a different engine, refuse an engine
 * that cannot run the sandbox, and save it as the runtime of the config. The rule of an answered `--runtime`.
 * `refusal` runs after the probes, in the step of the write, and its message stops the write.
 */
export async function selectEngine(rt: ContainerRuntime, refusal: () => string | null): Promise<Result<void, SetupRefusal | EngineRefusal | ConfigError>> {
    const ready = await ensureReady(rt);
    if (ready.isErr()) return err({ type: "engine_refused", reason: ready.error.reason, message: ready.error.message });
    const executor = await engineExecutor(rt);
    if (executor.isErr()) return err(executor.error);
    const refused = refusal();
    if (refused !== null) return err({ type: "refused", message: refused });
    return readConfigForWrite().andThen((config) => writeConfig({ ...config, runtime: rt.id }));
}

/** How {@link provisionPostgresStack} runs, and how it reports its steps. */
export type PostgresStackOpts = {
    /** Pull each image again, also an image that the engine holds. */
    readonly force: boolean;
    /** Start the containers and make the database. False stops after the compose file, or after the pull of `force`. */
    readonly start: boolean;
    /** Runs at the start of each step. */
    readonly onStep: (id: PostgresStackStep) => void;
    /** Runs with the moved bytes of the pull of the missing images. */
    readonly onPullProgress: (progress: BootPullProgress) => void;
};

/** A step of {@link provisionPostgresStack}: each Postgres step after the settings, which the caller saves. */
export type PostgresStackStep = Exclude<PostgresStepId, "settings">;

/** The step of the Postgres stack that failed, and why: the message, and the reason code of a known cause, or `null`. */
export type PostgresStepFault = { readonly step: PostgresStackStep; readonly message: string; readonly reason: PostgresJobReason | null };

/** The name of the marker of a run is the UUIDv7 of the run. Each other entry of the folder, for example `.DS_Store`, is not a marker. */
const runMarkerName = z.uuid({ version: "v7" });

/**
 * True when the Postgres steps of the setup finished: the compose file exists, and no run of the steps left its
 * marker. A run that failed, or a process that stopped during a run, keeps the setup not complete. A marker folder that
 * does not read also keeps it not complete.
 */
export function postgresSetupFinished(): boolean {
    if (!existsSync(env.composeFilePath)) return false;
    return Result.fromThrowable(
        () => readdirSync(env.postgresPendingDir),
        (cause) => cause,
    )().match(
        (names) => !names.some((name) => runMarkerName.safeParse(name).success),
        (cause) => errnoCode(cause) === "ENOENT",
    );
}

/**
 * The Postgres steps after the settings: the compose file of `conn` and `mode`, the images, the containers, and the
 * database with pgvector. The error names the step that failed. Each run keeps its own marker until it succeeds
 * ({@link postgresSetupFinished}).
 */
export async function provisionPostgresStack(
    rt: ContainerRuntime,
    mode: ConnectionMode,
    conn: PostgresConnection,
    opts: PostgresStackOpts,
): Promise<Result<void, PostgresStepFault>> {
    const fault = (step: PostgresStackStep, message: string, reason: PostgresJobReason | null = null): Result<never, PostgresStepFault> =>
        err({ step, message, reason });
    const run = randomUUIDv7();
    const marker = join(env.postgresPendingDir, run);
    // The newest run decides: a run that succeeds removes its marker and each marker of an earlier run, because its
    // steps repair what an earlier run left. A later run keeps its marker. A UUIDv7 name sorts by its start time.
    const finish = (step: PostgresStackStep): Result<void, PostgresStepFault> =>
        Result.fromThrowable(
            () => {
                for (const name of readdirSync(env.postgresPendingDir)) {
                    if (runMarkerName.safeParse(name).success && name <= run) rmSync(join(env.postgresPendingDir, name), { force: true });
                }
            },
            (cause): PostgresStepFault => ({ step, message: `Could not remove the markers in ${env.postgresPendingDir}: ${messageOf(cause)}`, reason: null }),
        )();
    opts.onStep("compose_file");
    if (!(await composeAvailable(rt))) return fault("compose_file", composeMissingMessage(rt));
    // The marker of a refused run would make the setup of the stack that owns this data root not complete.
    const conflict = composeFileConflict();
    if (conflict !== null) return fault("compose_file", conflict);
    const marked = Result.fromThrowable(
        () => {
            mkdirSync(env.postgresPendingDir, { recursive: true });
            writeFileSync(marker, "");
        },
        (cause): PostgresStepFault => ({ step: "compose_file", message: `Could not write ${marker}: ${messageOf(cause)}`, reason: null }),
    )();
    if (marked.isErr()) return err(marked.error);
    const written = writeComposeFile(conn, mode);
    if (written.isErr()) return fault("compose_file", written.error.message);

    // `--force` pulls each image again also with `--no-start`, which skips only the containers and the database.
    if (opts.force || opts.start) {
        opts.onStep("images");
        const pulled = opts.force ? await composePull(rt) : await composePullIfMissing(rt, mode, opts.onPullProgress);
        if (pulled.isErr()) return fault("images", pulled.error.message);
    }
    if (!opts.start) return finish(opts.force ? "images" : "compose_file");

    opts.onStep("containers");
    const up = await composeUp(rt, mode);
    if (up.isErr()) return fault("containers", up.error.message, holdsPort(up.error.message, conn.port) ? { type: "port_in_use", port: conn.port } : null);

    opts.onStep("database");
    const { provisionPostgres } = await import("./postgres.ts");
    const database = await provisionPostgres({ start: true, force: opts.force, postgres: true });
    if (database.isErr()) return fault("database", database.error.message);
    return finish("database");
}

/**
 * Save the answered Postgres fields with the rules of a batch setup, and give the connection that the stack uses. The
 * setup route of the server calls it with no terminal.
 */
export function savePostgresAnswers(answered: SetupAnswers["postgres"]): Promise<Result<PostgresConnection, ConfigError>> {
    return promptPostgresConfig(answered, false);
}

// --- the model listing of the setup -----------------------------------------

/**
 * How long the listing of the setup waits for the models of a proxy that starts, how often it reads them, and the limit
 * of one read: a proxy that restarts can accept a connection and stay silent.
 */
const SETUP_LISTING_WAIT = { limitMs: 10_000, everyMs: 250, readMs: 3_000 } as const;

/** What {@link listSetupModels} reads. Tests replace each one, because no cli test runs a container. */
export type SetupListingOpts = {
    readonly mode: () => ConnectionMode;
    readonly list: (timeoutMs?: number) => Promise<Result<ListedModel[], ListModelsError>>;
    readonly wait: { readonly limitMs: number; readonly everyMs: number; readonly readMs: number };
};

/** The production {@link SetupListingOpts}. */
export const DEFAULT_SETUP_LISTING_OPTS: SetupListingOpts = {
    mode: () => resolveModelConnection().mode,
    list: (timeoutMs) => listConnectionModels(undefined, timeoutMs),
    wait: SETUP_LISTING_WAIT,
};

/**
 * The models of the connection before the boot. The boot starts the stack, but the setup step `models` comes before it:
 * the proxy can be stopped, and right after a sign-in it restarts and lists no models for a moment. Thus a listing of
 * the proxy that finds none calls `startProxy`, then reads again until it gives models or no full read fits in the time.
 */
export async function listSetupModels(
    startProxy: () => Promise<Result<void, string>>,
    opts: SetupListingOpts = DEFAULT_SETUP_LISTING_OPTS,
): Promise<Result<ListedModel[], ListModelsError>> {
    const noModelsYet = (read: Result<ListedModel[], ListModelsError>): boolean =>
        read.isErr() && (read.error.type === "no_models" || read.error.type === "unreachable" || read.error.type === "timed_out");
    if (opts.mode() !== "cliproxy") return opts.list();
    let listed = await opts.list(opts.wait.readMs);
    if (!noModelsYet(listed)) return listed;
    const started = await startProxy();
    if (started.isErr()) return err({ type: "proxy_not_started", detail: started.error });
    const lastReadAt = performance.now() + opts.wait.limitMs - opts.wait.readMs;
    while (performance.now() <= lastReadAt) {
        listed = await opts.list(opts.wait.readMs);
        if (!noModelsYet(listed)) return listed;
        await Promise.sleep(opts.wait.everyMs);
    }
    return listed;
}

/** The limit of each engine command of {@link startStoppedProxy} that starts containers. The start of held images takes seconds. */
const PROXY_START_TIMEOUT_MS = 60_000;

/**
 * Start the stack when its proxy does not run, with no pull and with a limit on each engine command, because a request
 * waits for it. It starts no engine: with a stopped engine, the read of the containers fails. `refusal` gives why the
 * start must not write now, or `null`. The state can change during the engine reads, thus the start reads it just before
 * its first write. The err value is the reason for a person.
 */
export async function startStoppedProxy(rt: ContainerRuntime, refusal: () => string | null): Promise<Result<void, string>> {
    const running = await composeProxyRunning(rt, { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
    if (running.isErr()) return err(running.error.message);
    if (running.value) return ok(undefined);
    const missing = await composeMissingImages(rt, "cliproxy", { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
    if (missing.isErr()) return err(missing.error.message);
    if (missing.value.length > 0) return err(`${rt.label} does not hold ${missing.value.join(", ")}. The boot of the server pulls it.`);
    // `composeUp` runs this check again, but only after the write of the compose file.
    const conflict = await postgresRootConflict(rt, undefined, { timeoutMs: ENGINE_QUERY_TIMEOUT_MS });
    if (conflict !== null) return err(conflict);
    const refused = refusal();
    if (refused !== null) return err(refused);
    return (
        await writeComposeFile(resolvePostgresConfig(), "cliproxy").asyncAndThen(
            () => new ResultAsync(composeUp(rt, "cliproxy", { timeoutMs: PROXY_START_TIMEOUT_MS })),
        )
    ).mapErr((e) => e.message);
}

// --- shared entry of the server boot and `inflexa up` ----------------------

/** How {@link ensureProxyReady} meets a provider login that is absent or dead. */
export type ProxyReadyOpts = {
    /**
     * Ask for the login, or for a new login, in the terminal when stdin is a TTY. False refuses with the
     * remedy instead: the server boot runs in the background, and a prompt there would stop the boot until
     * someone answers it.
     */
    readonly interactiveLogin: boolean;
    /** Runs at the start of each boot step. */
    readonly onStep: (id: BootStepId) => void;
    /** Runs with the moved bytes of the pull of the missing images, when the engine API reports them. */
    readonly onPullProgress: (progress: BootPullProgress) => void;
};

/**
 * The {@link ProxyReadyOpts} of `inflexa up` in the terminal of the user: the login prompts when stdin is a TTY,
 * and nothing reports the steps.
 */
export const DEFAULT_PROXY_READY_OPTS: ProxyReadyOpts = { interactiveLogin: true, onStep: () => undefined, onPullProgress: () => undefined };

/**
 * Make the chat backend's local prerequisites ready: for the server boot, and for
 * `inflexa up`. The mode-INDEPENDENT phases always run — the
 * Postgres compose stack, and the embedder readiness gate — because they are the
 * harness runtime's prerequisites regardless of where chat traffic goes. The
 * proxy-SPECIFIC phases (writing the proxy config, provider OAuth) run only in
 * `cliproxy` mode: a `direct` connection reaches its own endpoint with
 * `INFLEXA_MODEL_API_KEY`, so the proxy is neither configured, authenticated, nor
 * required for chat. `rt` is the engine that the caller made ready. Returns a
 * {@link ProxyError} on the error channel with actionable guidance when it can't proceed.
 */
export async function ensureProxyReady(
    rt: ContainerRuntime,
    mode: "cliproxy" | "direct",
    opts: ProxyReadyOpts = DEFAULT_PROXY_READY_OPTS,
): Promise<Result<void, ProxyError>> {
    const conflict = await postgresRootConflict(rt);
    if (conflict !== null) return err(new ProxyError(conflict));

    // Proxy config + provider OAuth are only meaningful when chat targets the managed
    // proxy. A direct connection has neither, so both are skipped — the Postgres/compose
    // and embedder steps below still run as mode-independent prerequisites.
    let proxyIsStale = false;
    if (mode === "cliproxy") {
        opts.onStep("proxy");
        const writeResult = await writeProxyConfig();
        if (writeResult.isErr()) {
            // Known filesystem-state faults surface with their diagnosis + remediation naming the path,
            // not a raw errno — the launch gate must tell the user exactly how to unwedge.
            return err(new ProxyError(formatInfraStateError(writeResult.error)));
        }
        // A running proxy reads config.yaml only at boot, so a new management key needs the bounce below.
        if (!writeResult.value.created && writeResult.value.managementAdded) {
            proxyIsStale = (await composeProxyRunning(rt)).unwrapOr(false);
        }

        if (!(await isAuthenticated())) {
            if (!opts.interactiveLogin || !process.stdin.isTTY) {
                return err(new ProxyError("CLIProxyAPI isn't authenticated yet.\n  Run `inflexa up` in a terminal to sign in to a provider.", true));
            }
            console.log("\n  CLIProxyAPI isn't authenticated yet — let's sign in.");
            try {
                if (!(await authenticate(rt, undefined))) {
                    return err(new ProxyError("Authentication didn't complete.\n  Run `inflexa setup` to finish signing in, then try again."));
                }
            } catch (cause) {
                return err(new ProxyError(`Authentication failed: ${messageOf(cause)}`));
            }
            // The login just rewrote the auth dir, but a proxy container from an earlier session may
            // still be serving without having loaded it — host writes to the mounted auth dir never
            // reach its file watcher, and composeUp below will not bounce a running container. A
            // proxy composeUp starts COLD reads the fresh file at boot and needs nothing, so only a
            // pre-existing container must be restarted — after composeUp, which is where the compose
            // file for this run has been regenerated (composeRestartProxy's contract). An
            // unanswerable engine skips the bounce: the probe below still reads the truth and can
            // recover interactively.
            proxyIsStale = (await composeProxyRunning(rt)).unwrapOr(false);
        }

        // A credential from before the cloak default, or one a failed write left without it. The same
        // bounce as a fresh login makes a running proxy load the changed file.
        const cloaked = await enforceClaudeCloak(env.cliproxyAuthDir);
        if (cloaked.isErr()) {
            log.warn(`Could not set the Claude cloak mode: ${formatInfraStateError(cloaked.error)}`);
        } else if (cloaked.value && !proxyIsStale) {
            proxyIsStale = (await composeProxyRunning(rt)).unwrapOr(false);
        }
    }

    // Compose up starts what is not running, and recreates a container whose configuration changed. Always regenerate the
    // compose file for the resolved mode (authoritative regeneration point): a mode switch since the
    // last launch rewrites it coherently — proxy service dropped for direct, present for cliproxy.
    opts.onStep("images");
    const conn = resolvePostgresConfig();
    const composeWriteErr = writeComposeFile(conn, mode).match(
        () => null,
        (e) => e,
    );
    if (composeWriteErr) {
        return err(new ProxyError(`Failed to generate compose file: ${composeWriteErr.message}`));
    }

    // Pull missing images with streaming progress before compose up. compose up -d
    // would implicitly pull via capture(), but that buffers silently and makes the
    // TUI launch appear to hang on a fresh install.
    const pullResult = await composePullIfMissing(rt, mode, opts.onPullProgress);
    if (pullResult.isErr()) {
        return err(new ProxyError(pullResult.error.message));
    }

    opts.onStep("containers");
    const upResult = await composeUp(rt, mode);
    if (upResult.isErr()) {
        return err(new ProxyError(`Failed to start containers: ${upResult.error.message}`));
    }

    // The static check above only proved a credential FILE exists; whether the provider still honors
    // it is observable only by asking (a dead refresh token leaves no trace on disk). After composeUp
    // so the probe has a serving proxy; cliproxy mode only — a direct connection is the user's own
    // endpoint and key, never probed.
    if (mode === "cliproxy") {
        if (proxyIsStale) {
            // Without this bounce the probe below would read the pre-login emptiness, call the
            // credential rejected, and drive a SECOND login the user's first one already earned. The
            // same bounce loads a new management key or cloak field.
            const restarted = await composeRestartProxy(rt);
            if (restarted.isErr()) {
                return err(new ProxyError(`Could not restart the proxy to pick up the changed config or login: ${restarted.error.message}`));
            }
        }
        opts.onStep("credential");
        const live = await verifyCredentialAtLaunch(rt, opts);
        if (live.isErr()) return err(live.error);

        // The probe validated only the AUTO default; the pins chat actually runs on are checked here,
        // after the credential is confirmed live and the proxy is answering (so count_tokens reads a real
        // verdict, not a cold-boot silence). Warn-only — it never gates the launch it just cleared.
        await warnStalePinsAtLaunch();
    }

    // Embedding readiness gate: if the user previously opted into local mode,
    // ensure the GGUF is still present. We do NOT run the interactive setup
    // prompt here (that belongs to `inflexa setup`) — a missing model after a
    // prior opt-in surfaces as an actionable error.
    opts.onStep("embedder");
    const { ensureEmbedderReady } = await import("../embedding/setup.ts");
    const embedResult = await ensureEmbedderReady();
    if (embedResult.isErr()) {
        return err(new ProxyError(`Embeddings: ${embedResult.error.message}`));
    }

    return ok(undefined);
}
